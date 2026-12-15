// 增量更新：发布时为新版生成文件清单和数据包；更新时按清单比对本机已安装的文件，
// 只下载本机没有的数据块，在暂存目录拼出与正式构建逐字节一致的新版。
const disk=process.versions.electron?require('original-fs'):require('node:fs');
const fsp=disk.promises;
const path=require('node:path');
const crypto=require('node:crypto');
const zlib=require('node:zlib');
const {promisify}=require('node:util');
const {newer}=require('../updater.cjs');

const brotliCompress=promisify(zlib.brotliCompress);
const brotliDecompress=promisify(zlib.brotliDecompress);
const SCHEMA=1;
// 大文件按内容切块：插入或删除一段数据后，后面的块仍能和旧版对上。
const CHUNKING=Object.freeze({threshold:4*1024*1024,min:64*1024,max:1024*1024,bits:18});
const OS={darwin:'mac',win32:'win'};
const RELEASES='https://github.com/xyq20/ZSZ-Tools/releases/download/';
const VERSION=/^\d+\.\d+\.\d+$/,HEX=/^[a-f0-9]{64}$/;
const MAX_ENTRIES=100000,MAX_FILE=2*1024**3,MAX_TOTAL=8*1024**3,MAX_PACK=4*1024**3;
const GEAR=new Uint32Array(256);
for(let i=0;i<256;i++)GEAR[i]=crypto.createHash('sha256').update('ZSZ-Tools delta gear '+i).digest().readUInt32LE(0);

const sha256=data=>crypto.createHash('sha256').update(data).digest('hex');
const isSize=(value,max)=>Number.isSafeInteger(value)&&value>=0&&value<=max;
// Windows 没有这些标志，取 0 即普通的只读打开。
const {O_RDONLY=0,O_NONBLOCK=0,O_NOFOLLOW=0}=disk.constants;

// 只打开普通文件，不跟随链接：文件被换成 FIFO、设备或链接时直接报错，不会卡住或读入设备内容。
async function openRegular(file){
 const handle=await fsp.open(file,O_RDONLY|O_NONBLOCK|O_NOFOLLOW);
 try{
  const stat=await handle.stat();
  if(!stat.isFile())throw Object.assign(Error('不是普通文件：'+file),{code:'ENOTREG'});
  return {handle,size:stat.size};
 }catch(error){await handle.close();throw error;}
}
// 从指定位置读满 length 字节；文件比预期短时返回 null。
async function readAt(handle,position,length){
 const data=Buffer.allocUnsafe(length);
 for(let read=0;read<length;){
  const {bytesRead}=await handle.read(data,read,length-read,position+read);
  if(!bytesRead)return null;
  read+=bytesRead;
 }
 return data;
}
// 读取大小应为 size 的普通文件；不存在、类型或大小不符时返回 null，由调用方重新下载。
async function readExpected(file,size){
 let opened;
 try{opened=await openRegular(file);}catch{return null;}
 try{return opened.size===size?await readAt(opened.handle,0,size):null;}
 finally{await opened.handle.close();}
}

function deltaName(version,platform,arch,kind){
 if(!VERSION.test(version)||!OS[platform]||!['x64','arm64'].includes(arch)||!['json','pack'].includes(kind))throw Error('增量更新文件名无效');
 return `ZSZ-Tools-${version}-${OS[platform]}-${arch}.delta.${kind}`;
}
function packURL(release,platform,arch){return RELEASES+'v'+release+'/'+deltaName(release,platform,arch,'pack');}

class Chunker{
 constructor(){this.h=0;this.n=0;this.size=0;this.chunks=[];this.piece=crypto.createHash('sha256');this.whole=crypto.createHash('sha256');}
 update(buffer){
  const {min,max,bits}=CHUNKING,shift=32-bits;
  let h=this.h,n=this.n,start=0,i=0;
  this.whole.update(buffer);this.size+=buffer.length;
  while(i<buffer.length){
   if(n<min-1){const step=Math.min(min-1-n,buffer.length-i);n+=step;i+=step;continue;}
   n++;h=((h<<1)+GEAR[buffer[i]])>>>0;i++;
   if(h>>>shift===0||n>=max){
    this.piece.update(buffer.subarray(start,i));this.chunks.push([this.piece.digest('hex'),n]);
    this.piece=crypto.createHash('sha256');start=i;h=0;n=0;
   }
  }
  if(start<buffer.length)this.piece.update(buffer.subarray(start));
  this.h=h;this.n=n;
 }
 digest(){
  if(this.n>0)this.chunks.push([this.piece.digest('hex'),this.n]);
  return {size:this.size,sha256:this.whole.digest('hex'),chunks:this.chunks};
 }
}

async function digestFile(file,{chunked=false,signal}={}){
 const chunker=chunked?new Chunker():null,hash=chunked?null:crypto.createHash('sha256');let size=0;
 for await(const buffer of disk.createReadStream(file,{highWaterMark:4*1024*1024})){
  signal?.throwIfAborted();
  if(chunker)chunker.update(buffer);else{hash.update(buffer);size+=buffer.length;}
 }
 return chunker?chunker.digest():{size,sha256:hash.digest('hex')};
}

function checkPath(value,platform){
 if(typeof value!=='string'||!value||value.length>1024)throw Error('增量清单包含无效路径');
 for(const part of value.split('/')){
  if(!part||part==='.'||part==='..'||/[\x00-\x1f\\]/.test(part))throw Error('增量清单包含无效路径：'+value);
  if(platform==='win32'&&(/[:<>"|?*]/.test(part)||/[ .]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part)))throw Error('增量清单包含无效的 Windows 文件名：'+value);
  if(platform==='darwin'&&part.includes(':'))throw Error('增量清单包含无效路径：'+value);
 }
}
function inside(root,relative){return path.join(root,...relative.split('/'));}
function pieces(entry){return entry.chunks||(entry.size?[[entry.sha256,entry.size]]:[]);}

// 按清单模拟系统解析链接，包括经过其他链接的情况（如 Resources → Versions/Current/Resources）：
// 每一级都须与清单中的条目完全一致，且始终不离开应用目录。
function linkInside(byPath,link){
 const at=link.path.split('/').slice(0,-1),pending=link.target.split('/');
 for(let hops=0;pending.length;){
  const part=pending.shift();
  if(part===''||part==='.')continue;
  if(part==='..'){if(!at.length)return false;at.pop();continue;}
  at.push(part);
  const entry=byPath.get(at.join('/'));
  if(!entry)return false;
  if(entry.type==='link'){
   if(++hops>32)return false;
   at.pop();pending.unshift(...entry.target.split('/'));
  }
 }
 return true;
}

function validateManifest(value,{version,platform,arch}){
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('增量清单格式错误');
 if(value.schema!==SCHEMA||value.app!=='team-toolkit'||value.version!==version||value.platform!==platform||value.arch!==arch)throw Error('增量清单与新版不匹配');
 const c=value.chunking||{};
 if(Object.keys(CHUNKING).some(key=>c[key]!==CHUNKING[key]))throw Error('增量清单的切块参数不受支持');
 if(!isSize(value.root?.mode,0o777)||!Array.isArray(value.entries)||value.entries.length>MAX_ENTRIES)throw Error('增量清单格式错误');
 const blobs=value.blobs,packs=value.packs;
 if(!blobs||typeof blobs!=='object'||!packs||typeof packs!=='object')throw Error('增量清单格式错误');
 for(const [release,size] of Object.entries(packs)){
  if(!VERSION.test(release)||newer(release,version)||!isSize(size,MAX_PACK)||!size)throw Error('增量清单引用了无效的数据包');
 }
 for(const [hash,blob] of Object.entries(blobs)){
  if(!HEX.test(hash)||!blob||typeof blob!=='object'||!Object.hasOwn(packs,blob.release)||!['br','raw'].includes(blob.codec)
   ||!isSize(blob.size,CHUNKING.threshold)||!blob.size||!isSize(blob.offset,MAX_PACK)||!isSize(blob.length,blob.size+1024)||!blob.length
   ||blob.offset+blob.length>packs[blob.release]||(blob.codec==='raw'&&blob.length!==blob.size))throw Error('增量清单的数据块记录无效');
 }
 const seen=new Map(),links=[];let total=0;
 const need=(hash,size)=>{if(!HEX.test(hash)||blobs[hash]?.size!==size)throw Error('增量清单缺少数据块记录');};
 for(const entry of value.entries){
  if(!entry||typeof entry!=='object')throw Error('增量清单格式错误');
  checkPath(entry.path,platform);
  const key=entry.path.normalize('NFC').toLowerCase();
  if(seen.has(key))throw Error('增量清单包含重复路径：'+entry.path);
  const slash=key.lastIndexOf('/');
  if(slash>=0&&seen.get(key.slice(0,slash))!=='dir')throw Error('增量清单的目录顺序无效：'+entry.path);
  if(entry.type==='dir'){if(!isSize(entry.mode,0o777))throw Error('增量清单格式错误');}
  else if(entry.type==='link'){
   const target=entry.target;
   if(platform!=='darwin'||typeof target!=='string'||!target||target.length>1024||target.startsWith('/')||/[\x00\\]/.test(target))throw Error('增量清单包含无效链接：'+entry.path);
   links.push(entry);
  }else if(entry.type==='file'){
   if(!isSize(entry.mode,0o777)||!isSize(entry.size,MAX_FILE)||!HEX.test(entry.sha256))throw Error('增量清单格式错误：'+entry.path);
   total+=entry.size;
   if(entry.size>=CHUNKING.threshold){
    if(!Array.isArray(entry.chunks)||!entry.chunks.length)throw Error('增量清单缺少分块信息：'+entry.path);
    let sum=0;
    for(const chunk of entry.chunks){
     if(!Array.isArray(chunk)||chunk.length!==2||!isSize(chunk[1],CHUNKING.max)||!chunk[1])throw Error('增量清单的分块无效：'+entry.path);
     need(chunk[0],chunk[1]);sum+=chunk[1];
    }
    if(sum!==entry.size)throw Error('增量清单的分块大小不符：'+entry.path);
   }else{
    if(entry.chunks!==undefined)throw Error('增量清单的分块无效：'+entry.path);
    if(entry.size)need(entry.sha256,entry.size);
   }
  }else throw Error('增量清单包含未知类型：'+entry.path);
  seen.set(key,entry.type);
 }
 if(total>MAX_TOTAL)throw Error('增量清单记录的文件总量异常');
 if(links.length){
  const byPath=new Map(value.entries.map(entry=>[entry.path,entry]));
  for(const link of links)if(!linkInside(byPath,link))throw Error('增量清单的链接指向应用以外或无效：'+link.path);
 }
 return value;
}

// 发布时遍历应用目录；按名称排序，保证同一构建总是得到同样的清单。
async function* scanDirectory(root,relative=''){
 for(const name of (await fsp.readdir(relative?inside(root,relative):root)).sort()){
  const item=relative?relative+'/'+name:name,full=inside(root,item),stat=await fsp.lstat(full);
  if(stat.isSymbolicLink())yield {type:'link',path:item,target:await fsp.readlink(full)};
  else if(stat.isDirectory()){yield {type:'dir',path:item,mode:stat.mode&0o777};yield* scanDirectory(root,item);}
  else if(stat.isFile())yield {type:'file',path:item,mode:stat.mode&0o777,read:()=>fsp.readFile(full)};
  else throw Error('应用中包含不支持的文件类型：'+item);
 }
}

async function compressBlob(data){
 const packed=await brotliCompress(data,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:9,[zlib.constants.BROTLI_PARAM_SIZE_HINT]:data.length}});
 return packed.length<data.length?{codec:'br',data:packed}:{codec:'raw',data};
}

// items 按父目录在前的顺序给出：{type:'dir'|'link'|'file',path,mode,target,read()}。
// previous 为上一个已发布版本的清单；available(release) 为假时，该版本的数据包已不可用，重新收录。
async function createDelta({version,platform,arch,rootMode=0o755,items,previous=null,available=()=>true,packFile,inflight=8}){
 if(previous)validateManifest(previous,{version:previous.version,platform,arch});
 const entries=[],blobs={},packs={},fresh=new Set(),pending=[];
 const out=await fsp.open(packFile,'w',0o644);let offset=0,reused=0;
 const flush=async()=>{const item=await pending.shift();await writeAll(out,item.data);blobs[item.hash]={release:version,offset,length:item.data.length,size:item.size,codec:item.codec};offset+=item.data.length;};
 const add=async(hash,data)=>{
  if(blobs[hash]||fresh.has(hash))return;
  const old=previous?.blobs[hash];
  if(old&&available(old.release)){blobs[hash]={...old};packs[old.release]=previous.packs[old.release];reused+=old.length;return;}
  fresh.add(hash);pending.push(compressBlob(data).then(result=>({hash,size:data.length,...result})));
  if(pending.length>=inflight)await flush();
 };
 try{
  for await(const item of items){
   if(item.type==='dir'){entries.push({type:'dir',path:item.path,mode:item.mode&0o777});continue;}
   if(item.type==='link'){entries.push({type:'link',path:item.path,target:item.target});continue;}
   if(item.type!=='file')throw Error('不支持的文件类型：'+item.path);
   const data=await item.read(),entry={type:'file',path:item.path,mode:item.mode&0o777,size:data.length};
   if(data.length>=CHUNKING.threshold){
    const chunker=new Chunker();chunker.update(data);const digest=chunker.digest();
    entry.sha256=digest.sha256;entry.chunks=digest.chunks;
    let at=0;for(const [hash,size] of digest.chunks){await add(hash,data.subarray(at,at+size));at+=size;}
   }else{
    entry.sha256=sha256(data);
    if(data.length)await add(entry.sha256,data);
   }
   entries.push(entry);
  }
  while(pending.length)await flush();
 }finally{
  await Promise.allSettled(pending);await out.close();
 }
 if(offset)packs[version]=offset;
 const manifest={schema:SCHEMA,app:'team-toolkit',version,platform,arch,chunking:{...CHUNKING},root:{mode:rootMode&0o777},entries,blobs,packs};
 validateManifest(manifest,{version,platform,arch});
 return {manifest,packSize:offset,freshBlobs:fresh.size,reusedBytes:reused};
}

// 比对本机已安装的版本：记录每个可复用数据块在本机的位置，并算出需要下载的分段。
async function planDelta({manifest,currentRoot,cacheDir,signal,onProgress=()=>{},gap=256*1024,limit=16*1024*1024}){
 const sources=new Map();
 const files=manifest.entries.filter(entry=>entry.type==='file'&&entry.size);
 let compared=0;
 onProgress('compare',0,files.length);
 for(const entry of files){
  signal?.throwIfAborted();
  const file=inside(currentRoot,entry.path);
  try{
   const stat=await fsp.lstat(file);
   if(!stat.isFile())continue;
   if(entry.chunks){
    // 未改动的大文件只需一次 SHA-256，分块位置直接取自清单。
    const same=stat.size===entry.size&&(await digestFile(file,{signal})).sha256===entry.sha256;
    const chunks=same?entry.chunks:(await digestFile(file,{chunked:true,signal})).chunks;let offset=0;
    for(const [hash,size] of chunks){if(!sources.has(hash))sources.set(hash,{file,offset,size});offset+=size;}
   }else if(stat.size===entry.size){
    const digest=await digestFile(file,{signal});
    if(!sources.has(digest.sha256))sources.set(digest.sha256,{file,offset:0,size:digest.size});
   }
  }catch(error){
   // 本机文件不存在或读不到时，改为下载这部分数据。
   if(signal?.aborted||typeof error?.code!=='string')throw error;
  }finally{
   onProgress('compare',++compared,files.length);
  }
 }
 const needed=new Map();
 for(const entry of manifest.entries){
  if(entry.type!=='file')continue;
  for(const [hash] of pieces(entry))if(!sources.has(hash)&&!needed.has(hash))needed.set(hash,manifest.blobs[hash]);
 }
 let cached=0,checked=0;
 const cacheCount=needed.size;
 onProgress('cache',0,cacheCount);
 for(const [hash,blob] of needed){
  signal?.throwIfAborted();
  const file=path.join(cacheDir,hash),data=await readExpected(file,blob.size);
  if(data&&sha256(data)===hash){sources.set(hash,{file,offset:0,size:blob.size});needed.delete(hash);cached+=blob.size;}
  onProgress('cache',++checked,cacheCount);
 }
 const byRelease=new Map();
 for(const [hash,blob] of needed){if(!byRelease.has(blob.release))byRelease.set(blob.release,[]);byRelease.get(blob.release).push({hash,...blob});}
 const ranges=[];
 for(const [release,list] of [...byRelease].sort(([a],[b])=>newer(a,b)?1:-1)){
  list.sort((a,b)=>a.offset-b.offset);let current=null;
  for(const blob of list){
   const end=blob.offset+blob.length;
   if(current&&blob.offset-current.end<=gap&&end-current.start<=limit){current.end=Math.max(current.end,end);current.blobs.push(blob);}
   else{current={release,start:blob.offset,end,blobs:[blob]};ranges.push(current);}
  }
 }
 const bytes=ranges.reduce((sum,range)=>sum+range.end-range.start,0);
 const total=manifest.entries.reduce((sum,entry)=>sum+(entry.size||0),0);
 return {sources,needed,ranges,bytes,cached,total};
}

async function readRange(getRange,url,start,end,signal,onBytes){
 const expected=end-start,parts=[];let received=0;
 const stream=await getRange(url,start,end-1,signal);
 try{
  for await(const chunk of stream){
   received+=chunk.length;
   if(received>expected)throw Error('增量下载的数据超出预期');
   parts.push(chunk);onBytes(chunk.length);
  }
 }finally{stream.destroy?.();}
 if(received!==expected)throw Error('增量下载的数据不完整，请重试');
 return Buffer.concat(parts,expected);
}

async function writeAtomic(file,data){
 const temporary=file+'.'+crypto.randomUUID()+'.tmp';
 try{await fsp.writeFile(temporary,data,{mode:0o600,flag:'wx'});await fsp.rename(temporary,file);}
 finally{await fsp.rm(temporary,{force:true});}
}

// 并行下载所需分段，解压并逐块校验后存入缓存；任一分段失败时停止其余下载。
async function fetchBlobs({plan,platform,arch,cacheDir,getRange,signal,onProgress=()=>{},concurrency=3}){
 signal?.throwIfAborted();
 await fsp.mkdir(cacheDir,{recursive:true,mode:0o700});
 // 下面注册的监听只响应之后的取消；此前已经取消时到这里为止，不再发起下载。
 signal?.throwIfAborted();
 const queue=[...plan.ranges],inner=new AbortController();let done=0;
 const stop=()=>inner.abort(signal.reason);
 signal?.addEventListener('abort',stop,{once:true});
 async function worker(){
  while(queue.length){
   inner.signal.throwIfAborted();
   const range=queue.shift();
   const data=await readRange(getRange,packURL(range.release,platform,arch),range.start,range.end,inner.signal,bytes=>{done+=bytes;onProgress(done,plan.bytes);});
   for(const blob of range.blobs){
    inner.signal.throwIfAborted();
    const slice=data.subarray(blob.offset-range.start,blob.offset-range.start+blob.length);
    let raw;
    try{raw=blob.codec==='br'?await brotliDecompress(slice,{maxOutputLength:blob.size}):slice;}
    catch{throw Error('增量数据解压失败，请重试');}
    if(raw.length!==blob.size||sha256(raw)!==blob.hash)throw Error('增量数据校验失败，请重试');
    const file=path.join(cacheDir,blob.hash);
    await writeAtomic(file,raw);
    plan.sources.set(blob.hash,{file,offset:0,size:blob.size});plan.needed.delete(blob.hash);
   }
  }
 }
 try{
  const results=await Promise.allSettled(Array.from({length:Math.min(concurrency,queue.length)},()=>worker().catch(error=>{inner.abort(error);throw error;})));
  signal?.throwIfAborted();
  const failure=results.find(result=>result.status==='rejected');
  if(failure)throw failure.reason;
 }finally{signal?.removeEventListener('abort',stop);}
}

async function readSource(source,handles){
 if(handles.file!==source.file){
  const previous=handles.handle;handles.handle=null;handles.file=null;
  await previous?.close();
  handles.handle=(await openRegular(source.file)).handle;handles.file=source.file;
 }
 const data=await readAt(handles.handle,source.offset,source.size);
 if(!data)throw Error('本机文件在准备更新期间发生变化，请重新检查更新');
 return data;
}
// 写入可能只完成一部分（如超出文件大小限制），按实际写入的字节数继续写完。
async function writeAll(handle,data){
 for(let at=0;at<data.length;){
  const {bytesWritten}=await handle.write(data,at,data.length-at);
  if(!bytesWritten)throw Error('新版文件写入失败，请检查磁盘空间');
  at+=bytesWritten;
 }
}

// 按清单在全新的暂存目录中创建新版，每个文件写完后核对大小和 SHA-256。
async function assembleTree(options){
 const {staged}=options;
 await fsp.mkdir(staged,{mode:0o700});
 try{
  await populateTree(options);
 }catch(error){
  await fsp.rm(staged,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  throw error;
 }
}

async function populateTree({manifest,plan,staged,platform,signal,onProgress=()=>{}}){
 const handles={file:null,handle:null};
 const count=manifest.entries.filter(entry=>entry.type==='file').length;
 let completed=0;
 onProgress('assemble',0,count);
 try{
  for(const entry of manifest.entries){
   signal?.throwIfAborted();
   const target=inside(staged,entry.path);
   if(entry.type==='dir'){await fsp.mkdir(target,{mode:0o700});continue;}
   if(entry.type==='link'){await fsp.symlink(entry.target,target);continue;}
   const output=await fsp.open(target,'wx',0o600),hash=crypto.createHash('sha256');let written=0;
   try{
    for(const [blobHash,size] of pieces(entry)){
     const source=plan.sources.get(blobHash);
     if(!source||source.size!==size)throw Error('增量更新缺少数据块：'+entry.path);
     const data=await readSource(source,handles);
     hash.update(data);await writeAll(output,data);written+=data.length;
    }
   }finally{await output.close();}
   if(written!==entry.size||hash.digest('hex')!==entry.sha256)throw Error('拼装后的文件校验失败：'+entry.path);
   onProgress('assemble',++completed,count);
  }
 }finally{await handles.handle?.close();}
 if(platform!=='win32'){
  for(const entry of manifest.entries)if(entry.type!=='link')await fsp.chmod(inside(staged,entry.path),entry.mode);
  await fsp.chmod(staged,manifest.root.mode);
 }
}

module.exports={CHUNKING,Chunker,deltaName,packURL,digestFile,openRegular,readAt,readExpected,validateManifest,scanDirectory,createDelta,planDelta,fetchBlobs,assembleTree,removeTree:target=>fsp.rm(target,{recursive:true,force:true,maxRetries:5,retryDelay:150})};
