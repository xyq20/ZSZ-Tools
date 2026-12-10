const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {Readable}=require('node:stream');
const {execFileSync}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const delta=require('../business/delta-update.cjs');
const {asar}=require('./helpers/asar.cjs');
const {CHUNKING,Chunker,validateManifest,scanDirectory,createDelta,planDelta,fetchBlobs,assembleTree,packURL}=delta;

function bytes(size,seed){
 const out=Buffer.alloc(size);
 for(let at=0,n=0;at<size;n++)at+=crypto.createHash('sha256').update(seed+':'+n).digest().copy(out,at);
 return out;
}
const big=bytes(6*1024*1024,'big'),stable=bytes(5*1024*1024,'stable');
const edited=Buffer.concat([big.subarray(0,2500000),Buffer.from('新版插入的一段内容'),big.subarray(2600000)]);
const OLD={
 'Contents/Info.plist':'version 1','Contents/MacOS/tool':{data:'#!/bin/sh\necho old\n',mode:0o755},
 'Contents/Resources/app.asar':big,'Contents/Resources/python/lib.dylib':stable,
 'Contents/Resources/removed.txt':'old only','Contents/Resources/empty':'',
 'Contents/Frameworks/A/Versions/A/lib':'framework','Contents/Frameworks/A/Versions/Current':{link:'A'},
 'Contents/Frameworks/A/lib':{link:'Versions/Current/lib'},
};
const NEW={
 ...OLD,'Contents/Info.plist':'version 2','Contents/MacOS/tool':{data:'#!/bin/sh\necho new\n',mode:0o755},
 'Contents/Resources/app.asar':edited,'Contents/Resources/added.txt':'new file',
};
delete NEW['Contents/Resources/removed.txt'];

async function tree(root,files){
 for(const [name,spec] of Object.entries(files)){
  const file=path.join(root,...name.split('/'));
  const options=typeof spec==='object'&&!Buffer.isBuffer(spec)?spec:{data:spec};
  await fs.mkdir(path.dirname(file),{recursive:true});
  if(options.link){await fs.symlink(options.link,file);continue;}
  await fs.writeFile(file,options.data);await fs.chmod(file,options.mode??0o644);
 }
 return root;
}
async function snapshot(root){
 const result={};
 for await(const item of scanDirectory(root)){
  result[item.path]=item.type==='file'?{mode:item.mode,sha256:crypto.createHash('sha256').update(await item.read()).digest('hex')}:item.type==='link'?{target:item.target}:{mode:item.mode};
 }
 return result;
}
async function workspace(t){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-delta-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 return dir;
}
async function release(dir,version,files,previous,available){
 const root=await tree(path.join(dir,'src-'+version),files),packFile=path.join(dir,version+'.pack');
 const result=await createDelta({version,platform:'darwin',arch:'arm64',items:scanDirectory(root),previous,available,packFile});
 return {...result,root,packFile};
}
function transport(packs,requests=[]){
 return async(url,start,end)=>{
  requests.push({url,start,end});
  const data=packs[url];
  if(!data)throw Error('unexpected '+url);
  return Readable.from([data.subarray(start,end+1)]);
 };
}

test('content-defined chunks do not depend on read sizes and survive an insertion',()=>{
 const whole=new Chunker();whole.update(big);const expected=whole.digest();
 const split=new Chunker();
 for(let at=0,step=1;at<big.length;at+=step,step=(step*7919+13)%400000+1)split.update(big.subarray(at,at+step));
 assert.deepEqual(split.digest(),expected);
 assert.equal(expected.chunks.reduce((sum,[,size])=>sum+size,0),big.length);
 expected.chunks.forEach(([,size],index)=>{assert(size<=CHUNKING.max);if(index<expected.chunks.length-1)assert(size>=CHUNKING.min);});
 const after=new Chunker();after.update(edited);const changed=after.digest();
 const before=new Set(expected.chunks.map(([hash])=>hash));
 const shared=changed.chunks.filter(([hash])=>before.has(hash)).length;
 assert(shared>=changed.chunks.length-3,`only ${shared} of ${changed.chunks.length} chunks reused`);
});

test('an update downloads only changed data and rebuilds the new app exactly',async t=>{
 const dir=await workspace(t);
 const installed=await tree(path.join(dir,'installed'),OLD);
 const next=await release(dir,'0.5.0',NEW);
 const manifest=validateManifest(JSON.parse(JSON.stringify(next.manifest)),{version:'0.5.0',platform:'darwin',arch:'arm64'});
 const plan=await planDelta({manifest,currentRoot:installed,cacheDir:path.join(dir,'cache')});
 assert(plan.bytes>0&&plan.bytes<next.packSize/4,`downloads ${plan.bytes} of ${next.packSize}`);
 const unchanged=new Chunker();unchanged.update(stable);
 assert(unchanged.digest().chunks.every(([hash])=>!plan.needed.has(hash)),'unchanged large files are not downloaded');
 const requests=[],progress=[];
 await fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'cache'),getRange:transport({[packURL('0.5.0','darwin','arm64')]:await fs.readFile(next.packFile)},requests),onProgress:bytes=>progress.push(bytes)});
 assert.equal(progress.at(-1),plan.bytes);
 assert(requests.length>=1&&requests.every(r=>r.url===packURL('0.5.0','darwin','arm64')));
 const replanned=await planDelta({manifest,currentRoot:installed,cacheDir:path.join(dir,'cache')});
 assert.equal(replanned.bytes,0,'verified downloads are reused after an interruption');
 const staged=path.join(dir,'staged.app');
 await assembleTree({manifest,plan:replanned,staged,platform:'darwin'});
 assert.deepEqual(await snapshot(staged),await snapshot(next.root));
 assert.equal((await fs.stat(staged)).mode&0o777,0o755);
});

test('a chained release reuses published packs and re-includes data from a missing release',async t=>{
 const dir=await workspace(t);
 const first=await release(dir,'0.5.0',OLD);
 const second=await release(dir,'0.5.1',NEW,first.manifest);
 assert(second.packSize<first.packSize/3,'the new pack carries only new data');
 assert(Object.values(second.manifest.blobs).some(blob=>blob.release==='0.5.0'));
 const packs={[packURL('0.5.0','darwin','arm64')]:await fs.readFile(first.packFile),[packURL('0.5.1','darwin','arm64')]:await fs.readFile(second.packFile)};
 // 本机没有可复用的文件时，从两个版本的数据包下载全部所需数据。
 const empty=await fs.mkdtemp(path.join(dir,'empty-'));
 const plan=await planDelta({manifest:second.manifest,currentRoot:empty,cacheDir:path.join(dir,'cache')});
 const requests=[];
 await fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'cache'),getRange:transport(packs,requests)});
 assert.deepEqual(new Set(requests.map(r=>r.url)),new Set(Object.keys(packs)));
 await assembleTree({manifest:second.manifest,plan:await planDelta({manifest:second.manifest,currentRoot:empty,cacheDir:path.join(dir,'cache')}),staged:path.join(dir,'chained.app'),platform:'darwin'});
 assert.deepEqual(await snapshot(path.join(dir,'chained.app')),await snapshot(second.root));
 const healed=await release(dir,'0.5.2',NEW,first.manifest,release=>release!=='0.5.0');
 assert(Object.values(healed.manifest.blobs).every(blob=>blob.release==='0.5.2'));
 assert.deepEqual(Object.keys(healed.manifest.packs),['0.5.2']);
});

test('locally modified files are downloaded again and corrupt or truncated data is rejected',async t=>{
 const dir=await workspace(t);
 const installed=await tree(path.join(dir,'installed'),OLD);
 await fs.writeFile(path.join(installed,'Contents/Resources/python/lib.dylib'),Buffer.concat([stable.subarray(0,100),Buffer.from('X'),stable.subarray(101)]));
 const next=await release(dir,'0.5.0',NEW),url=packURL('0.5.0','darwin','arm64'),pack=await fs.readFile(next.packFile);
 const plan=await planDelta({manifest:next.manifest,currentRoot:installed,cacheDir:path.join(dir,'cache')});
 const target=next.manifest.entries.find(e=>e.path==='Contents/Resources/python/lib.dylib');
 assert(plan.needed.has(target.chunks[0][0]));
 const corrupt=Buffer.from(pack);for(const range of plan.ranges)corrupt[range.start+1]^=0xff;
 await assert.rejects(fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'bad'),getRange:transport({[url]:corrupt})}),/校验失败|解压失败/);
 const short=async(u,start,end)=>Readable.from([pack.subarray(start,end)]);
 await assert.rejects(fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'short'),getRange:short}),/不完整/);
 const long=async(u,start,end)=>Readable.from([pack.subarray(start,end+2)]);
 await assert.rejects(fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'long'),getRange:long}),/超出/);
 assert.deepEqual((await fs.readdir(path.join(dir,'bad'))).filter(n=>n.endsWith('.tmp')),[]);
 await fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'cache'),getRange:transport({[url]:pack})});
 await assembleTree({manifest:next.manifest,plan,staged:path.join(dir,'fixed.app'),platform:'darwin'});
 assert.deepEqual(await snapshot(path.join(dir,'fixed.app')),await snapshot(next.root));
 // 准备期间旧文件又被修改：拼装结果核对失败，不产生可用的新版。
 const again=await planDelta({manifest:next.manifest,currentRoot:installed,cacheDir:path.join(dir,'cache')});
 await fs.writeFile(path.join(installed,'Contents/Frameworks/A/Versions/A/lib'),'changed!!');
 await assert.rejects(assembleTree({manifest:next.manifest,plan:again,staged:path.join(dir,'raced.app'),platform:'darwin'}),/校验失败/);
});

test('cancelling stops the remaining downloads',async t=>{
 const dir=await workspace(t);
 const next=await release(dir,'0.5.0',NEW);
 const plan=await planDelta({manifest:next.manifest,currentRoot:await fs.mkdtemp(path.join(dir,'empty-')),cacheDir:path.join(dir,'cache'),gap:0,limit:1});
 assert(plan.ranges.length>3);
 const controller=new AbortController();let calls=0;
 const getRange=async(url,start,end,signal)=>{calls++;controller.abort();signal.throwIfAborted();};
 await assert.rejects(fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'cache'),getRange,signal:controller.signal}),{name:'AbortError'});
 assert(calls<=3);
});

test('manifest validation rejects paths, links, blocks and releases outside the update',async t=>{
 const dir=await workspace(t);
 const {manifest}=await release(dir,'0.5.0',NEW);
 const check=value=>validateManifest(value,{version:'0.5.0',platform:'darwin',arch:'arm64'});
 check(structuredClone(manifest));
 assert.throws(()=>validateManifest(structuredClone(manifest),{version:'0.5.1',platform:'darwin',arch:'arm64'}),/不匹配/);
 assert.throws(()=>validateManifest(structuredClone(manifest),{version:'0.5.0',platform:'win32',arch:'arm64'}),/不匹配/);
 const file=m=>m.entries.find(e=>e.path==='Contents/Info.plist'),large=m=>m.entries.find(e=>e.chunks);
 const mutations=[
  m=>{file(m).path='../escape';},m=>{file(m).path='/absolute';},m=>{file(m).path='Contents//Info.plist';},
  m=>{m.entries.unshift({type:'file',path:'Missing/parent',mode:0o644,size:0,sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'});},
  m=>{m.entries.find(e=>e.type==='link').target='../../../../../outside';},m=>{m.entries.find(e=>e.type==='link').target='/etc';},
  m=>{large(m).chunks[0][1]+=1;},m=>{large(m).chunks.pop();},m=>{file(m).sha256='0'.repeat(64);},
  m=>{Object.values(m.blobs)[0].release='0.6.0';m.packs['0.6.0']=1;},m=>{Object.values(m.blobs)[0].offset=m.packs['0.5.0'];},
  m=>{m.chunking.bits=16;},m=>{file(m).type='device';},m=>{file(m).mode=0o4755;},
  // 单个链接合法，经过另一个链接后落到应用以外；以及指向不存在条目、大小写不一致的链接。
  m=>{m.entries.push({type:'link',path:'Contents/a',target:'..'},{type:'link',path:'Contents/b',target:'a/../..'});},
  m=>{m.entries.find(e=>e.type==='link').target='Missing';},m=>{m.entries.find(e=>e.path.endsWith('Versions/Current')).target='a';},
  m=>{m.entries.push({type:'link',path:'Contents/loop1',target:'loop2'},{type:'link',path:'Contents/loop2',target:'loop1/x'});},
 ];
 for(const change of mutations){const copy=structuredClone(manifest);change(copy);assert.throws(()=>check(copy));}
 // 只有大小写或 Unicode 组合方式不同的路径在 Mac、Windows 上是同一个文件。
 for(const change of [
  m=>{m.entries.push({...file(m),path:'Contents/info.PLIST'});},
  m=>{m.entries.push({type:'dir',path:'Contents/caf\u00e9',mode:0o755},{type:'dir',path:'Contents/cafe\u0301',mode:0o755});},
 ]){const copy=structuredClone(manifest);change(copy);assert.throws(()=>check(copy),/重复路径/);}
 const windows={...structuredClone(manifest),platform:'win32',entries:[{type:'file',path:'CON.txt',mode:0o644,size:0,sha256:'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'}]};
 assert.throws(()=>validateManifest(windows,{version:'0.5.0',platform:'win32',arch:'arm64'}),/Windows/);
});

test('a download cancelled before it starts sends no requests',async t=>{
 const dir=await workspace(t);
 const next=await release(dir,'0.5.0',NEW);
 const plan=await planDelta({manifest:next.manifest,currentRoot:await fs.mkdtemp(path.join(dir,'empty-')),cacheDir:path.join(dir,'cache')});
 assert(plan.ranges.length>0);
 const controller=new AbortController();controller.abort();let calls=0;
 await assert.rejects(fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'cache'),signal:controller.signal,
  getRange:async()=>{calls++;throw Error('unexpected request');}}),{name:'AbortError'});
 assert.equal(calls,0);
});

test('cached data is used only from a regular file of the recorded size',{skip:process.platform==='win32'&&'FIFO 与 /dev/zero 只在 Mac 上测试'},async t=>{
 const dir=await workspace(t),cacheDir=path.join(dir,'cache'),empty=await fs.mkdtemp(path.join(dir,'empty-'));
 const next=await release(dir,'0.5.0',NEW);
 const first=await planDelta({manifest:next.manifest,currentRoot:empty,cacheDir});
 const [fifo,device,short]=first.needed.keys();
 await fs.mkdir(cacheDir);
 execFileSync('mkfifo',[path.join(cacheDir,fifo)]);
 // 测试失败时让卡在 FIFO 上的读取结束，进程才能退出。
 t.after(()=>fs.open(path.join(cacheDir,fifo),fs.constants.O_WRONLY|fs.constants.O_NONBLOCK).then(handle=>handle.close(),()=>{}));
 await fs.symlink('/dev/zero',path.join(cacheDir,device));
 await fs.writeFile(path.join(cacheDir,short),'x');
 const timeout=delay(5000,null,{ref:false}).then(()=>{throw Error('比对本机文件时卡住');});
 const plan=await Promise.race([planDelta({manifest:next.manifest,currentRoot:empty,cacheDir}),timeout]);
 for(const hash of [fifo,device,short])assert(plan.needed.has(hash));
 assert.equal(plan.bytes,first.bytes);
 // 重新下载的数据替换这些文件，之后正常复用。
 await fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir,getRange:transport({[packURL('0.5.0','darwin','arm64')]:await fs.readFile(next.packFile)})});
 assert((await fs.lstat(path.join(cacheDir,device))).isFile());
 assert.equal((await planDelta({manifest:next.manifest,currentRoot:empty,cacheDir})).bytes,0);
});

test('assembling keeps writing until every byte is on disk',async t=>{
 const dir=await workspace(t);
 const installed=await tree(path.join(dir,'installed'),OLD);
 const next=await release(dir,'0.5.0',NEW);
 const plan=await planDelta({manifest:next.manifest,currentRoot:installed,cacheDir:path.join(dir,'cache')});
 await fetchBlobs({plan,platform:'darwin',arch:'arm64',cacheDir:path.join(dir,'cache'),getRange:transport({[packURL('0.5.0','darwin','arm64')]:await fs.readFile(next.packFile)})});
 // 模拟系统每次只写入一部分，如接近文件大小限制时。
 const probe=await fs.open(path.join(dir,'probe'),'w'),prototype=Object.getPrototypeOf(probe);await probe.close();
 const write=prototype.write;
 prototype.write=function(buffer,offset,length,position){
  if(!Buffer.isBuffer(buffer)||(offset!==undefined&&typeof offset!=='number'))return write.apply(this,arguments);
  offset??=0;length??=buffer.length-offset;
  return write.call(this,buffer,offset,Math.min(length,4096),position);
 };
 try{await assembleTree({manifest:next.manifest,plan,staged:path.join(dir,'partial.app'),platform:'darwin'});}
 finally{prototype.write=write;}
 assert.deepEqual(await snapshot(path.join(dir,'partial.app')),await snapshot(next.root));
});

test('a local previous manifest for another platform does not stop the build',async t=>{
 const {buildDelta}=require('../scripts/build-delta.cjs');
 const JSZip=require('jszip');
 const dir=await workspace(t);
 const mac=await release(dir,'0.5.0',OLD),previous=path.join(dir,'previous.delta.json');
 await fs.writeFile(previous,JSON.stringify(mac.manifest));
 const zip=new JSZip();
 zip.file('钊叔工具箱.exe','program');
 zip.file('resources/app.asar',asar({'package.json':JSON.stringify({name:'team-toolkit',version:'0.5.1'})}));
 const artifact=path.join(dir,'-0.5.1-win-x64.zip');
 await fs.writeFile(artifact,await zip.generateAsync({type:'nodebuffer'}));
 const logs=[];
 const result=await buildDelta(artifact,{previous:path.relative(process.cwd(),previous),log:line=>logs.push(line)});
 assert.equal(result.manifest.platform,'win32');
 assert.deepEqual(Object.keys(result.manifest.packs),['0.5.1']);
 assert.match(logs.join('\n'),/不是 win32-x64 的/);
});
