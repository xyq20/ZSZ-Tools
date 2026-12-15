const fs = require('node:fs/promises');
const physicalStream = process.versions.electron ? require('original-fs') : require('node:fs');
const physical = physicalStream.promises;
const {Writable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const path = require('node:path');
const {execFile, spawn} = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const {setTimeout:delay} = require('node:timers/promises');
const {prepareStore, readActive, EXE} = require('./windows-versions.cjs');
const {assembleTree, removeTree, openRegular, readAt} = require('./delta-update.cjs');

// 删除未完成的新版：用不经过 asar 处理的文件接口，app.asar 才能当普通文件删掉。
// 删不掉时仍报告原来的错误，并留下退役标记，Windows 下次准备更新时再清理这个槽位。
async function abandon(staged) {
  await removeTree(staged).catch(()=>physical.writeFile(path.join(staged,'.toolkit-retired'),'').catch(()=>{}));
}

// 直接读取 app.asar 头部中的 package.json，不经过 Electron 的 asar 缓存，读完即关闭文件，
// 之后删除或替换暂存的新版时不会被占用。
async function asarPackage(file) {
  const {handle}=await openRegular(file);
  try {
    const prefix=await readAt(handle,0,16);
    const size=prefix?.readUInt32LE(4),length=prefix?.readUInt32LE(12);
    if(!prefix||length+8>size||size>64*1024*1024)throw Error('新版 app.asar 格式无效');
    const header=await readAt(handle,16,length);
    const entry=header&&JSON.parse(header.toString('utf8')).files?.['package.json'];
    const offset=Number(entry?.offset);
    if(!entry||entry.unpacked||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(entry.size)||entry.size>1024*1024)throw Error('新版 app.asar 中缺少 package.json');
    const data=await readAt(handle,8+size+offset,entry.size);
    if(!data)throw Error('新版 app.asar 格式无效');
    return JSON.parse(data.toString('utf8'));
  } finally {
    await handle.close();
  }
}

function runtime(resources, platform) {
  return {
    python: path.join(resources,'python',platform==='win32'?'python.exe':'bin/python3.12'),
    script: path.join(resources,'toolkit-update.py'),
  };
}

function macTarget(executable) {
  const target = path.resolve(executable,'../../..');
  if(!target.endsWith('.app') || target.includes('/AppTranslocation/') || target.startsWith('/Volumes/')) {
    throw Error('请先将工具箱放入“应用程序”后再更新');
  }
  return target;
}

// 增量更新以当前正在运行的版本作为本机文件来源。
function currentRoot(platform, executable) {
  return platform==='win32' ? path.dirname(executable) : macTarget(executable);
}

async function checkMacIdentity(app,version,signal) {
  const plist=path.join(app,'Contents/Info.plist');
  for(const [key,expected] of Object.entries({CFBundleIdentifier:'local.team.toolkit',CFBundleShortVersionString:version,CFBundleExecutable:'钊叔工具箱'})){
    const {stdout}=await exec('/usr/bin/plutil',['-extract',key,'raw','-o','-',plist],{signal});
    if(stdout.trim()!==expected)throw Error('更新包中的应用身份或版本不匹配');
  }
}

function macPrepared(target,staged) {
  return {target,staged,binary:path.join(staged,'Contents/MacOS/钊叔工具箱'),resources:path.join(staged,'Contents/Resources')};
}

async function macPayload({file,directory,executable,version,token,signal}) {
  const target = macTarget(executable);
  const parent=path.dirname(target);
  const staged=path.join(parent,'.toolkit-update-'+token+'.app');
  const mount=path.join(directory,'mount-'+token);
  await fs.mkdir(mount,{mode:0o700});
  let attached=false,owned=false;
  try {
    // Finish attachment before honoring cancellation so the image can always be detached.
    await exec('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-mountpoint',mount,file],{timeout:120000});
    attached=true;
    signal.throwIfAborted();
    const source=path.join(mount,'钊叔工具箱.app');
    await checkMacIdentity(source,version,signal);
    await fs.mkdir(staged,{mode:0o700});owned=true;
    await exec('/usr/bin/ditto',[source,staged],{timeout:240000,signal});
    return macPrepared(target,staged);
  } catch(error) {
    if(owned)await abandon(staged);
    throw error;
  } finally {
    if(attached)await exec('/usr/bin/hdiutil',['detach',mount],{timeout:30000}).catch(()=>
      exec('/usr/bin/hdiutil',['detach','-force',mount],{timeout:30000})).catch(async error=>{
       if(owned)await abandon(staged);
       throw error;
      });
    await fs.rmdir(mount).catch(()=>{});
  }
}

// Windows scans a new program on its first start and first file reads. Do that while preparing,
// so the restart does not wait for the scan.
async function warmWindows(staged,resources,signal,onProgress) {
  const files=(await fs.readdir(staged,{withFileTypes:true})).filter(entry=>entry.isFile()).map(entry=>path.join(staged,entry.name));
  files.push(path.join(resources,'app.asar'));
  let completed=0;
  onProgress?.('warmup',0,files.length);
  await exec(path.join(staged,EXE),['-e','0'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,timeout:120000,signal}).catch(()=>{});
  for(const file of files){
    signal.throwIfAborted();
    await pipeline(physicalStream.createReadStream(file),new Writable({write(chunk,encoding,done){done();}})).catch(()=>{});
    onProgress?.('warmup',++completed,files.length);
  }
  signal.throwIfAborted();
}

async function windowsPayload({file,executable,current,version,token,signal,resources}) {
  const store=await prepareStore(executable,current);
  const previousActive=await readActive(store);
  const staged=path.join(store,version+'-'+token);
  const worker=runtime(resources,'win32');
  await fs.mkdir(staged,{mode:0o700});
  try {
    await exec(worker.python,['-I','-B','-X','utf8',worker.script,'extract',file,staged],{windowsHide:true,timeout:300000,signal});
    return await finishWindows({staged,previousActive,resources,version,signal});
  } catch(error) {
    await abandon(staged);
    throw error;
  }
}

async function finishWindows({staged,previousActive,resources,version,signal,onProgress}) {
  const next=path.join(staged,'resources');
  const metadata=await asarPackage(path.join(next,'app.asar'));
  if(metadata.name!=='team-toolkit'||metadata.version!==version)throw Error('更新包中的应用身份或版本不匹配');
  await warmWindows(staged,next,signal,onProgress);
  // Local defaults belong to this installation; the public payload does not carry them.
  const defaults='taobao-reminders-defaults.json';
  try{await fs.copyFile(path.join(resources,defaults),path.join(next,defaults),require('node:fs').constants.COPYFILE_EXCL);}
  catch(error){if(!['ENOENT','EEXIST'].includes(error.code))throw error;}
  return {staged,previousActive,binary:path.join(staged,EXE),resources:next};
}

async function fingerprint(file) {
  const stat=await physical.lstat(file,{bigint:true});
  if(!stat.isFile())throw Error('新版程序文件无效，请重新下载');
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs].join('/');
}

async function seal(prepared,{platform,resources,signal}) {
  try{
    const nextRuntime=runtime(prepared.resources,platform);
    const files=[prepared.binary,path.join(prepared.resources,'app.asar'),nextRuntime.python,nextRuntime.script];
    prepared.files=files;
    prepared.stamps=await Promise.all(files.map(fingerprint));
    prepared.worker=runtime(resources,platform);
    signal.throwIfAborted();
    return prepared;
  }catch(error){
    await abandon(prepared.staged);
    throw error;
  }
}

async function prepareHot(options) {
  const prepared=options.platform==='win32'?await windowsPayload(options):await macPayload(options);
  return seal(prepared,options);
}

// 增量更新：在与完整包相同的暂存位置，用本机文件和已校验的下载数据拼出新版，之后沿用同一套切换与回滚。
async function prepareDelta({platform,manifest,plan,executable,current,version,token,signal,resources,onProgress}) {
  let staged,target=null,previousActive=null;
  if(platform==='win32'){
    const store=await prepareStore(executable,current);
    previousActive=await readActive(store);
    staged=path.join(store,version+'-'+token);
  }else{
    target=macTarget(executable);
    staged=path.join(path.dirname(target),'.toolkit-update-'+token+'.app');
  }
  await assembleTree({manifest,plan,staged,platform,signal,onProgress});
  try{
    let prepared;
    if(platform==='win32')prepared=await finishWindows({staged,previousActive,resources,version,signal,onProgress});
    onProgress?.('verify',0,0);
    if(platform!=='win32'){await checkMacIdentity(staged,version,signal);prepared=macPrepared(target,staged);}
    return await seal(prepared,{platform,resources,signal});
  }catch(error){
    await abandon(staged);
    throw error;
  }
}

async function assertPrepared(prepared) {
  const current=await Promise.all(prepared.files.map(fingerprint));
  if(current.some((value,index)=>value!==prepared.stamps[index]))throw Error('已准备的新版发生变化，请重新准备更新');
}

async function launchHot({prepared,executable,directory,token,version,clickedAt,currentVersion}) {
  const plan={staged:prepared.staged,target:prepared.target,previousActive:prepared.previousActive,
    executable,directory,token,version,currentVersion,clickedAt,parentPid:process.pid};
  const ready=path.join(directory,'helper-'+token+'.ready');
  const handle=await fs.open(path.join(directory,'install-helper.log'),'w',0o600);
  try{
    const child=spawn(prepared.worker.python,['-I','-B','-X','utf8',prepared.worker.script,'switch',JSON.stringify(plan)],
      {cwd:directory,detached:true,windowsHide:true,stdio:['ignore',handle.fd,handle.fd]});
    await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
    const end=Date.now()+10000;
    while(child.exitCode===null && child.signalCode===null && Date.now()<end){
      if(await fs.access(ready).then(()=>true,()=>false)){child.unref();return;}
      await delay(25);
    }
    if(child.exitCode===null && child.signalCode===null)child.kill();
    throw Error('更新助手未就绪，请查看 '+path.join(directory,'install-helper.log'));
  }finally{
    await handle.close();
  }
}

module.exports={prepareHot,prepareDelta,currentRoot,assertPrepared,launchHot,warmWindows,asarPackage};
