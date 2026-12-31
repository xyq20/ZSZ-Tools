const assert = require('node:assert/strict');
const {mkdtemp, readFile, writeFile, rm} = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {createErpStockSchedule, parseInterval} = require('../business/erp-stock-schedule.cjs');

const start = Date.UTC(2026, 10, 24, 1, 5);
const minute = 60_000;
const rules = [{number:2, name:'测试规则二', priority:'49', created_at:'2026-01-02 12:00:00'}];

test('one positive integer minute setting defaults to ten minutes', () => {
  assert.equal(parseInterval(),10);
  assert.equal(parseInterval('20'),20);
  for (const value of [0,-1,true,'','1.5','1e2','9999999999999999']) {
    assert.throws(()=>parseInterval(value),/整数/);
  }
});

test('fixed rounds process one rule at a time and resume the next rule after restart', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'erp-stock-scheduled-'));
  t.after(() => rm(root, {force:true, recursive:true}));
  const file = path.join(root, 'schedule.json');
  let clock = start;
  let release;
  const gate = new Promise(resolve => {release = resolve;});
  const jobs = [];
  const selected = [...rules, {number:5, name:'测试规则五', priority:'35', created_at:'2026-01-05 12:00:00'}];
  const results = selected.map(rule => ({number:rule.number,status:'快麦已受理'}));
  const options = {
    file, now: () => clock, notify: () => {},
    execute: async job => {
      jobs.push(job);
      const saved = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(saved.state, 'running');
      await gate;
      return {complete:true, rows:results.filter(row => job.numbers.includes(row.number))};
    },
  };
  const configured = createErpStockSchedule(options);
  assert.equal(configured.status(), null);
  assert.equal(configured.schedule(10, selected, 'catalog', 'session').nextAt, start);
  assert.equal(configured.isDue(),true);
  assert.deepEqual(jobs, []);

  const restarted = createErpStockSchedule(options);
  clock = start + 1000;
  const running = restarted.runDue();
  await restarted.runDue();
  const interrupted = createErpStockSchedule(options);
  assert.equal(interrupted.status().state, 'review');
  await interrupted.runDue();
  clock = start + 12 * minute;
  release();
  await running;
  const job = {action:'upload', numbers:[2], fingerprint:'catalog', session:'session'};
  assert.deepEqual(jobs, [job]);
  assert.equal(restarted.status().state, 'pending');
  assert.equal(restarted.status().nextAt, start + 20 * minute + 1000);
  const resumed = createErpStockSchedule(options);
  await resumed.runDue();
  assert.equal(jobs.length, 1);
  clock = resumed.status().nextAt;
  await resumed.runDue();
  assert.deepEqual(jobs,[job,{...job,numbers:[5]}]);
  assert.deepEqual(resumed.status().results,results);
  assert.equal(resumed.status().nextAt,start + 30 * minute + 1000);
});

test('continuous spacing wraps to the first rule, changes while waiting and never catches up in bursts', async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-continuous-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  let clock=start;
  const numbers=[];
  const selected=[2,5,7].map(number=>({...rules[0],number}));
  const options={file:path.join(root,'schedule.json'),notify:()=>{},now:()=>clock,execute:async job=>{
    assert.equal(job.numbers.length,1);
    const [number]=job.numbers;
    numbers.push(number);
    clock+=7500;
    return {complete:true,rows:[{number,status:'快麦已受理'}]};
  }};
  const schedule=createErpStockSchedule(options);
  assert.equal(schedule.schedule(10,selected,'catalog','session').nextAt,start);
  const first=await schedule.runDue();
  assert.equal(first.nextAt,start+10*minute);
  assert.equal(first.index,1);
  assert.equal(new Date(first.nextAt).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai'}),'09:15:00');
  clock=start+5*minute;
  assert.throws(()=>schedule.updateInterval(0),/整数/);
  assert.equal(schedule.updateInterval(20).nextAt,start+20*minute);
  const resumed=createErpStockSchedule(options);
  clock=start+10*minute;
  await resumed.runDue();
  assert.deepEqual(numbers,[2]);
  for(const offset of [20,40,60]){
    clock=start+offset*minute;
    assert.equal((await resumed.runDue()).nextAt,start+(offset+20)*minute);
  }
  assert.deepEqual(numbers,[2,5,7,2]);
  assert.equal(resumed.status().round.number,2);
  clock=start+500*minute;
  await resumed.runDue();
  await resumed.runDue();
  assert.deepEqual(numbers,[2,5,7,2,5]);
  assert.equal(resumed.status().nextAt,start+520*minute);
  resumed.cancel();
  clock+=30*minute;
  assert.equal(resumed.isDue(),false);
});

test('busy retries keep the same rule across restarts until accepted',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-retry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let clock=start;
  const jobs=[];
  const options={file:path.join(root,'schedule.json'),notify:()=>{},now:()=>clock,execute:async job=>{
    const [number]=job.numbers;
    jobs.push(number);
    clock+=4000;
    if(number===2 && jobs.length<=7)return {complete:false,rows:[{number,status:'等待重试'}],retry:{number,code:'20030013'}};
    return {complete:true,rows:[{number,status:'快麦已受理'}]};
  }};
  let schedule=createErpStockSchedule(options);
  schedule.schedule(20,[...rules,{...rules[0],number:5}],'catalog','session');
  for(const retry of [1,2,3,4,5]){
    const state=await schedule.runDue();
    assert.equal(state.nextAt,clock+5*minute);
    assert.equal(state.retry,retry);
    assert.match(state.message,new RegExp(`第 ${retry} 次`));
    schedule=createErpStockSchedule(options);
    clock=state.nextAt-1;
    assert.equal(schedule.isDue(),false);
    clock++;
  }
  for(const retry of [6,7]){
    const next=await schedule.runDue();
    assert.equal(next.retry,retry);
    assert.equal(next.index,0);
    assert.equal(next.round.number,1);
    assert.equal(next.nextAt,clock+5*minute);
    schedule=createErpStockSchedule(options);
    clock=next.nextAt;
  }
  const accepted=await schedule.runDue();
  assert.equal(accepted.retry,0);
  assert.equal(accepted.index,1);
  clock=accepted.nextAt;
  const finished=await schedule.runDue();
  assert.equal(finished.index,0);
  assert.deepEqual(jobs,[2,2,2,2,2,2,2,2,5]);
});

test('a round saved under the former two-retry limit continues on the same rule',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-former-limit-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'schedule.json');
  const selected=[2,5].map(number=>({...rules[0],number}));
  await writeFile(file,JSON.stringify({version:2,mode:'continuous',minutes:10,byProgress:false,index:1,retry:2,
    state:'pending',nextAt:start,ruleStartedAt:start-5*minute,rules:selected,fingerprint:'catalog',session:'session',
    round:{number:3,startedAt:start-30*minute},resultRound:{number:3,startedAt:start-30*minute,finishedAt:start-5*minute},
    results:[{number:2,status:'重试两次仍未受理，本轮跳过'},{number:5,status:'等待重试'}],
    message:'快麦任务忙，5 分钟后重试当前规则（第 2/2 次）。'}));
  let clock=start,busy=true;
  const schedule=createErpStockSchedule({file,now:()=>clock,notify:()=>{},execute:async()=>busy
    ?{complete:false,rows:[{number:5,status:'等待重试'}],retry:{number:5,code:'20030013'}}
    :{complete:true,rows:[{number:5,status:'快麦已受理'}]}});
  assert.equal(schedule.status().state,'pending');
  assert.match(schedule.status().message,/第 2 次/);
  const waiting=await schedule.runDue();
  assert.match(waiting.message,/第 3 次/);
  busy=false;
  clock=waiting.nextAt;
  const finished=await schedule.runDue();
  assert.match(finished.message,/跳过 1 条/);
  assert.equal(finished.index,0);
});

test('old batch timing never triggers automatic submissions',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-legacy-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=path.join(root,'schedule.json');
  const nextAt=start+60*minute;
  await writeFile(file,JSON.stringify({version:1,state:'pending',count:1,unit:'hours',intervalMs:3600000,
    nextAt,rules,fingerprint:'catalog',session:'session'}));
  const schedule=createErpStockSchedule({file,now:()=>start,notify:()=>{},execute:()=>assert.fail()});
  assert.equal(schedule.status().state,'cancelled');
  assert.equal(schedule.status().minutes,10);
  assert.deepEqual(schedule.status().rules,rules);
  assert.equal(schedule.isDue(),false);
  await schedule.runDue();
});

test('a slow batch skips overlapping rounds and resumes at the next fixed slot', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'erp-stock-overlap-'));
  t.after(() => rm(root, {force:true, recursive:true}));
  let clock = start;
  let uploads = 0;
  let finish;
  const gate = new Promise(resolve => {finish = resolve;});
  const schedule = createErpStockSchedule({file:path.join(root,'schedule.json'), now:() => clock,
    notify:() => {}, execute:() => {uploads++;return gate;}});
  schedule.schedule(1, rules, 'catalog', 'session');
  clock = start;
  const running = schedule.runDue();
  clock = start + 60_000;
  await schedule.runDue();
  clock = start + 99_000;
  finish({complete:true,rows:[{number:2,status:'快麦已受理'}]});
  await running;
  assert.equal(uploads,1);
  assert.equal(schedule.status().nextAt,start + 120_000);
  clock = start + 120_000;
  await schedule.runDue();
  assert.equal(uploads,2);
});

test('an incomplete or uncertain batch stops future uploads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'erp-stock-review-'));
  t.after(() => rm(root, {force:true, recursive:true}));
  let clock = start;
  let uploads = 0;
  const schedule = createErpStockSchedule({file:path.join(root,'schedule.json'), now:() => clock,
    notify:() => {}, execute:() => {
      uploads++;
      return {complete:false, rows:[{number:2,status:'结果待核实'}],error:'快麦反馈超时'};
    }});
  schedule.schedule(1, rules, 'catalog', 'session');
  clock = start + 10_000;
  await schedule.runDue();
  assert.equal(schedule.status().state, 'review');
  assert.match(schedule.status().message, /快麦反馈超时/);
  clock = start + 120_000;
  await schedule.runDue();
  assert.equal(uploads, 1);
});

test('a failed later round keeps the time and ownership of the previous accepted results', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'erp-stock-result-round-'));
  t.after(() => rm(root, {force:true, recursive:true}));
  let clock = start;
  let attempted = 0;
  const options = {file:path.join(root,'schedule.json'), now:() => clock, notify:() => {},
    execute: () => {
      if (++attempted === 2) throw Error('读取规则超时');
      clock += 200;
      return {complete:true, rows:[{number:2,status:'快麦已受理'}]};
    }};
  const schedule = createErpStockSchedule(options);
  schedule.schedule(1,rules,'catalog','session');
  clock = start + 10_000;
  const first = await schedule.runDue();
  assert.deepEqual(first.resultRound,{number:1,startedAt:start+10_000,finishedAt:start+10_200});
  clock = start + 70_000;
  const second = await schedule.runDue();
  assert.equal(second.state,'review');
  assert.deepEqual(second.round,{number:2,startedAt:start+70_000});
  assert.deepEqual(second.resultRound,first.resultRound);
  assert.deepEqual(second.results,first.results);
  const reopened = createErpStockSchedule(options);
  assert.deepEqual(reopened.status(),second);
  clock = start + 200_000;
  assert.equal(await reopened.runDue(),undefined);
  assert.equal(attempted,2);
});

test('stop during an upload preserves the current result and prevents the next round', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'erp-stock-stop-'));
  t.after(() => rm(root, {force:true, recursive:true}));
  let clock = start;
  let finish;
  const gate = new Promise(resolve => {finish = resolve;});
  const schedule = createErpStockSchedule({file:path.join(root,'schedule.json'), now:() => clock,
    notify:() => {}, execute:() => gate});
  schedule.schedule(1, rules, 'catalog', 'session');
  clock += 1000;
  const running = schedule.runDue();
  assert.equal(schedule.cancel().state, 'stopping');
  finish({complete:true, rows:[{number:2,status:'快麦已受理'}]});
  await running;
  assert.equal(schedule.status().state, 'cancelled');
  assert.equal(schedule.status().results[0].status, '快麦已受理');
  clock += 1000;
  assert.equal(schedule.isDue(), false);
});

test('progress queue keeps its chosen order across restarts, waits at 79 and wraps at 80',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-progress-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const selected=[7,2].map(number=>({...rules[0],number}));
  const jobs=[];
  let percent=79;
  const options={file:path.join(root,'schedule.json'),now:()=>start,notify:()=>{},
    execute:async job=>{
      assert.equal(job.track,true);
      const [number]=job.numbers;
      jobs.push(number);
      return {complete:true,rows:[{number,status:'快麦已受理'}],
        task:{id:number,opTime:start,host:'erp4.superboss.cc',percent:10}};
    },
    watch:async ({task},update)=>{update(79);return {id:task.id,percent};}};
  let scheduler=createErpStockSchedule(options);
  scheduler.schedule('progress',selected,'catalog','session');
  assert.equal((await scheduler.runDue()).percent,10);
  assert.equal((await scheduler.runDue()).percent,79);
  assert.deepEqual(jobs,[7]);
  scheduler=createErpStockSchedule(options);
  assert.equal(scheduler.status().percent,79);
  percent=80;
  assert.equal((await scheduler.runDue()).index,1);
  assert(scheduler.isDue());
  await scheduler.runDue();
  assert.deepEqual(jobs,[7,2]);
  await scheduler.runDue();
  await scheduler.runDue();
  assert.equal(scheduler.status().round.number,2);
  assert.deepEqual(jobs,[7,2,7]);
  scheduler.cancel();
  scheduler.schedule('progress',selected,'catalog','session','once');
  for(let i=0;i<5;i++)await scheduler.runDue();
  assert.equal(scheduler.status().state,'completed');
  assert.deepEqual(jobs,[7,2,7,7,2]);
});

test('wrong task or cancellation during a poll never allows the next upload',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-stop-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  let release;
  const scheduler=createErpStockSchedule({file:path.join(root,'schedule.json'),notify:()=>{},
    execute:async()=>({complete:true,rows:[{number:2,status:'快麦已受理'}],
      task:{id:10,opTime:start,host:'erp4.superboss.cc',percent:0}}),
    watch:()=>new Promise(resolve=>{release=resolve;})});
  for(const stop of [false,true]){
    scheduler.schedule('progress',rules,'catalog','session');
    await scheduler.runDue();
    const poll=scheduler.runDue();
    assert(!scheduler.isDue());
    if(stop)scheduler.cancel();
    release({id:stop?10:12,percent:100});
    await poll;
    assert.equal(scheduler.status().state,stop?'cancelled':'review');
    assert(!scheduler.isDue());
  }
});

test('an accepted rule that cannot bind keeps the review stage across restarts without resubmission',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-review-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  let clock=start;
  let calls=0;
  const options={file:path.join(root,'schedule.json'),now:()=>clock,notify:()=>{},
    execute:async()=>{
      calls++;
      clock+=10000;
      return {complete:false,error:'已受理，进度待核实。',rows:[{number:2,status:'快麦已受理'}]};
    }};
  const scheduler=createErpStockSchedule(options);
  scheduler.schedule('progress',rules,'catalog','session');
  const state=await scheduler.runDue();
  assert.equal(state.state,'review');
  assert.equal(state.reviewStep,'bind');
  assert.equal(state.reviewAt,clock);
  assert.equal(state.ruleStartedAt,start);
  const restored=createErpStockSchedule(options);
  clock+=600000;
  await restored.runDue();
  assert.deepEqual(restored.status(),state);
  assert.equal(calls,1);
});

test('read failures back off across restarts, only check the same task and never advance from 50%',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-read-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 let clock=start;
 const uploaded=[];
 let response={readFailure:'任务列表接口 · HTTP 200 · 业务码 13'};
 const options={file:path.join(root,'schedule.json'),now:()=>clock,notify:()=>{},
  execute:async({numbers:[number]})=>{
   uploaded.push(number);
   return {complete:true,rows:[{number,status:'快麦已受理'}],task:{id:66,opTime:start,host:'erp1.superboss.cc',percent:10}};
  },
  watch:async(job,report)=>{
   assert.equal(job.action,'watch');
   assert.equal(job.task.id,66);
   if(job.task.percent===10)report(50);
   return {id:66,...response};
  }};
 let s=createErpStockSchedule(options);
 s.schedule('progress',[...rules,{...rules[0],number:7}],'catalog','account');
 await s.runDue();
 for(const [i,delay] of [1,3,5].entries()){
  const r=await s.runDue();
  assert.equal(r.readRetry,i+1);
  assert.equal(r.percent,50);
  assert.equal(r.nextAt,clock+delay*minute);
  s=createErpStockSchedule(options);
  clock=r.nextAt-1;
  assert.equal(s.isDue(),false);
  clock++;
 }
 const paused=await s.runDue();
 assert.equal(paused.canResume,true);
 assert.equal(paused.state,'review');
 assert.deepEqual(uploaded,[2]);
 assert.throws(()=>s.resume('catalog','other'),/变化/);
 assert.throws(()=>s.resume('changed','account'),/变化/);
 s.resume('catalog','account');
 response={percent:79};
 assert.equal((await s.runDue()).index,0);
 response={readFailure:'超时'};
 assert.equal((await s.runDue()).readRetry,1);
 clock+=minute;
 response={percent:81};
 assert.equal((await s.runDue()).index,1);
 assert.deepEqual(uploaded,[2]);
 await s.runDue();
 assert.deepEqual(uploaded,[2,7]);
 response={readFailure:'断线'};
 assert.equal((await s.runDue()).readRetry,1);
 s.cancel();
 clock+=minute;
 assert.equal(createErpStockSchedule(options).status().state,'cancelled');
 assert.equal(s.isDue(),false);
});

test('0.4.99 interrupted read can be resumed explicitly but a terminal failure cannot',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-legacy-read-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const file=path.join(root,'schedule.json');
 const selected=Array.from({length:18},(_,i)=>({...rules[0],number:i===3?26:i+1}));
 const record={version:2,state:'review',mode:'continuous',byProgress:true,index:3,minutes:10,retry:0,
  session:'account',fingerprint:'catalog',rules:selected,nextAt:start,ruleStartedAt:start,round:{number:5,startedAt:start},
  resultRound:{number:5,startedAt:start,finishedAt:start},reviewStep:'watch',
  task:{id:89,opTime:start,host:'erp1.superboss.cc',percent:50},
  results:selected.map(({number},i)=>({number,status:i<=3?'快麦已受理':'未处理'})),
  message:'已受理，进度待核实。快麦任务中心连续 3 次查询失败（任务中心业务请求被拒绝），请核对任务。'};
 await writeFile(file,JSON.stringify(record));
 const options={file,now:()=>start,notify:()=>{},watch:async()=>({id:89,percent:100})};
 const s=createErpStockSchedule(options);
 assert.equal(s.isDue(),false);
 assert.equal(s.status().canResume,true);
 s.resume('catalog','account');
 const next=await s.runDue();
 assert.equal(next.index,4);
 assert.equal(next.round.number,5);
 assert.equal(next.results[3].percent,100);
 await writeFile(file,JSON.stringify({...record,message:'库存任务已终止、失败或状态异常'}));
 assert.throws(()=>createErpStockSchedule(options).resume('catalog','account'),/没有可以继续/);
});

test('unsubmitted link timeout skips only this rule and respects both strategies across restart',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-link-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const queue=[18,5,24,6,1].map(number=>({...rules[0],number}));
  for(const strategy of [10,'progress']){
    let clock=start;
    const jobs=[];
    const options={file:path.join(root,String(strategy)+'.json'),notify:()=>{},now:()=>clock,
      execute:async({numbers:[number]})=>{
        jobs.push(number);
        if(number===6)return {complete:false,linkTimeout:true,
          rows:[{number,status:'未提交',linkIssues:['加载遮罩','按钮禁用']}]};
        return {complete:true,rows:[{number,status:'快麦已受理'}],
          task:{id:number,opTime:clock,host:'erp1.superboss.cc',percent:85}};
      }};
    let s=createErpStockSchedule(options);
    s.schedule(strategy,queue,'catalog','account');
    for(let i=0;i<4;i++){
      clock=s.status().nextAt;
      await s.runDue();
    }
    const state=s.status();
    assert.equal(state.index,4);
    assert.equal(state.retry,0);
    assert.equal(state.nextAt,clock+(strategy===10?10*minute:0));
    assert.equal(state.results[3].status,'确认框超时，未提交，本轮跳过');
    assert.equal(state.results.filter(row=>row.status==='快麦已受理').length,3);
    s=createErpStockSchedule(options);
    clock=state.nextAt;
    assert.equal((await s.runDue()).index,0);
    assert.deepEqual(jobs,[18,5,24,6,1]);
  }
});

test('missing evidence or uncertain submission never qualifies for link timeout skip',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'stock-stop-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const row of [{status:'结果待核实',linkIssues:['加载遮罩','按钮禁用']},{status:'未提交'}]){
    const s=createErpStockSchedule({file:path.join(root,'plan.json'),notify:()=>{},
      execute:async()=>({complete:false,linkTimeout:true,rows:[{number:2,...row}]})});
    s.schedule(10,rules,'catalog','account');
    assert.equal((await s.runDue()).state,'review');
    assert.equal(s.isDue(),false);
  }
});

test('901 at 47% rechecks only the original accepted task once, even after restart',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-901-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const file=path.join(root,'schedule.json');
 const rejected={id:77,sessionRejected:true,loginRequired:'账号接口 · 业务码 901'};
 let clock=start, reply=rejected;
 const uploads=[], reads=[];
 const options={file,notify:()=>{},now:()=>clock,execute:async job=>{
  uploads.push(job.numbers);
  return {complete:true,rows:[{number:2,status:'快麦已受理'}],
   task:{id:77,opTime:start,host:'erp1.superboss.cc',percent:47}};
 },watch:async job=>{reads.push(job);return reply;}};
 let s=createErpStockSchedule(options);
 s.schedule('progress',rules,'catalog','account');
 await s.runDue();
 const recheck=await s.runDue();
 assert.equal(recheck.loginRecheck,true);
 assert.equal(recheck.percent,47);
 assert.equal(recheck.nextAt,start+minute);
 s=createErpStockSchedule(options);
 clock+=minute-1;
 assert.equal(s.isDue(),false);
 clock++;
 reply={id:77,percent:47,host:'erp4.superboss.cc'};
 const restored=await s.runDue();
 assert.equal(restored.loginRecheck,undefined);
 assert.equal(reads[1].restoreLogin,true);
 assert.equal(reads[1].fingerprint,'catalog');
 assert.equal(reads[1].task.id,77);
 reply=rejected;
 s=createErpStockSchedule(options);
 const paused=await s.runDue();
 assert.equal(paused.state,'review');
 assert.equal(paused.canResume,true);
 assert.equal(reads[2].task.host,'erp4.superboss.cc');
 assert.equal(reads[2].restoreLogin,undefined);
 s.resume('catalog','account');
 reply={id:77,percent:100};
 const advanced=await s.runDue();
 assert.equal(advanced.index,0);
 assert.equal(advanced.percent,undefined);
 assert.deepEqual(uploads,[[2]]);
 await s.runDue();
 assert.equal(s.status().round.number,2);
 reply=rejected;
 assert.equal((await s.runDue()).loginRecheck,true);
 s.cancel();
 clock+=minute;
 assert.equal(createErpStockSchedule(options).status().state,'cancelled');
 assert.deepEqual(uploads,[[2],[2]]);
});

test('Chrome and login recoveries persist, do not skip, and require verified explicit resume on exhaustion',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-recover-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 let clock=start, code;
 const calls=[];
 const options={file:path.join(root,'plan.json'),now:()=>clock,notify:()=>{},execute:async({numbers:[number]})=>{
   calls.push(number);
   if(code)return {complete:false,rows:[{number,status:'未提交'}],preflight:code,error:'暂时不可用'};
   return {complete:true,rows:[{number,status:'快麦已受理'}]};
 }};
 let s=createErpStockSchedule(options);
 s.schedule(10,[...rules,{...rules[0],number:17}],'catalog','account');
 clock=(await s.runDue()).nextAt;
 for(const [failure,seconds] of [['CHROME_TIMEOUT',15],['CHROME_LOCK',30],['CHROME_START',60],['ACCOUNT_LOGIN',60]]){
   code=failure;
   const next=await s.runDue();
   assert.equal(next.nextAt,clock+seconds*1000);
   assert.equal(next.index,1);
   assert.equal(next.results[0].status,'快麦已受理');
   s=createErpStockSchedule(options);
   assert.equal(s.isDue(),false);
   clock=next.nextAt;
 }
 const stopped=await s.runDue();
 assert.equal(stopped.state,'review');
 assert.equal(stopped.canResume,true);
 assert.equal(stopped.reviewStep,'preflight');
 s=createErpStockSchedule(options);
 assert.throws(()=>s.resume('catalog','changed'),/变化/);
 assert.throws(()=>s.resume('changed','account'),/变化/);
 s.resume('catalog','account');
 code=null;
 const result=await s.runDue();
 assert.equal(result.index,0);
 assert.equal(result.round.number,1);
 assert.deepEqual(calls,[2,17,17,17,17,17,17]);
});

test('no retry on conflicting evidence, no extra round after startup failure, stop cancels waiting',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-startup-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 let clock=start, status='未提交';
 const options={file:path.join(root,'plan.json'),now:()=>clock,notify:()=>{},execute:async()=>({
  complete:false,rows:[{number:2,status}],preflight:'CHROME_TIMEOUT',error:'超时'})};
 const s=createErpStockSchedule(options);
 s.schedule(10,rules,'catalog','account');
 clock=(await s.runDue()).nextAt;
 status='快麦已受理';
 const stopped=await s.runDue();
 assert.equal(stopped.state,'review');
 assert.equal(stopped.round.number,1);
 assert.ok(!stopped.canResume);
 status='未提交';
 s.schedule(10,rules,'catalog','account');
 clock=(await s.runDue()).nextAt;
 s.cancel();
 assert.equal(createErpStockSchedule(options).isDue(),false);
});

test('adaptive fills five, observes other operators, survives restart and never bypasses the next rule',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-slots-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const chosen=[18,1,7,3,5,17].map(number=>({...rules[0],name:'规则'+number,number}));
 let clock=start, serial=0, external=0;
 const live=new Set(),accepted=[];
 const options={file:path.join(root,'s.json'),now:()=>clock,notify:()=>{},execute:async job=>{
  assert.equal(job.track,true);
  const number=job.numbers[0];
  const active=job.capacity.jobs.filter(task=>live.has(task.id));
  const capacity={live:active.map(j=>j.id),used:active.length+external,duplicate:active.some(j=>j.number===number)};
  if(capacity.duplicate||capacity.used>=job.capacity.limit)return {capacity,waiting:true,complete:false,rows:[{number,status:'等待空位'}]};
  live.add(++serial);
  accepted.push(number);
  assert.ok(live.size+external<=5);
  return {capacity,complete:true,rows:[{number,status:'快麦已受理'}],
   task:{id:serial,host:'erp5.superboss.cc',opTime:clock,percent:0}};
 }};
 let s=createErpStockSchedule(options);
 s.schedule('adaptive',chosen,'catalog','account');
 for(let i=1;i<=5;i++){
  const state=await s.runDue();
  assert.equal(state.capacity.used,i);
  assert.equal(state.round.number,1);
  clock=state.nextAt;
  s=createErpStockSchedule(options);
 }
 assert.deepEqual(accepted,[18,1,7,3,5]);
 const full=await s.runDue();
 assert.equal(full.index,5);
 assert.equal(full.nextAt,clock+15000);
 live.delete(3);
 external=1;
 clock=full.nextAt;
 assert.equal((await s.runDue()).capacity.waiting,true);
 external=0;
 clock=s.status().nextAt;
 const wrap=await s.runDue();
 assert.deepEqual(accepted,[18,1,7,3,5,17]);
 assert.equal(wrap.index,0);
 live.delete(2);
 clock=wrap.nextAt;
 for(let i=0;i<2;i++){
  s=createErpStockSchedule(options);
  const wait=await s.runDue();
  assert.equal(wait.round.number,2);
  assert.match(wait.message,/同名/);
  clock=wait.nextAt;
 }
 live.delete(1);
 assert.equal((await s.runDue()).index,1);
 assert.deepEqual(accepted,[18,1,7,3,5,17,18]);
 assert.throws(()=>s.updateInterval(10),/调整/);
 s.cancel();
 assert.equal(createErpStockSchedule(options).isDue(),false);
});

test('adaptive backs off on 20030013, probes later and respects the approved single batch',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-limits-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 let clock=start, busy=true;
 const offers=[];
 const options={file:path.join(root,'s.json'),now:()=>clock,notify:()=>{},execute:async job=>{
  offers.push([job.numbers[0],job.capacity.limit]);
  const capacity={used:1,live:[],duplicate:false};
  if(busy)return {capacity,complete:false,rows:[{number:2,status:'等待重试'}],retry:{number:2,code:'20030013'}};
  if(job.capacity.limit===1)return {capacity,complete:false,waiting:true,rows:[{number:2,status:'等待空位'}]};
  return {capacity,complete:true,rows:[{number:2,status:'快麦已受理'}],
   task:{id:91,opTime:clock,host:'erp4.superboss.cc',percent:1}};
 }};
 let s=createErpStockSchedule(options);
 s.schedule('adaptive',rules,'catalog','account','once');
 const first=await s.runDue();
 assert.equal(first.capacity.limit,1);
 assert.equal(first.nextAt,start+5*minute);
 busy=false;
 clock=first.nextAt;
 s=createErpStockSchedule(options);
 assert.equal((await s.runDue()).capacity.waiting,true);
 clock=start+30*minute;
 const final=await s.runDue();
 assert.equal(final.state,'completed');
 assert.equal(final.round.number,1);
 assert.equal(s.isDue(),false);
 assert.deepEqual(offers,[[2,5],[2,1],[2,2]]);
});

test('adaptive follows 5 -> 1 -> 5 while maintaining order through simulated multi-hour restarts',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'stock-changing-limits-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 let clock=start, serial=0, rejected=0, returnedToFive=false, peak=0;
 const selected=Array.from({length:11},(_,i)=>({...rules[0],number:i+1,name:'规则 '+(i+1)}));
 const live=new Map();
 const options={file:path.join(root,'s.json'),now:()=>clock,notify:()=>{},execute:async job=>{
  const age=clock-start;
  const limit=age<8*minute||age>=38*minute?5:1;
  for(const [id,row] of live)if(row.end<=clock)live.delete(id);
  const number=job.numbers[0];
  assert.equal(number,serial%11+1);
  const capacity={live:[...live.keys()],used:live.size,duplicate:[...live.values()].some(row=>row.number===number)};
  if(live.size>=job.capacity.limit||capacity.duplicate)
   return {capacity,waiting:true,complete:false,rows:[{number,status:'等待空位'}]};
  if(live.size>=limit){
   rejected++;
   return {capacity,complete:false,rows:[{number,status:'等待重试'}],retry:{code:'20030013',number}};
  }
  live.set(++serial,{number,end:clock+(1+serial%5)*minute});
  peak=Math.max(live.size,peak);
  if(age>=38*minute && live.size===5)returnedToFive=true;
  return {capacity,complete:true,rows:[{number,status:'快麦已受理'}],
    task:{id:serial,opTime:clock,host:'erp1.superboss.cc',percent:0}};
 }};
 let s=createErpStockSchedule(options);
 s.schedule('adaptive',selected,'catalog','account');
 for(let i=0;i<2000&&clock-start<210*minute;i++){
  if(i%31===0)s=createErpStockSchedule(options);
  const next=await s.runDue();
  assert.equal(next.state,'pending');
  clock=Math.max(clock+5000,next.nextAt);
 }
 assert.equal(peak,5);
 assert.ok(rejected>0 && rejected<10);
 assert.ok(returnedToFive);
 assert.ok(serial>100);
});
