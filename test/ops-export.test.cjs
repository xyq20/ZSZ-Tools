const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const JSZip=require('jszip');
const {begin,context,mark}=require('../business/ops-trace.cjs');
const {createActivity,createRedactor}=require('../business/diagnostics.cjs');
const {register,buildArchive}=require('../business/ops-export.cjs');
const redact=createRedactor();
const snapshot={generatedAt:'2026-12-31T16:01:02Z',app:{version:'0.5.5',platform:'win32'},runtime:{},paths:{home:'PRIVATE'},tools:{data:'PRIVATE'}};

test('project journals and portable zip preserve timing, unfinished jobs and safe evidence after restart',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'ops-'));
 t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const activity=createActivity({directory,version:'0.5.5',redact});
 const task=begin('price','price-query',redact,activity.checkpoint);
 await context.run(task,async()=>{
   mark('https://example.com/orders?sig=PRIVATE');
   await Promise.resolve();
   mark('业务码 901 token=PRIVATE');
 });
 activity.record({...task,kind:'TimeoutError',ok:false,ms:80,error:'登录过期 cookie=PRIVATE'});
 const live=begin('sycm','sycm-start',redact,activity.checkpoint);
 activity.record({tool:'monthly',action:'monthly-inspect',ok:true,ms:10});
 await activity.flush();
 const reloaded=createActivity({directory,redact});
 const data=await reloaded.archive();
 const zip=await JSZip.loadAsync(await buildArchive(snapshot,data,redact));
 const texts=await Promise.all(Object.values(zip.files).filter(f=>!f.dir).map(f=>f.async('string')));
 const all=texts.join('\n');
 assert.doesNotMatch(all,/PRIVATE/);
 assert.match(all,/2027-01-01 00:01:02/);
 assert.match(all,/业务码 901/);
 assert.match(all,/TimeoutError/);
 assert.match(all,new RegExp(live.id));
 assert.equal(data.projects.find(p=>p.tool==='price').unfinished.length,0);
 assert.ok(zip.file('批量导入价格/操作记录.txt'));
 assert.ok(zip.file('分级总表/排障数据.json'));
 assert.ok(zip.file('生意参谋数据抓取/排障数据.json'));
});
test('export rejects subframes, ignores renderer paths and saves only on user confirmation',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'ziptest-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const win={isDestroyed:()=>false,webContents:{mainFrame:{}}};
 const event={sender:win.webContents,senderFrame:win.webContents.mainFrame};
 let fn,canceled=true;
 const filePath=path.join(folder,'ops.zip');
 register({ipcMain:{handle:(_,handler)=>fn=handler},win,redact,
  diagnostics:{snapshot:async()=>snapshot},activity:{archive:async()=>({projects:[]})},
  dialog:{showSaveDialog:async()=>({canceled,filePath})}});
 await assert.rejects(fn({...event,senderFrame:{}}),/非法/);
 assert.equal((await fn(event)).data,false);
 assert.deepEqual(await fs.readdir(folder),[]);
 canceled=false;
 assert.equal((await fn(event,'unsafe')).data,true);
 assert.deepEqual(await fs.readdir(folder),['ops.zip']);
 assert.ok((await JSZip.loadAsync(await fs.readFile(filePath))).file('先看这里.txt'));
});

test('every project retains bounded timings and only numerical page evidence on failure',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'ops-all-'));
 t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const tools=['erp-stock-rules','taobao-reminders','taobao-stock','taobao-soutu','return-rate','monthly','report','price','sycm','taobao'];
 const a=createActivity({directory,redact,capture:async tool=>tool==='price'?['PRIVATE']:[1280,820,8,2,4,29,1,0]});
 for(const tool of tools){
  const task=begin(tool,tool+'-test',redact,a.checkpoint);
  for(let step=0;step<50;step++)task.mark('第 '+step+' 步 密码：PRIVATE');
  a.record({...task,ok:false,error:'HTTP 401',ms:100});
 }
 await a.flush();
 const data=await createActivity({directory,redact}).archive();
 assert.equal(data.projects.length,tools.length);
 assert.doesNotMatch(JSON.stringify(data),/PRIVATE/);
 for(const {tool,events} of data.projects){
  assert.equal(events[0].timeline.length,32);
  assert.match(events[0].timeline.at(-1).label,/49 步/);
  if(tool==='price')assert.ok(!events[0].screen);
  else assert.match(events[0].screen,/1280×820.*已选 4/);
 }
});
