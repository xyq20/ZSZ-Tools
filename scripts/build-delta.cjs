// 打包完成后生成增量更新文件：Mac 读取 DMG 中的应用，Windows 读取在线更新用的 zip。
// 上一个正式版本带有增量清单时，新数据包只收录新增的数据，其余引用已发布的数据包。
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const zlib=require('node:zlib');
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {createDelta,scanDirectory,validateManifest,deltaName,packURL}=require('../business/delta-update.cjs');
const {newer}=require('../updater.cjs');
const LATEST='https://api.github.com/repos/xyq20/ZSZ-Tools/releases/latest';
const HEADERS={'User-Agent':'ZSZ-Tools-Builder'};
const sha256=data=>crypto.createHash('sha256').update(data).digest('hex');
const mb=bytes=>(bytes/1024/1024).toFixed(1)+' MB';

function artifactInfo(file){
 const match=/-(\d+\.\d+\.\d+)-(mac|win)-(arm64|x64)\.(dmg|zip)$/.exec(path.basename(file));
 if(!match)throw Error('无法识别更新包：'+file);
 return {version:match[1],platform:match[2]==='mac'?'darwin':'win32',arch:match[3],kind:match[4]};
}

function asarPackage(buffer){
 const header=JSON.parse(buffer.toString('utf8',16,16+buffer.readUInt32LE(12)));
 const entry=header.files?.['package.json'];
 if(!entry||entry.unpacked)throw Error('app.asar 中缺少 package.json');
 const start=8+buffer.readUInt32LE(4)+Number(entry.offset);
 return JSON.parse(buffer.toString('utf8',start,start+entry.size));
}

async function openZip(file,version){
 const JSZip=require('jszip');
 const zip=await JSZip.loadAsync(await fs.readFile(file));
 const asar=zip.file('resources/app.asar');
 if(!asar)throw Error('更新包中缺少 resources/app.asar');
 const metadata=asarPackage(await asar.async('nodebuffer'));
 if(metadata.name!=='team-toolkit'||metadata.version!==version)throw Error('更新包中的应用身份或版本不匹配');
 const items=new Map();
 zip.forEach((name,entry)=>{
  const clean=name.replace(/\/$/,'');
  for(let at=clean.indexOf('/');at>0;at=clean.indexOf('/',at+1))if(!items.has(clean.slice(0,at)))items.set(clean.slice(0,at),{type:'dir',path:clean.slice(0,at),mode:0o755});
  items.set(clean,entry.dir?{type:'dir',path:clean,mode:0o755}:{type:'file',path:clean,mode:0o644,read:()=>entry.async('nodebuffer')});
 });
 return [...items.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}

async function previousRelease({version,platform,arch}){
 const response=await fetch(LATEST,{headers:{...HEADERS,Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw Error('读取最新正式版失败：HTTP '+response.status);
 const release=await response.json(),prior=String(release.tag_name||'').replace(/^v/,'');
 if(!/^\d+\.\d+\.\d+$/.test(prior)||!newer(version,prior))return {prior,manifest:null,reason:`最新正式版 v${prior} 不早于 v${version}`};
 const asset=(release.assets||[]).find(item=>item.name===deltaName(prior,platform,arch,'json'));
 if(!asset)return {prior,manifest:null,reason:`最新正式版 v${prior} 没有增量清单`};
 if(!/^sha256:[a-f0-9]{64}$/.test(asset.digest||''))throw Error('上一版增量清单缺少 SHA-256');
 const download=await fetch(asset.browser_download_url,{headers:HEADERS,redirect:'follow',signal:AbortSignal.timeout(60000)});
 if(!download.ok)throw Error('下载上一版增量清单失败：HTTP '+download.status);
 const data=Buffer.from(await download.arrayBuffer());
 if(sha256(data)!==asset.digest.slice(7))throw Error('上一版增量清单校验失败');
 return {prior,manifest:validateManifest(JSON.parse(data.toString('utf8')),{version:prior,platform,arch})};
}

// 只认可大小与清单记录一致、仍可分段下载的已发布数据包。
async function packAvailable(release,platform,arch,size){
 const response=await fetch(packURL(release,platform,arch),{headers:{...HEADERS,Range:'bytes=0-0'},redirect:'follow',signal:AbortSignal.timeout(30000)});
 await response.body?.cancel();
 return response.status===206&&Number(/\/(\d+)$/.exec(response.headers.get('content-range')||'')?.[1])===size;
}

async function verifyPack(manifest,packFile){
 const own=Object.entries(manifest.blobs).filter(([,blob])=>blob.release===manifest.version);
 if(!own.length)return;
 const pack=await fs.open(packFile,'r');
 try{
  if((await pack.stat()).size!==manifest.packs[manifest.version])throw Error('增量数据包大小与清单不符');
  for(const [hash,blob] of own){
   const data=Buffer.alloc(blob.length);await pack.read(data,0,blob.length,blob.offset);
   const raw=blob.codec==='br'?zlib.brotliDecompressSync(data,{maxOutputLength:blob.size}):data;
   if(raw.length!==blob.size||sha256(raw)!==hash)throw Error('增量数据包自检失败');
  }
 }finally{await pack.close();}
}

// previous：auto 读取 GitHub 上最新正式版的增量清单（发布时使用）；none 生成完整数据包；
// 也可指定本机的清单文件，此时同目录下大小一致的数据包视为可用，仅用于本机验证。
async function buildDelta(artifact,{previous=process.env.TOOLKIT_DELTA_PREVIOUS||'auto',log=console.log}={}){
 const info=artifactInfo(artifact),directory=path.dirname(artifact);
 let base=null,localPacks=null;const notes=[];
 if(previous==='auto'){
  try{const result=await previousRelease(info);base=result.manifest;if(result.reason)notes.push(result.reason);}
  catch(error){notes.push('未能读取上一版增量清单（'+error.message+'），本次生成完整数据包');}
 }else if(previous!=='none'){
  // 相对路径按启动打包时所在的目录解析：npm 记在 INIT_CWD，打包进程本身可能在其他目录运行。
  const file=path.resolve(process.env.INIT_CWD||process.cwd(),previous),value=JSON.parse(await fs.readFile(file,'utf8'));
  // 一次打包多个平台或架构时，指定的清单只用于与它相同的那个安装包。
  if(value?.platform!==info.platform||value?.arch!==info.arch)notes.push(`指定的上一版清单不是 ${info.platform}-${info.arch} 的，本次生成完整数据包`);
  else{base=validateManifest(value,{version:value.version,platform:info.platform,arch:info.arch});localPacks=path.dirname(file);}
 }
 const usable=new Map();
 if(base)for(const [release,size] of Object.entries(base.packs)){
  const local=localPacks&&await fs.stat(path.join(localPacks,deltaName(release,info.platform,info.arch,'pack'))).then(stat=>stat.size===size,()=>false);
  const ok=local||await packAvailable(release,info.platform,info.arch,size).catch(()=>false);
  usable.set(release,ok);if(!ok)notes.push(`v${release} 的数据包不可用，相关数据重新收录`);
 }
 const packFile=path.join(directory,deltaName(info.version,info.platform,info.arch,'pack'));
 const manifestFile=path.join(directory,deltaName(info.version,info.platform,info.arch,'json'));
 const options={version:info.version,platform:info.platform,arch:info.arch,previous:base,available:release=>usable.get(release)===true,packFile};
 let result;
 if(info.kind==='dmg'){
  const mount=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-delta-'));let attached=false;
  try{
   await exec('hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,artifact]);attached=true;
   const app=path.join(mount,'钊叔工具箱.app');
   const {stdout}=await exec('plutil',['-extract','CFBundleShortVersionString','raw','-o','-',path.join(app,'Contents/Info.plist')]);
   if(stdout.trim()!==info.version)throw Error('DMG 中的应用版本不匹配');
   result=await createDelta({...options,rootMode:(await fs.stat(app)).mode,items:scanDirectory(app)});
  }finally{
   if(attached)await exec('hdiutil',['detach',mount]).catch(()=>exec('hdiutil',['detach','-force',mount]));
   await fs.rmdir(mount).catch(()=>{});
  }
 }else{
  result=await createDelta({...options,items:await openZip(artifact,info.version)});
 }
 if(!result.packSize)await fs.rm(packFile,{force:true});
 else await verifyPack(result.manifest,packFile);
 await fs.writeFile(manifestFile,JSON.stringify(result.manifest),{mode:0o644});
 const total=result.manifest.entries.reduce((sum,entry)=>sum+(entry.size||0),0);
 log(`增量更新文件：${path.basename(manifestFile)}`+(result.packSize?`、${path.basename(packFile)}（${mb(result.packSize)}）`:'（无新增数据）'));
 log(`  应用 ${mb(total)}，${base?`沿用 v${base.version} 链上已发布的数据 ${mb(result.reusedBytes)}`:'完整数据包'}`+(notes.length?'；'+notes.join('；'):''));
 return {manifestFile,packFile:result.packSize?packFile:null,manifest:result.manifest,packSize:result.packSize};
}

if(require.main===module){
 const [artifact,...rest]=process.argv.slice(2);
 const flag=rest.indexOf('--previous');
 if(!artifact){console.error('用法：node scripts/build-delta.cjs <DMG 或 zip> [--previous auto|none|清单文件]');process.exit(2);}
 buildDelta(path.resolve(artifact),flag>=0?{previous:rest[flag+1]}:{}).catch(error=>{console.error(error.message);process.exitCode=1;});
}

module.exports={buildDelta,artifactInfo,asarPackage};
