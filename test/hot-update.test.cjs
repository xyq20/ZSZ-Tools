const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {warmWindows}=require('../business/hot-update.cjs');
const {EXE}=require('../business/windows-versions.cjs');
test('Windows preparation starts the new program once as Node and reads its startup files',{skip:process.platform==='win32'&&'uses a shell script as the program'},async()=>{
 const staged=await fs.mkdtemp(path.join(os.tmpdir(),'update-warm-')),resources=path.join(staged,'resources'),proof=path.join(staged,'proof');
 try{
  await fs.mkdir(resources);await fs.writeFile(path.join(resources,'app.asar'),Buffer.alloc(3*1024*1024));
  await fs.writeFile(path.join(staged,EXE),`#!/bin/sh\nprintf '%s %s %s' "$ELECTRON_RUN_AS_NODE" "$1" "$2" > '${proof}'\n`,{mode:0o700});
  await warmWindows(staged,resources,new AbortController().signal);
  assert.equal(await fs.readFile(proof,'utf8'),'1 -e 0');
  // A failed warm-up only loses the speedup; it must not block the update.
  await fs.writeFile(path.join(staged,EXE),'#!/bin/sh\nexit 3\n',{mode:0o700});
  await warmWindows(staged,resources,new AbortController().signal);
  const controller=new AbortController();controller.abort();
  await assert.rejects(warmWindows(staged,resources,controller.signal),{name:'AbortError'});
 }finally{await fs.rm(staged,{recursive:true,force:true});}
});

test('the new version is identified from the app.asar header without keeping the archive open',async t=>{
 const {asarPackage}=require('../business/hot-update.cjs');
 const {asar}=require('./helpers/asar.cjs');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'update-asar-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'app.asar');
 await fs.writeFile(file,asar({'main.js':'start()','package.json':JSON.stringify({name:'team-toolkit',version:'1.2.3'})}));
 assert.deepEqual(await asarPackage(file),{name:'team-toolkit',version:'1.2.3'});
 // 读完即关闭：随后可直接删除，Windows 上删除暂存的新版不会被占用。
 await fs.rm(file);
 await fs.writeFile(file,asar({'main.js':'start()'}));
 await assert.rejects(asarPackage(file),/缺少 package.json/);
 await fs.writeFile(file,Buffer.alloc(12));
 await assert.rejects(asarPackage(file),/格式无效/);
});

test('delta preparation leaves a pre-existing staging directory intact', async t => {
 const {prepareDelta}=require('../business/hot-update.cjs');
 const parent=await fs.mkdtemp(path.join(os.tmpdir(),'delta-existing-'));
 t.after(()=>fs.rm(parent,{recursive:true,force:true}));
 const token='a'.repeat(32);
 const staged=path.join(parent,'.toolkit-update-'+token+'.app');
 await fs.mkdir(staged);
 const marker=path.join(staged,'owner');
 await fs.writeFile(marker,'previous');
 await assert.rejects(prepareDelta({platform:'darwin',token,
  executable:path.join(parent,'Toolkit.app','Contents','MacOS','Toolkit')}),{code:'EEXIST'});
 assert.equal(await fs.readFile(marker,'utf8'),'previous');
});
