const assert = require('node:assert/strict');
const test = require('node:test');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const {createErpStockRulesTool} = require('../business/erp-stock-rules.cjs');

test('existing Chrome profiles can still fall back to scoped toolbox ERP cookies', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'erp-stock-cookies-'));
  t.after(() => fs.rm(root, {force:true,recursive:true}));
  const support = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(root, 'AppData', 'Local')) : path.join(root, 'Library', 'Application Support');
  if (!support.startsWith(root + path.sep)) return t.skip('fixture requires temporary profile root');
  const profile = path.join(support, 'ERP Excel Sync', 'ChromeProfile');
  await fs.mkdir(profile, {recursive:true});
  const cookies = ['erpa.superboss.cc','erpb.superboss.cc','.superboss.cc','.erpb.superboss.cc','vipscm.superboss.cc','.outside.example']
    .map(domain => ({name:'fixture',value:'fixture',domain,secure:true,httpOnly:true,sameSite:'lax'}));
  const tool = createErpStockRulesTool({app:{getPath:()=>root}, getCookies:async()=>cookies, progress:()=>{},
    runner:async(_paths,job)=>{
      assert.equal(job.profile,profile);
      assert.deepEqual(job.cookies.map(cookie=>cookie.domain),cookies.slice(0,4).map(cookie=>cookie.domain));
      assert.equal(job.cookies[1].sameSite,'Lax');
      return {rules:[]};
    }});
  assert.deepEqual(await tool.list(),[]);
});

test('inventory upload only accepts an explicit, validated selection from the active list', async () => {
  const root = path.join(os.tmpdir(), 'erp-stock-rules-fixture');
  const jobs = [];
  const rules = [
    {number: 1, name: '同名规则', priority: '34', manual_status: '启用'},
    {number: 2, name: '同名规则', priority: '49', created_at: '2026-01-02 10:00:00', manual_status: '启用'},
    {number: 3, name: '禁用规则', priority: '50', manual_status: '禁用'},
  ];
  let response = 0;
  const tool = createErpStockRulesTool({
    app: {getPath: () => root},
    dialog: {showMessageBox: async (_win, options) => {
      assert.match(options.detail, /同名规则（优先级 49 · 2026-01-02 10:00:00）/);
      return {response};
    }},
    getCookies: async () => [],
    progress: () => {},
    runner: async (_paths, job) => {
      jobs.push(job);
      if (job.action === 'list') return {rules, fingerprint: 'fingerprint', session: 'session'};
      return {complete: true, rows: job.numbers.map(number => ({number,status:'快麦已受理'}))};
    },
  });
  await assert.rejects(tool.upload([2]), /先读取/);
  assert.deepEqual(await tool.list(), rules);
  await assert.rejects(tool.upload([3]), /未启用/);
  await assert.rejects(tool.upload([2, 2]), /有效/);
  assert.equal(await tool.upload([2]), null);
  assert.deepEqual(jobs.map(job => job.action), ['list']);
  await tool.preview([2]);
  response = 1;
  assert.deepEqual(await tool.upload([2]), {complete: true, rows: [{number: 2,status:'快麦已受理'}]});
  assert.deepEqual(jobs.map(job => [job.action, job.numbers, job.fingerprint, job.session]), [
    ['list', undefined, undefined, undefined], ['preview', [2], 'fingerprint', 'session'], ['upload', [2], 'fingerprint', 'session'],
  ]);
  await assert.rejects(tool.upload([2]), /先读取/);
});

test('approval queues the first rule immediately without submitting inside the dialog', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'erp-stock-approval-'));
  t.after(() => fs.rm(root, {force:true,recursive:true}));
  const rule={number:1,name:'选中规则',priority:'49',manual_status:'启用',created_at:'2026-05-14 14:48:05'};
  const actions=[];
  let response=0;
  const tool=createErpStockRulesTool({
    app:{getPath:()=>root}, getCookies:async()=>[], progress:()=>{},
    dialog:{showMessageBox:async(_win,opts)=>{
      assert.match(opts.message,/每隔 30 分钟上传一条，循环执行所选的 1 条规则/);
      assert.match(opts.detail,/选中规则.*优先级 49/);
      return {response};
    }},
    runner:async(_paths,job)=>{
      actions.push(job.action);
      return {rules:[rule],fingerprint:'catalog',session:'session'};
    },
  });
  await assert.rejects(tool.saveSchedule([1], 30), /先读取/);
  await tool.list();
  assert.equal(await tool.saveSchedule([1], 30),null);
  assert.equal(tool.scheduleStatus(),null);
  response=1;
  const saved=await tool.saveSchedule([1], 30);
  assert.equal(saved.state,'pending');
  assert.deepEqual(saved.rules,[rule]);
  assert.equal(saved.session,undefined);
  assert.equal(tool.updateScheduleInterval(5).minutes,5);
  assert.deepEqual(actions,['list']);
  assert.equal(tool.cancelSchedule().state,'cancelled');
});

test('last checked rules survive restart and follow unique enabled identities after reordering', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'erp-stock-selection-'));
  t.after(() => fs.rm(root, {force:true,recursive:true}));
  const first={name:'同名',priority:'34',manual_status:'启用',created_at:'2026-01-02 10:00:00'};
  const retained={...first,priority:'49',created_at:'2026-01-03 10:00:00'};
  const disabled={...first,name:'停用测试'};
  const removed={...first,name:'删除测试'};
  const ambiguous={...first,name:'重复测试'};
  let rules=[first,retained,disabled,removed,ambiguous];
  const makeTool=()=>createErpStockRulesTool({
    app:{getPath:()=>root},getCookies:async()=>[],progress:()=>{},
    runner:async(_paths,job)=>{
      assert.equal(job.action,'list');
      return {rules:rules.map((rule,index)=>({...rule,number:index+1}))};
    },
  });
  const initial=makeTool();
  assert.throws(()=>initial.saveSelection([2]),/先读取/);
  await initial.list();
  initial.saveSelection([2,3,4,5]);
  rules=[retained,first,{...disabled,manual_status:'停用'},ambiguous,ambiguous];
  const restarted=makeTool();
  const refreshed=await restarted.list();
  assert.deepEqual(refreshed.filter(rule=>rule.selected).map(rule=>rule.number),[1]);
  restarted.saveSelection([]);
  assert.equal((await makeTool().list()).some(rule=>rule.selected),false);
});

function limited(numbers, index) {
  const status = position => position < index ? '快麦已受理' : position === index ? '等待重试' : '未处理';
  return {complete:false, retry:{code:'20030013',number:numbers[index]},
    rows:numbers.map((number,position)=>({number,status:status(position)}))};
}

async function queueFixture(t, upload) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'erp-stock-capacity-'));
  t.after(() => fs.rm(root, {force:true,recursive:true}));
  const rules = Array.from({length:7}, (_,index)=>({number:index+1,name:'规则 '+(index+1),
    priority:String(index+1),manual_status:'启用',created_at:'2026-01-01 00:00:00'}));
  let clock=1000000;
  const tool = createErpStockRulesTool({app:{getPath:()=>root},getCookies:async()=>[],progress:()=>{},
    dialog:{showMessageBox:async()=>({response:1})},now:()=>clock,
    runner:async(_paths,job)=>{
      if(job.action==='list')return {rules,fingerprint:'catalog',session:'session'};
      assert.equal(job.fingerprint,'catalog');
      assert.equal(job.session,'session');
      assert.equal(job.numbers.length,1);
      return upload(job.numbers);
    },
  });
  await tool.list();
  return {tool, next:async()=>{
    clock=tool.scheduleStatus().nextAt;
    return tool.runScheduled();
  }};
}

test('one-off upload uses five-minute busy retries independent of the normal gap',async t=>{
  const attempts=[];
  const {tool,next}=await queueFixture(t,numbers=>{
    attempts.push(numbers[0]);
    if(attempts.length===2||attempts.length===3)return limited(numbers,0);
    return {complete:true,rows:[{number:numbers[0],status:'快麦已受理'}]};
  });
  const {schedule}=await tool.upload([2,4,6],'20');
  assert.equal(schedule.nextAt,1000000+1200000);
  assert.equal(schedule.mode,'once');
  assert.deepEqual(attempts,[2]);
  const limitedOnce=await next();
  assert.equal(limitedOnce.nextAt,schedule.nextAt+300000);
  assert.equal(limitedOnce.retry,1);
  assert.equal(limitedOnce.results[0].status,'快麦已受理');
  assert.equal(tool.updateScheduleInterval(10).nextAt,limitedOnce.nextAt);
  const limitedTwice=await next();
  assert.equal(limitedTwice.retry,2);
  assert.equal(limitedTwice.nextAt,schedule.nextAt+600000);
  const accepted=await next();
  assert.equal(accepted.nextAt,limitedTwice.nextAt+600000);
  assert.equal(accepted.retry,0);
  const finished=await next();
  assert.equal(finished.state,'completed');
  assert.equal(tool.scheduleDue(),false);
  assert.deepEqual(attempts,[2,4,4,4,6]);
  assert.deepEqual(finished.results.map(row=>row.status),Array(3).fill('快麦已受理'));
});

test('session changes stop the queue and retain all earlier accepted rows',async t=>{
  const {tool,next}=await queueFixture(t,([number])=>{
    if(number===5)throw Error('快麦会话已变化，请重新读取规则。');
    return {complete:true,rows:[{number,status:'快麦已受理'}]};
  });
  await tool.upload([1,2,3,4,5,6]);
  for(let i=0;i<4;i++)await next();
  const state=tool.scheduleStatus();
  assert.equal(state.state,'review');
  assert.equal(state.results.filter(row=>row.status==='快麦已受理').length,4);
  assert.match(state.message,/会话已变化/);
  assert.equal(await next(),undefined);
});

test('stopping a capacity retry preserves the current position',async t=>{
  const {tool,next}=await queueFixture(t,numbers=>limited(numbers,0));
  await tool.upload([1,2,3]);
  assert.equal(tool.cancelRetry(),true);
  assert.equal(tool.scheduleStatus().state,'cancelled');
  assert.equal(tool.scheduleStatus().results[0].status,'未提交');
  assert.equal(await next(),undefined);
  assert.equal(tool.cancelRetry(),false);
});

test('login pause requires verified catalog and confirmation, resume watches original job without upload',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'stock-login-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 let session='a',response=1;
 const jobs=[];
 const make=()=>createErpStockRulesTool({app:{getPath:()=>root},progress:()=>{},getCookies:async()=>[],
  notifySchedule:()=>{},dialog:{showMessageBox:async()=>({response})},
  runner:async(_,job)=>{
   jobs.push(job.action);
   if(job.action==='list')return {session,fingerprint:'f',rules:[{name:'example',number:1,manual_status:'启用',created_at:'2026-01-01'}]};
   if(job.action==='upload')return {complete:true,rows:[{number:1,status:'快麦已受理'}],
    task:{id:15,host:'erp1.superboss.cc',opTime:1000,percent:50}};
   return jobs.filter(a=>a==='watch').length===1?{id:15,loginRequired:'业务码 901'}:{id:15,percent:85};
  }});
 let tool=make();
 await tool.list();
 await tool.upload([1],'progress');
 const paused=await tool.runScheduled();
 assert.equal(paused.state,'review');
 assert.equal(paused.canResume,true);
 tool=make();
 await assert.rejects(tool.resumeSchedule(),/读取规则/);
 session='b';
 await tool.list();
 await assert.rejects(tool.resumeSchedule(),/账号或规则清单/);
 session='a';
 await tool.list();
 response=0;
 assert.equal(await tool.resumeSchedule(),null);
 assert.equal(tool.scheduleDue(),false);
 response=1;
 await tool.resumeSchedule();
 assert.equal((await tool.runScheduled()).state,'completed');
 assert.deepEqual(jobs,['list','upload','watch','list','list','watch']);
});

test('single skipped rule is not reported as accepted',async t=>{
 const {tool}=await queueFixture(t,([number])=>({complete:false,linkTimeout:true,
  rows:[{number,status:'未提交',linkIssues:['其他元素遮挡','按钮禁用']}]}));
 const result=await tool.upload([2],'progress');
 assert.equal(result.schedule.state,'completed');
 assert.match(result.schedule.message,/跳过 1 条/);
 assert.notEqual(result.complete,true);
 assert.equal(tool.scheduleDue(),false);
});

test('persistent 901 checks scoped login once then requires the person, never resubmits',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'stock-recheck-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const jobs=[];
 let clock=0;
 const tool=createErpStockRulesTool({app:{getPath:()=>root},progress:()=>{},now:()=>clock,
  getCookies:async()=>['erp1.superboss.cc','outside.example'].map(domain=>({domain,name:'session',value:'test-only'})),
  dialog:{showMessageBox:async()=>({response:1})},runner:async(_,job)=>{
   jobs.push(job);
   if(job.action==='list')return {session:'account',fingerprint:'f',rules:[{name:'example',number:1,manual_status:'启用',created_at:'2026-01-01'}]};
   if(job.action==='upload')return {complete:true,rows:[{number:1,status:'快麦已受理'}],
    task:{id:15,host:'erp1.superboss.cc',opTime:1000,percent:47}};
   return {id:15,sessionRejected:true,loginRequired:'业务码 901'};
  }});
 await tool.list();
 await tool.upload([1],'progress');
 assert.equal((await tool.runScheduled()).loginRecheck,true);
 clock=60000;
 const paused=await tool.runScheduled();
 assert.equal(paused.state,'review');
 assert.equal(paused.canResume,true);
 assert.deepEqual(jobs.map(job=>job.action),['list','upload','watch','watch']);
 assert.deepEqual(jobs[2].cookies,[]);
 assert.deepEqual(jobs[3].cookies.map(c=>c.domain),['erp1.superboss.cc']);
 assert.doesNotMatch(await fs.readFile(path.join(root,'erp-stock-rules','schedule.json'),'utf8'),/test-only/);
});

test('read immediately after cancel waits for the previous profile owner to exit',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'stock-stop-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const ready=Promise.withResolvers(), exit=Promise.withResolvers();
 let active=false;
 const tool=createErpStockRulesTool({app:{getPath:()=>root},progress:()=>{},getCookies:async()=>[],
  dialog:{showMessageBox:async()=>({response:1})},runner:async(_,job)=>{
   if(job.action==='list'){
    assert.equal(active,false);
    return {session:'a',fingerprint:'f',rules:[{name:'example',number:1,manual_status:'启用',created_at:'2026-01-01'}]};
   }
   if(job.action==='upload')return {complete:true,rows:[{number:1,status:'快麦已受理'}],
    task:{id:15,host:'erp1.superboss.cc',opTime:1000,percent:47}};
   active=true;
   ready.resolve(job.cancelFile);
   await exit.promise;
   active=false;
   return {cancelled:true};
  }});
 await tool.list();
 await tool.upload([1],'progress');
 const watch=tool.runScheduled();
 const file=await ready.promise;
 await assert.rejects(tool.list(),/停止当前任务/);
 tool.cancelSchedule();
 await fs.access(file);
 const listing=tool.list();
 exit.resolve();
 assert.equal((await watch).state,'cancelled');
 assert.equal((await listing).length,1);
});
