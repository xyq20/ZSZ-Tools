// 发布前模拟一次增量更新：以旧版应用作为本机文件，按新版清单只下载缺少的数据，
// 在临时目录拼出新版，与新版更新包逐文件比对；Mac 另做签名校验。
// 数据包优先读取新版更新包旁边或 --packs 指定目录中的本地文件，其余从 GitHub 已发布的 Release 分段下载。
const fs=require('node:fs/promises');
const {createReadStream}=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {Readable}=require('node:stream');
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {planDelta,fetchBlobs,assembleTree,validateManifest,scanDirectory,deltaName,packURL}=require('../business/delta-update.cjs');
const {artifactInfo}=require('./build-delta.cjs');
const mb=bytes=>(bytes/1024/1024).toFixed(1)+' MB';

async function mountDmg(file,cleanup){
 const mount=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-verify-'));
 await exec('hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,file]);
 cleanup.push(async()=>{await exec('hdiutil',['detach',mount]).catch(()=>exec('hdiutil',['detach','-force',mount]));await fs.rmdir(mount).catch(()=>{});});
 return path.join(mount,'钊叔工具箱.app');
}
async function extractZip(file,cleanup){
 const JSZip=require('jszip');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-verify-'));
 cleanup.push(()=>fs.rm(root,{recursive:true,force:true}));
 const zip=await JSZip.loadAsync(await fs.readFile(file));
 for(const [name,entry] of Object.entries(zip.files)){
  const target=path.join(root,...name.replace(/\/$/,'').split('/'));
  if(entry.dir){await fs.mkdir(target,{recursive:true});continue;}
  await fs.mkdir(path.dirname(target),{recursive:true});
  await fs.writeFile(target,await entry.async('nodebuffer'));
 }
 return root;
}
async function openTree(source,cleanup){
 if(source.endsWith('.dmg'))return mountDmg(source,cleanup);
 if(source.endsWith('.zip'))return extractZip(source,cleanup);
 return source;
}
async function snapshot(root,platform){
 const result=new Map();
 for await(const item of scanDirectory(root)){
  const mode=platform==='darwin'?item.mode:undefined;
  result.set(item.path,item.type==='file'?`file ${mode} ${crypto.createHash('sha256').update(await item.read()).digest('hex')}`:item.type==='link'?'link '+item.target:`dir ${mode}`);
 }
 return result;
}
function localRange(file){
 return async(start,end)=>createReadStream(file,{start,end});
}
async function remoteRange(url,start,end){
 const response=await fetch(url,{headers:{Range:`bytes=${start}-${end}`,'User-Agent':'ZSZ-Tools-Verifier'},redirect:'follow',signal:AbortSignal.timeout(120000)});
 if(response.status!==206)throw Error('分段下载失败：HTTP '+response.status+' '+url);
 return Readable.fromWeb(response.body);
}

async function verifyDelta({from,to,packs=[]}){
 const cleanup=[],info=artifactInfo(to),directory=path.dirname(to);
 try{
  const manifest=validateManifest(JSON.parse(await fs.readFile(path.join(directory,deltaName(info.version,info.platform,info.arch,'json')),'utf8')),info);
  const local=new Map();
  for(const [release,size] of Object.entries(manifest.packs)){
   for(const folder of [directory,...packs]){
    const file=path.join(folder,deltaName(release,info.platform,info.arch,'pack'));
    if(await fs.stat(file).then(stat=>stat.size===size,()=>false)){local.set(packURL(release,info.platform,info.arch),localRange(file));break;}
   }
  }
  const requests={local:0,remote:0};
  const getRange=(url,start,end)=>{const read=local.get(url);requests[read?'local':'remote']++;return read?read(start,end):remoteRange(url,start,end);};
  const old=await openTree(from,cleanup);
  const work=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-verify-'));cleanup.push(()=>fs.rm(work,{recursive:true,force:true}));
  const cacheDir=path.join(work,'blobs'),staged=path.join(work,info.platform==='darwin'?'钊叔工具箱.app':'slot');
  let started=Date.now();
  const plan=await planDelta({manifest,currentRoot:old,cacheDir});
  const planned=Date.now()-started;started=Date.now();
  await fetchBlobs({plan,platform:info.platform,arch:info.arch,cacheDir,getRange});
  const fetched=Date.now()-started;started=Date.now();
  await assembleTree({manifest,plan,staged,platform:info.platform});
  const assembled=Date.now()-started;
  const expected=await snapshot(await openTree(to,cleanup),info.platform),actual=await snapshot(staged,info.platform);
  const differences=[...new Set([...expected.keys(),...actual.keys()])].filter(key=>expected.get(key)!==actual.get(key));
  if(differences.length)throw Error('拼装结果与新版不一致：'+differences.slice(0,10).join('、'));
  if(info.platform==='darwin')await exec('codesign',['--verify','--deep','--strict',staged]);
  const full=(await fs.stat(to)).size;
  const result={from:path.basename(from),to:path.basename(to),files:actual.size,download:plan.bytes,ranges:plan.ranges.length,
   requests,full,saved:Math.round((1-plan.bytes/full)*1000)/10,timing:{planMs:planned,fetchMs:fetched,assembleMs:assembled}};
  console.log(`增量更新模拟通过：${result.from} → v${info.version}，需下载 ${mb(plan.bytes)}（${plan.ranges.length} 段），完整包 ${mb(full)}，节省 ${result.saved}%`);
  console.log(`  比对本机 ${planned} ms，下载 ${fetched} ms，拼装校验 ${assembled} ms；${actual.size} 个条目与新版逐一相同`+(info.platform==='darwin'?'，签名校验通过':''));
  return result;
 }finally{
  for(const step of cleanup.reverse())await step().catch(()=>{});
 }
}

if(require.main===module){
 const args=process.argv.slice(2),value=name=>{const at=args.indexOf(name);return at>=0?args[at+1]:null;};
 const from=value('--from'),to=value('--to'),packs=(value('--packs')||'').split(',').filter(Boolean).map(item=>path.resolve(item));
 if(!from||!to){console.error('用法：node scripts/verify-delta.cjs --from <旧版 .app、DMG、zip 或目录> --to <新版 DMG 或 zip> [--packs 目录,目录]');process.exit(2);}
 verifyDelta({from:path.resolve(from),to:path.resolve(to),packs}).catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports={verifyDelta};
