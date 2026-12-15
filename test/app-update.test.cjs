const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {Readable}=require('node:stream');
const {promisify}=require('node:util'),exec=promisify(require('node:child_process').execFile);
const {validateAsset,allowedURL,downloadFile,verifyFile,createUpdater,acknowledgeUpdate}=require('../business/app-update.cjs');
const bytes=Buffer.from('verified installer'),sha256=crypto.createHash('sha256').update(bytes).digest('hex');
function release(){return {tag_name:'v0.4.19',assets:[{name:'-0.4.19-mac-arm64.dmg',browser_download_url:'https://github.com/xyq20/ZSZ-Tools/releases/download/v0.4.19/-0.4.19-mac-arm64.dmg',size:bytes.length,digest:'sha256:'+sha256}]};}
const info=()=>validateAsset(release(),'0.4.18','darwin','arm64');
test('automatic update requires exact release version, trusted URL, size and SHA-256',()=>{
 assert.equal(info().sha256,sha256);
 for(const change of [r=>delete r.assets[0].digest,r=>r.assets[0].size=0,r=>r.assets[0].digest='sha256:bad',r=>r.assets[0].browser_download_url=r.assets[0].browser_download_url.replace('/v0.4.19/','/v0.4.18/')]){const r=release();change(r);assert.throws(()=>validateAsset(r,'0.4.18','darwin','arm64'));}
 for(const url of ['http://github.com/x','https://evil.example/x','https://github.com.evil.example/x','https://user:password@github.com/x'])assert.throws(()=>allowedURL(url));
 assert.equal(allowedURL('https://release-assets.githubusercontent.com/file').hostname,'release-assets.githubusercontent.com');
});
test('download only promotes complete verified bytes; corrupt, truncated, excessive and cancelled files leave no partial',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'update-download-')),file=path.join(dir,'installer');
 try{
  const progress=[];await downloadFile(info(),file,{getResponse:async()=>Readable.from([bytes]),onProgress:(n)=>progress.push(n)});await verifyFile(file,info());assert.equal(progress.at(-1),bytes.length);
  for(const data of [Buffer.from('x'),Buffer.alloc(bytes.length,1),Buffer.alloc(bytes.length+1)]){
   await assert.rejects(downloadFile(info(),file,{getResponse:async()=>Readable.from([data])}));assert.deepEqual(await fs.readFile(file),bytes);await assert.rejects(fs.stat(file+'.part'));
  }
  const controller=new AbortController();controller.abort();await assert.rejects(downloadFile(info(),file,{signal:controller.signal,getResponse:async()=>Readable.from([bytes])}));await assert.rejects(fs.stat(file+'.part'));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('update controller deduplicates download, blocks busy installs, preserves login before helper and retries errors',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'update-state-'));let busy=false,locked=false,downloads=0,flushFails=false;const events=[];
 const business={isBusy:()=>busy,beginUpdate:()=>{if(busy)throw Error('busy');locked=true;events.push('lock');},endUpdate:()=>{locked=false;},flushLogin:async()=>{events.push('flush');if(flushFails)throw Error('flush failed');}};
 const app={isPackaged:true,getVersion:()=> '0.4.18',getPath:k=>k==='exe'?'/Applications/test.app/Contents/MacOS/test':dir,quit:()=>events.push('quit')};
 const updater=createUpdater({app,business,platform:'darwin',arch:'arm64',fetchRelease:async()=>release(),downloader:async(i,f)=>{downloads++;await fs.writeFile(f,bytes);},prepare:async()=>{events.push('prepare');return {staged:path.join(dir,'staged')};},validatePrepared:async()=>{},launch:async()=>events.push('launch')});
 try{
  const checked=await updater.check();assert.equal(checked.status,'available');assert.equal(checked.message,'');await Promise.all([updater.download(),updater.download()]);assert.equal(downloads,1);assert.deepEqual(events,['prepare']);
  busy=true;await assert.rejects(updater.install(),/任务/);assert.equal(locked,false);busy=false;
  flushFails=true;await assert.rejects(updater.install(),/flush failed/);assert.equal(locked,false);assert.equal(updater.state().status,'downloaded');assert(!events.includes('launch'));
  flushFails=false;events.length=0;await updater.install();assert.deepEqual(events,['lock','flush','launch','quit']);assert(updater.canQuit());
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('Windows prefers the exact matching authenticated hot payload and rejects an ambiguous offer',()=>{
 const asset=ext=>({name:'-0.4.19-win-x64.'+ext,browser_download_url:'https://github.com/xyq20/ZSZ-Tools/releases/download/v0.4.19/-0.4.19-win-x64.'+ext,size:99,digest:'sha256:'+sha256});
 const r={tag_name:'v0.4.19',assets:[asset('zip'),asset('exe')]};
 assert.equal(validateAsset(r,'0.4.18','win32','x64').kind,'windows-hot');
 for(const url of ['https://other.invalid/test.zip',asset('exe').browser_download_url]){
  const modified={...r,assets:[{...asset('zip'),browser_download_url:url},asset('exe')]};
  assert.throws(()=>validateAsset(modified,'0.4.18','win32','x64'));
 }
 assert.throws(()=>validateAsset({...r,assets:[...r.assets,asset('zip')]},'0.4.18','win32','x64'));
});
test('only the requested interactive visible process writes a hot-update window receipt',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-window-'));
 t.after(()=>fs.rm(root,{force:true,recursive:true}));
 const directory=path.join(root,'updates','0.4.19-win32-x64'),token='f'.repeat(32);
 await fs.mkdir(directory,{recursive:true});
 const pending=path.join(root,'updates','pending.json'),windowFile=path.join(directory,'window-'+token+'.json');
 await fs.writeFile(pending,JSON.stringify({schema:2,directory,token,version:'0.4.19'}));
 const app={getVersion:()=>'0.4.19',getPath:()=>root};
 const ack=(visible,interactive)=>acknowledgeUpdate(app,'win32',{visible,interactive,focused:true});
 await ack(true,true);await assert.rejects(fs.stat(windowFile),{code:'ENOENT'});
 process.argv.push('--toolkit-update-token='+token);
 try{
  await ack(false,true);await ack(true,false);await assert.rejects(fs.stat(windowFile),{code:'ENOENT'});
  await ack(true,true);
 }finally{process.argv.pop();}
 const proof=JSON.parse(await fs.readFile(windowFile));
 assert.equal(proof.pid,process.pid);assert.equal(proof.token,token);assert.equal(proof.executable,process.execPath);
 await fs.stat(pending);await assert.rejects(fs.stat(path.join(directory,'healthy')),{code:'ENOENT'});
});
test('the Windows shortcut selects only an installed newer slot and does not redirect that slot again',async t=>{
 const {launchTarget}=require('../business/windows-versions.cjs');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-shortcut-'));
 t.after(()=>fs.rm(dir,{force:true,recursive:true}));
 const prior=process.env.LOCALAPPDATA;
 process.env.LOCALAPPDATA=dir;
 t.after(()=>{if(prior===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=prior;});
 const executable=path.join(dir,'钊叔工具箱.exe'),store=path.join(dir,'.toolkit-versions');
 await fs.writeFile(executable,'fixture');
 assert.equal(launchTarget(executable,'1.0.0'),null);
 const slot='1.1.0-'+'a'.repeat(32),next=path.join(store,slot,path.basename(executable));
 await fs.mkdir(path.dirname(next),{recursive:true});await fs.writeFile(next,'fixture');
 await fs.writeFile(path.join(store,'active.json'),JSON.stringify({slot}));
 assert.equal(launchTarget(executable,'1.0.0'),next);
 assert.equal(launchTarget(next,'1.1.0'),null);
 assert.equal(launchTarget(executable,'2.0.0'),null);
});

test('offline automatic check is logged and can recover on manual retry', async t => {
 const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'automatic-check-'));
 t.after(() => fs.rm(directory, {recursive:true, force:true}));
 let online = false;
 let requests = 0;
 const updater = createUpdater({
  app: {getPath:()=>directory, getVersion:()=>'0.4.18'},
  platform:'darwin', arch:'arm64',
  fetchRelease:async()=>{
   requests++;
   if (!online) throw Error('ENETUNREACH');
   return release();
  }
 });
 const [auto, manual] = await Promise.all([updater.check('自动'), updater.check()]);
 assert.equal(requests, 1);
 assert.equal(auto.status, 'error');
 assert.equal(manual.status, 'error');
 online = true;
 assert.equal((await updater.check()).status, 'available');
 const log = await fs.readFile(path.join(directory,'updates','update-events.log'),'utf8');
 assert.match(log,/自动.*checking → error.*ENETUNREACH/);
 assert.match(log,/手动.*checking → available/);
});

const delta=require('../business/delta-update.cjs');
const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
// 构造一个带增量清单的发布：旧版作为本机已安装的应用，新版只改动一个文件。
async function incrementalRelease(t,{fullSize=64*1024*1024,manifestDigest}={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'update-delta-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const write=async(root,files)=>{for(const [name,data] of Object.entries(files)){const file=path.join(root,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,data);}};
 const shared=crypto.randomBytes(300000),changed=crypto.randomBytes(40000);
 const oldRoot=path.join(dir,'installed.app'),newRoot=path.join(dir,'release.app'),packFile=path.join(dir,'pack');
 await write(oldRoot,{'Contents/Info.plist':'0.4.18','Contents/Resources/app.asar':crypto.randomBytes(40000),'Contents/Resources/shared.bin':shared});
 await write(newRoot,{'Contents/Info.plist':'0.4.19','Contents/Resources/app.asar':changed,'Contents/Resources/shared.bin':shared});
 const {manifest}=await delta.createDelta({version:'0.4.19',platform:'darwin',arch:'arm64',items:delta.scanDirectory(newRoot),packFile});
 const json=Buffer.from(JSON.stringify(manifest)),pack=await fs.readFile(packFile);
 const base='https://github.com/xyq20/ZSZ-Tools/releases/download/v0.4.19/',name=delta.deltaName('0.4.19','darwin','arm64','json');
 const release={tag_name:'v0.4.19',assets:[
  {name:'-0.4.19-mac-arm64.dmg',browser_download_url:base+'-0.4.19-mac-arm64.dmg',size:fullSize,digest:'sha256:'+sha256},
  {name,browser_download_url:base+name,size:json.length,digest:'sha256:'+(manifestDigest||digest(json))}]};
 const calls={full:0,manifest:0,ranges:0,prepare:0};
 const options=overrides=>({
  app:{isPackaged:true,getVersion:()=>'0.4.18',getPath:k=>k==='exe'?path.join(oldRoot,'Contents/MacOS/钊叔工具箱'):dir,quit:()=>{}},
  business:{isBusy:()=>false,beginUpdate(){},endUpdate(){},flushLogin:async()=>{}},
  platform:'darwin',arch:'arm64',fetchRelease:async()=>release,locate:()=>oldRoot,
  downloader:async(item,file)=>{if(item.download.endsWith('.delta.json')){calls.manifest++;await fs.writeFile(file,json);}else{calls.full++;await fs.writeFile(file,bytes);}},
  getRange:async(url,start,end)=>{calls.ranges++;assert.equal(url,delta.packURL('0.4.19','darwin','arm64'));return Readable.from([pack.subarray(start,end+1)]);},
  prepareFromDelta:async({manifest:value,plan,token,signal})=>{const staged=path.join(dir,'staged-'+token);await delta.assembleTree({manifest:value,plan,staged,platform:'darwin',signal});return {staged};},
  prepare:async({token})=>{calls.prepare++;return {staged:path.join(dir,'full-'+token)};},
  validatePrepared:async()=>{},launch:async()=>{},
  ...overrides});
 const snapshot=async root=>{const result={};for await(const item of delta.scanDirectory(root))result[item.path]=item.type==='file'?digest(await item.read()):item.type;return result;};
 const log=()=>fs.readFile(path.join(dir,'updates','update-events.log'),'utf8');
 return {dir,newRoot,json,options,calls,snapshot,log,directory:path.join(dir,'updates','0.4.19-darwin-arm64')};
}

test('an incremental update downloads only the changed data and prepares the exact new app',async t=>{
 const fixture=await incrementalRelease(t);
 const updater=createUpdater(fixture.options());
 const checked=await updater.check();
 assert.equal(checked.delta.sha256.length,64);assert.match(checked.message,/增量更新/);
 const done=await updater.download();
 assert.equal(done.status,'downloaded');assert.equal(done.mode,'delta');assert.equal(done.fullSize,64*1024*1024);
 assert(done.total>=40000&&done.total<100000,'只下载改动的文件：'+done.total);
 assert.deepEqual({full:fixture.calls.full,prepare:fixture.calls.prepare,manifest:fixture.calls.manifest},{full:0,prepare:0,manifest:1});
 assert(fixture.calls.ranges>0);
 const staged=(await fs.readdir(fixture.dir)).find(name=>name.startsWith('staged-'));
 assert.deepEqual(await fixture.snapshot(path.join(fixture.dir,staged)),await fixture.snapshot(fixture.newRoot));
 // 增量数据保留到新版装好：未重启就退出时，下次不必重新下载。
 assert((await fs.stat(path.join(fixture.directory,'delta-blobs'))).isDirectory());
 assert.match(await fixture.log(),/available → downloading · 等待间隔 \d+ ms · 增量/);
});

test('incremental download falls back to the full package after bad data or a large change',async t=>{
 const broken=await incrementalRelease(t);
 const updater=createUpdater(broken.options({getRange:async(url,start,end)=>Readable.from([Buffer.alloc(end-start+1,7)])}));
 await updater.check();
 const done=await updater.download();
 assert.equal(done.status,'downloaded');assert.equal(done.mode,'full');
 assert.deepEqual({full:broken.calls.full,prepare:broken.calls.prepare},{full:1,prepare:1});
 await assert.rejects(fs.stat(path.join(broken.directory,'delta-blobs')),{code:'ENOENT'});
 assert.match(await broken.log(),/downloading → downloading · .*完整包.*增量更新未完成（增量数据校验失败/);

 const large=await incrementalRelease(t,{fullSize:60000});
 const second=createUpdater(large.options());
 await second.check();
 const result=await second.download();
 assert.equal(result.mode,'full');assert.equal(large.calls.ranges,0);assert.equal(large.calls.full,1);
 assert.match(await large.log(),/本次更新变化较大，正在改为下载完整安装包/);
});

test('cancelling an incremental download stops without starting the full package',async t=>{
 const fixture=await incrementalRelease(t);
 let started;const waiting=new Promise(resolve=>{started=resolve;});
 const updater=createUpdater(fixture.options({getRange:(url,start,end,signal)=>new Promise((resolve,reject)=>{started();signal.addEventListener('abort',()=>reject(signal.reason),{once:true});})}));
 await updater.check();
 const pending=updater.download();
 assert.equal(updater.state().total,null,'比对完成前不显示下载大小');
 await waiting;updater.cancel();
 const result=await pending;
 assert.equal(result.status,'available');assert.match(result.message,/已取消/);
 assert.equal(fixture.calls.full,0);
 assert.deepEqual((await fs.readdir(fixture.dir)).filter(name=>name.startsWith('staged-')),[]);
});

test('invalid incremental metadata is ignored and a misplaced app is reported before any download',async t=>{
 const fixture=await incrementalRelease(t,{manifestDigest:'bad'});
 const updater=createUpdater(fixture.options());
 assert.equal((await updater.check()).delta,null);
 assert.equal((await updater.download()).mode,'full');assert.equal(fixture.calls.manifest,0);

 const misplaced=await incrementalRelease(t);
 const second=createUpdater(misplaced.options({locate:()=>{throw Error('请先将工具箱放入“应用程序”后再更新');}}));
 await second.check();
 const result=await second.download();
 assert.equal(result.status,'available');assert.match(result.message,/应用程序/);
 assert.deepEqual({full:misplaced.calls.full,manifest:misplaced.calls.manifest},{full:0,manifest:0});
});

test('the incremental manifest is parsed from the same bytes that passed the checksum',async t=>{
 const fixture=await incrementalRelease(t);
 // 模拟校验之后文件被改写：磁盘上的清单与发布记录的 SHA-256 不符，大小相同。
 const forged=Buffer.from(fixture.json.toString().replace('"mode":420','"mode":493'));
 assert.equal(forged.length,fixture.json.length);assert(!forged.equals(fixture.json));
 const updater=createUpdater(fixture.options({downloader:async(item,file)=>{
  if(item.download.endsWith('.delta.json')){fixture.calls.manifest++;await fs.writeFile(file,forged);}
  else{fixture.calls.full++;await fs.writeFile(file,bytes);}
 }}));
 await updater.check();
 const done=await updater.download();
 assert.equal(done.mode,'full');assert.equal(fixture.calls.ranges,0);assert.equal(fixture.calls.full,1);
 assert.match(await fixture.log(),/增量清单校验失败/);
});

test('a disk space or permission error is reported without downloading the full package',async t=>{
 const fixture=await incrementalRelease(t);
 const updater=createUpdater(fixture.options({prepareFromDelta:async()=>{
  throw Object.assign(Error("EACCES: permission denied, mkdir '/Applications/.toolkit-update.app'"),{code:'EACCES'});
 }}));
 await updater.check();
 const result=await updater.download();
 assert.equal(result.status,'available');assert.match(result.message,/EACCES/);
 assert.deepEqual({full:fixture.calls.full,prepare:fixture.calls.prepare},{full:0,prepare:0});
});

test('the full package fallback prepares in a new location',async t=>{
 const fixture=await incrementalRelease(t),tokens=[];
 const updater=createUpdater(fixture.options({
  prepareFromDelta:async({token})=>{tokens.push(token);throw Error('拼装后的文件校验失败：Contents/Info.plist');},
  prepare:async({token})=>{tokens.push(token);fixture.calls.prepare++;return {staged:path.join(fixture.dir,'full-'+token)};}}));
 await updater.check();
 assert.equal((await updater.download()).mode,'full');
 assert.equal(tokens.length,2);assert.notEqual(tokens[0],tokens[1]);
});

test('cancelling just after the new version is assembled discards it',async t=>{
 const fixture=await incrementalRelease(t),base=fixture.options();let updater;
 updater=createUpdater({...base,prepareFromDelta:async options=>{const prepared=await base.prepareFromDelta(options);updater.cancel();return prepared;}});
 await updater.check();
 const result=await updater.download();
 assert.equal(result.status,'available');assert.match(result.message,/已取消/);
 assert.deepEqual((await fs.readdir(fixture.dir)).filter(name=>name.startsWith('staged-')),[]);
});

test('a verified full package already on disk is used without comparing files',async t=>{
 const fixture=await incrementalRelease(t,{fullSize:bytes.length});
 await fs.mkdir(fixture.directory,{recursive:true});
 await fs.writeFile(path.join(fixture.directory,'installer.dmg'),bytes);
 const updater=createUpdater(fixture.options());
 await updater.check();
 const done=await updater.download();
 assert.equal(done.status,'downloaded');assert.equal(done.mode,'full');
 assert.deepEqual(fixture.calls,{full:0,manifest:0,ranges:0,prepare:1});
});

test('incremental data survives quitting before the restart and is cleared once the version is installed',async t=>{
 const fixture=await incrementalRelease(t);
 const first=createUpdater(fixture.options());
 await first.check();await first.download();
 const ranges=fixture.calls.ranges;assert(ranges>0);
 // 未点「重启更新」就退出：已准备的新版丢弃，下载的数据保留。
 await first.dispose();
 assert.deepEqual((await fs.readdir(fixture.dir)).filter(name=>name.startsWith('staged-')),[]);
 const second=createUpdater(fixture.options());
 await second.check();
 const again=await second.download();
 assert.equal(again.status,'downloaded');assert.equal(again.total,0);
 assert.deepEqual({ranges:fixture.calls.ranges,manifest:fixture.calls.manifest},{ranges,manifest:1});
 await second.dispose();
 // 新版装好后检查更新：这个版本的增量数据不再需要。
 const base=fixture.options(),installed=createUpdater({...base,app:{...base.app,getVersion:()=>'0.4.19'}});
 assert.equal((await installed.check()).status,'current');
 await assert.rejects(fs.stat(path.join(fixture.directory,'delta-blobs')),{code:'ENOENT'});
 await assert.rejects(fs.stat(path.join(fixture.directory,'delta.json')),{code:'ENOENT'});
});

// 不替换增量准备、定位与封存：Mac 核对 Info.plist 中的身份和版本，Windows 读取 app.asar 中的 package.json。
const {asar}=require('./helpers/asar.cjs');
const plist=version=>`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>钊叔工具箱</string>
<key>CFBundleIdentifier</key><string>local.team.toolkit</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>
`;
async function installedRelease(t,platform,{identity='0.4.19'}={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'update-real-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const mac=platform==='darwin',arch=mac?'arm64':'x64',shared=crypto.randomBytes(300000);
 const meta=version=>asar({'main.js':'start('+version+')','package.json':JSON.stringify({name:'team-toolkit',version})});
 const layout=(version,label=version)=>mac?{
  'Contents/Info.plist':plist(label),'Contents/MacOS/钊叔工具箱':{data:'#!/bin/sh\necho '+version+'\n',mode:0o755},
  'Contents/Resources/app.asar':meta(version),'Contents/Resources/shared.bin':shared,
  'Contents/Resources/python/bin/python3.12':{data:'python',mode:0o755},'Contents/Resources/toolkit-update.py':'switch()',
  'Contents/Frameworks/Lib.framework/Versions/A/Lib':'library','Contents/Frameworks/Lib.framework/Versions/Current':{link:'A'},
  'Contents/Frameworks/Lib.framework/Lib':{link:'Versions/Current/Lib'},
 }:{
  '钊叔工具箱.exe':'program '+version,'resources/app.asar':meta(label),'resources/shared.bin':shared,
  'resources/python/python.exe':'python','resources/toolkit-update.py':'switch()',
 };
 const write=async(root,files)=>{
  for(const [name,spec] of Object.entries(files)){
   const file=path.join(root,...name.split('/')),options=typeof spec==='object'&&!Buffer.isBuffer(spec)?spec:{data:spec};
   await fs.mkdir(path.dirname(file),{recursive:true});
   if(options.link){await fs.symlink(options.link,file);continue;}
   await fs.writeFile(file,options.data);await fs.chmod(file,options.mode??0o644);
  }
 };
 const oldRoot=path.join(dir,mac?'Applications/钊叔工具箱.app':'install'),newRoot=path.join(dir,mac?'release/钊叔工具箱.app':'release');
 await write(oldRoot,{...layout('0.4.18'),...(mac?{}:{'resources/taobao-reminders-defaults.json':'{"local":true}'})});
 await write(newRoot,layout('0.4.19',identity));
 const packFile=path.join(dir,'pack');
 const {manifest}=await delta.createDelta({version:'0.4.19',platform,arch,items:delta.scanDirectory(newRoot),packFile});
 const json=Buffer.from(JSON.stringify(manifest)),pack=await fs.readFile(packFile);
 const base='https://github.com/xyq20/ZSZ-Tools/releases/download/v0.4.19/',name=delta.deltaName('0.4.19',platform,arch,'json');
 const asset=name=>({name,browser_download_url:base+name,size:64*1024*1024,digest:'sha256:'+sha256});
 const release={tag_name:'v0.4.19',assets:[...(mac?[asset('-0.4.19-mac-arm64.dmg')]:[asset('-0.4.19-win-x64.exe'),asset('-0.4.19-win-x64.zip')]),
  {name,browser_download_url:base+name,size:json.length,digest:'sha256:'+digest(json)}]};
 const calls={full:0,prepare:0},prior=Object.getOwnPropertyDescriptor(process,'resourcesPath');
 process.resourcesPath=path.join(oldRoot,mac?'Contents/Resources':'resources');
 t.after(()=>{if(prior)Object.defineProperty(process,'resourcesPath',prior);else delete process.resourcesPath;});
 const updates=[];
 let launched=null;
 const updater=createUpdater({
  notify:state=>updates.push(state),
  app:{isPackaged:true,getVersion:()=>'0.4.18',getPath:k=>k==='exe'?path.join(oldRoot,mac?'Contents/MacOS/钊叔工具箱':'钊叔工具箱.exe'):dir,quit:()=>{}},
  business:{isBusy:()=>false,beginUpdate(){},endUpdate(){},flushLogin:async()=>{}},
  platform,arch,fetchRelease:async()=>release,
  downloader:async(item,file)=>{if(item.download.endsWith('.delta.json'))await fs.writeFile(file,json);else{calls.full++;await fs.writeFile(file,bytes);}},
  getRange:async(url,start,end)=>Readable.from([pack.subarray(start,end+1)]),
  prepare:async()=>{calls.prepare++;return {staged:path.join(dir,'full')};},
  launch:async options=>{launched=options;}});
 const contents=async root=>{
  const result={};
  for await(const item of delta.scanDirectory(root)){
   const mode=mac&&item.type!=='link'?' '+item.mode.toString(8):'';
   result[item.path]=item.type==='file'?digest(await item.read())+mode:item.type==='link'?'→ '+item.target:'dir'+mode;
  }
  return result;
 };
 // 增量方式拼出的新版放在与完整包相同的暂存位置。
 const staged=async()=>{
  const parent=mac?path.dirname(oldRoot):path.join(oldRoot,'.toolkit-versions');
  const names=await fs.readdir(parent).catch(()=>[]);
  return names.filter(entry=>mac?/^\.toolkit-update-[a-f0-9]{32}\.app$/.test(entry):/^0\.4\.19-[a-f0-9]{32}$/.test(entry)).map(entry=>path.join(parent,entry));
 };
 return {updater,calls,contents,staged,oldRoot,newRoot,updates,launched:()=>launched};
}

for(const platform of ['darwin','win32']){
 const skip=platform==='darwin'&&process.platform!=='darwin'&&'Mac 身份核对需要 plutil';
 test(`incremental preparation on ${platform} rebuilds, identifies and seals the new version without stand-ins`,{skip},async t=>{
  const fixture=await installedRelease(t,platform);
  await fixture.updater.check();
  const done=await fixture.updater.download();
  assert.equal(done.status,'downloaded',done.message);assert.equal(done.mode,'delta');
  const progress=fixture.updates.filter(state=>['downloading','preparing'].includes(state.status));
  for(const stage of ['manifest','compare','transfer','assemble','verify']){
   assert.ok(progress.some(state=>state.phase===stage),'missing update progress: '+stage);
  }
  if(platform==='win32')assert.ok(progress.some(state=>state.phase==='warmup'&&state.completed>0));
  for(const phase of ['compare','assemble']){
   assert.ok(progress.some(state=>state.phase===phase&&state.completed>0&&state.completed<state.count));
  }
  assert.ok(progress.every((state,i)=>state.percent<100 && (!i||state.percent>=progress[i-1].percent)));
  assert.equal(done.percent,100);
  assert.equal(done.phase,null);
  assert.deepEqual(fixture.calls,{full:0,prepare:0});
  const [staged,...extra]=await fixture.staged();
  assert(staged&&!extra.length);
  const expected=await fixture.contents(fixture.newRoot);
  // Windows 沿用本机安装中的默认设置文件，公开的更新包里没有它。
  if(platform==='win32')expected['resources/taobao-reminders-defaults.json']=digest('{"local":true}');
  assert.deepEqual(await fixture.contents(staged),expected);
  await fixture.updater.install();
  const {prepared}=fixture.launched();
  assert.equal(prepared.staged,staged);assert.equal(prepared.files.length,4);
  // Mac 换入正式位置；Windows 在版本槽中启用，记下切换前的槽位。
  if(platform==='darwin')assert.equal(prepared.target,fixture.oldRoot);else assert.equal(prepared.previousActive,null);
 });
 test(`a new ${platform} version with the wrong identity is removed and replaced by the full package`,{skip},async t=>{
  const fixture=await installedRelease(t,platform,{identity:'0.4.20'});
  await fixture.updater.check();
  const done=await fixture.updater.download();
  assert.equal(done.status,'downloaded');assert.equal(done.mode,'full');
  assert.deepEqual(fixture.calls,{full:1,prepare:1});
  assert.deepEqual(await fixture.staged(),[]);
 });
}
