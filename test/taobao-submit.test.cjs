const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {chromium}=require('playwright-core');
const platform=require('../modules/taobao/scripts/platform');
const model=require('../modules/taobao/scripts/model');
const preparedBatch=require('../modules/taobao/scripts/run-prepared-batch');

const files=['甲.mp4','乙.mp4'];
const topic='核验话题';
const title=file=>'核验文案 '+file;

// Simulate the browser while exercising the desktop tool, finalizer and journal on real files.
test('Taobao only records an attempted submission for the confirmed batch',async t=>{
 const temp=await fsp.mkdtemp(path.join(os.tmpdir(),'toolkit-taobao-submit-'));
 t.after(()=>fsp.rm(temp,{recursive:true,force:true}));
 const originalPrograms=process.env.PROGRAMFILES;
 if(!originalPrograms)process.env.PROGRAMFILES=path.join(temp,'programs');
 t.after(()=>{
  if(originalPrograms===undefined)delete process.env.PROGRAMFILES;
  else process.env.PROGRAMFILES=originalPrograms;
 });
 const exists=fs.existsSync;
 t.mock.method(fs,'existsSync',candidate=>/Google Chrome\.app|chrome\.exe$/.test(String(candidate))||exists(candidate));
 const folder=path.join(temp,'素材'),empty=path.join(temp,'空目录'),other=path.join(temp,'另一批');
 await Promise.all([folder,empty,other].map(dir=>fsp.mkdir(dir)));
 for(const name of files)await fsp.writeFile(path.join(folder,name),'synthetic '+name);
 await fsp.writeFile(path.join(other,'丙.mp4'),'another synthetic video');
 let scene;
 t.mock.method(platform,'inspectMedia',async(_,rows)=>rows);
 t.mock.method(platform,'upload',async(_,rows)=>{scene.visible=rows.map(row=>row.file);return rows;});
 t.mock.method(platform,'collectProducts',async(_,rows)=>rows.map(row=>({...row,product_id:'123',product_name:'核验商品'})));
 t.mock.method(platform,'fetchTopics',async()=>[{title:topic}]);
 t.mock.method(platform,'selectVideo',async(_,file)=>{
  if(scene.mode==='bad-row'&&file===files[1])throw Error('视频字段已变化');
  scene.selected=file;
 });
 t.mock.method(platform,'removeVideoFromBatch',async()=>{throw Error('发布阶段不得删除确认过的视频');});
 t.mock.method(platform,'assertAiOptimizationOff',async()=>{});
 t.mock.method(model,'generateChoices',async({items})=>items.map(item=>({...item,caption:title(item.file),topic_title:topic})));
 t.mock.method(preparedBatch,'runPreparedBatch',async(_,choices)=>({status:'ready_for_publish',choices,failed:[]}));
 const frame={
  url:()=> 'https://huodong.taobao.com/qianniu-batch-video',
  waitForFunction:async()=>{},
  getByPlaceholder:()=>({inputValue:async()=>title(scene.selected)}),
  locator(selector){
   if(selector==='#root')return {waitFor:async()=>{},innerText:async()=>`批量发布（${scene.visible.length}/100） ${topic} 1/6`};
   if(selector==='.rich-text-content')return {innerText:async()=> '好物讲解精选好物商品展示时尚穿搭'};
   if(selector.startsWith('.rich-text-content '))return {count:async()=>4};
   if(selector==='.batchItemWrap')return {
    getByText:()=>({count:async()=>scene.visible.length}),
    evaluateAll:async()=>scene.visible.map(file=>({file,uploaded:true})),
   };
   return {evaluateAll:async()=>['123']};
  },
  getByRole:role=>role==='radio'?{isChecked:async()=>true}:{
   count:async()=>1,isEnabled:async()=>scene.mode!=='disabled',
   async click(){
    const state=JSON.parse(await fsp.readFile(scene.journal,'utf8'));
    const pending=Object.values(state.records);
    assert.deepEqual(pending.map(row=>row.file).sort(),[...scene.visible].sort());
    assert(pending.every(row=>row.status==='submitted'));
    scene.clicked=[...scene.visible];
    if(scene.mode==='click-error')throw Error('点击后浏览器连接中断');
   },
  },
 };
 const page={
  frames:()=>[frame],goto:async()=>{},isClosed:()=>false,bringToFront:async()=>{},
  waitForFunction:async()=>{scene.receiptWaits++;},
  evaluate:async()=>{
   if(!scene.clicked.length){
    if(scene.mode==='changed-after-arm')scene.visible[1]='其他视频.mp4';
    return;
   }
   return {type:'onBatchPublishSuccess',data:{publishData:Object.fromEntries(scene.clicked.map(file=>[file,{}]))}};
  },
 };
 t.mock.method(chromium,'launchPersistentContext',async()=>Object.assign(new EventEmitter(),{
  setDefaultTimeout(){},pages:()=>[page],cookies:async()=>[],close:async()=>{},
 }));
 delete require.cache[require.resolve('../modules/taobao/scripts/finalize-batch')];
 const {createTaobaoTool}=require('../business/taobao.cjs');
 const syntheticStorage={isEncryptionAvailable:()=>true,decryptString:()=> 'synthetic',encryptString:()=>Buffer.from('fixture')};
 async function start(subtest,mode){
  const data=path.join(temp,mode);
  await fsp.mkdir(path.join(data,'taobao'),{recursive:true});
  await fsp.writeFile(path.join(data,'taobao/model-key.bin'),'synthetic placeholder');
  scene={mode,journal:path.join(data,'taobao/history.json'),visible:[],clicked:[],receiptWaits:0,folder};
  const tool=createTaobaoTool({app:{getPath:()=>data},win:{},safeStorage:syntheticStorage,progress:()=>{},dialog:{
   showOpenDialog:async()=>scene.folder?{canceled:false,filePaths:[scene.folder]}:{canceled:true},
   showMessageBox:async(_,opts)=>{scene.confirmed=opts.message;return {response:1};},
  }});
  subtest.after(()=>tool.cleanup());
  await tool.login();await tool.choose();assert.equal((await tool.prepare()).status,'ready');
  return tool;
 }
 for(const mode of ['disabled','bad-row','changed-after-arm'])await t.test('no click and no retained lock when '+mode,async subtest=>{
  const tool=await start(subtest,mode);
  const result=await tool.publish();
  assert.equal(result.status,'blocked');assert.match(result.message,/本批未提交/);
  assert.deepEqual(scene.clicked,[]);assert.equal(scene.receiptWaits,0);assert.deepEqual(await tool.history(),[]);
  assert.equal((await tool.prepare()).status,'ready');
 });
 await t.test('failed or canceled folder selection preserves the prepared batch',async subtest=>{
  const tool=await start(subtest,'keep-folder');
  scene.folder=empty;await assert.rejects(tool.choose(),/没有未标记为已传/);
  scene.folder=null;assert.equal(await tool.choose(),null);
  assert.equal((await tool.publish()).status,'published');
  assert.match(scene.confirmed,/确认将 2 条/);
  assert.deepEqual(scene.clicked,[...files].sort((a,b)=>a.localeCompare(b,'zh-CN')));
  assert.equal(scene.receiptWaits,1);
  assert((await tool.history()).every(row=>row.status==='published'));
 });
 await t.test('successful folder selection invalidates the previous confirmation',async subtest=>{
  const tool=await start(subtest,'change-folder');
  scene.folder=other;await tool.choose();
  await assert.rejects(tool.publish(),/请先完成上传/);
  assert.deepEqual((await tool.prepare()).choices.map(item=>item.file),['丙.mp4']);
 });
 await t.test('uncertain click still locks the attempted files',async subtest=>{
  const tool=await start(subtest,'click-error');
  await assert.rejects(tool.publish(),/发布结果待核实/);
  assert.equal(scene.clicked.length,2);assert.equal(scene.receiptWaits,0);
  const records=await tool.history();assert.equal(records.length,2);assert(records.every(row=>row.status==='unknown'));
  await assert.rejects(tool.prepare(),/禁止重复提交/);
 });
});
