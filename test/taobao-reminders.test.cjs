const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {runtimePaths} = require('../business/monthly.cjs');
const {beijingClock, parseSettings, createTaobaoReminders, DEFAULTS_FILE} = require('../business/taobao-reminders.cjs');

const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000';
const settings = {at: '09:05', enabled: true, webhook, recipient: 'ou_fixture'};

test('Mac update, cold start, settings and reopen do not use the Keychain', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'toolkit-mac-reminders-'));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const folder = path.join(root, 'taobao-reminders');
  await fs.mkdir(folder);
  for (const file of ['defaults.bin','settings.bin']) await fs.writeFile(path.join(folder, file), 'existing');
  let reads = 0;
  const start = () => createTaobaoReminders({
    platform:'darwin', app:{isPackaged:true,getPath:()=>root},resourcesPath:root,
    safeStorage:new Proxy({},{get(){reads++;throw Error('Keychain access');}}),
    blocked:()=>true,progress:()=>{},
  });
  const token = '--toolkit-update-token='+'a'.repeat(32);
  process.argv.push(token);
  try {
    const tool = start();
    try {
      assert.equal(tool.status().sessionOnly, true);
      assert.equal((await tool.save({...settings,enabled:false})).hasWebhook, true);
    } finally {tool.stop();}
  } finally {process.argv.pop();}
  const second = start();
  try {
    assert.equal(second.status().hasWebhook, false);
    assert.equal(second.status().enabled, false);
  } finally {second.stop();}
  assert.equal(reads,0);
  for (const file of ['defaults.bin','settings.bin']) assert.equal(await fs.readFile(path.join(folder,file),'utf8'),'existing');
});

test('the reminder entry point finds qianniu under isolated Python', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'taobao-reminders-import-'));
  t.after(() => fs.rm(stateDir, {recursive: true, force: true}));
  const {python} = runtimePaths({isPackaged: false});
  const script = path.join(__dirname, '../business/taobao-reminders-python/remind.py');
  const result = spawnSync(python, ['-I', '-B', '-X', 'utf8', script, '--dry-run'], {
    cwd: stateDir, env: {...process.env, TAOBAO_REMINDER_STATE_DIR: stateDir},
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), '千牛尚未保存登录状态，请运行 python3 qianniu.py 登录');
});

test('reminder settings accept Beijing time and a Feishu webhook for a single recipient', () => {
  assert.deepEqual(beijingClock(new Date('2026-11-18T16:05Z')), {day: '2026-11-19', clock: '00:05'});
  assert.deepEqual(parseSettings({...settings, webhook: ''}, settings), settings);
  assert.throws(() => parseSettings({...settings, at: '24:00'}), /配置/);
  assert.throws(() => parseSettings({...settings, webhook: webhook + '?x=1'}), /Webhook/);
  assert.throws(() => parseSettings({...settings, recipient: 'all'}), /用户 ID/);
  assert.throws(() => parseSettings({...settings, recipient: 'ALL'}), /用户 ID/);
});

test('toolbox schedule is opt-in, shares no secret with renderer, and preview cannot send', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'taobao-reminders-'));
  const args = [];
  const app = {isPackaged: false, getPath: () => root};
  const safeStorage = {isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(Buffer.from(value).toString('base64')),
    decryptString: value => Buffer.from(value.toString(), 'base64').toString()};
  const tool = createTaobaoReminders({
    platform:'win32', app, safeStorage, progress: () => {}, blocked: () => false, exclusive: fn => fn(),
    browserFinder: () => 'chrome', now: () => new Date('2026-11-18T02:00Z'),
    runner: async (...call) => { args.push(call); return '巡检完成'; },
  });
  t.after(async () => { tool.stop(); await fs.rm(root, {recursive: true, force: true}); });
  assert.equal(tool.status().enabled, false);
  await assert.rejects(tool.runNow(), /扫码登录/);
  await assert.rejects(tool.save(settings), /扫码登录/);
  const directory = path.join(root, 'taobao-reminders');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'qianniu-auth.json'), '{}');
  await assert.rejects(tool.runNow(), /Webhook/);
  await assert.rejects(tool.save({...settings, recipient: ''}), /用户 ID/);
  await tool.save({...settings, enabled: false, recipient: ''});
  await assert.rejects(tool.runNow(), /用户 ID/);
  const status = await tool.save(settings);
  assert.equal(status.hasWebhook, true);
  assert.equal(JSON.stringify(status).includes(webhook), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(args.length, 1);
  assert.deepEqual(args[0][2], ['--settings-stdin']);
  assert.deepEqual(args[0][4], {webhook, recipient: settings.recipient});
  await tool.save({...settings, webhook: ''});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(args.length, 1);
  await tool.preview();
  assert.deepEqual(args[1][2], ['--dry-run', '--settings-stdin']);
  assert.deepEqual(args[1][4], {recipient: settings.recipient});
  await tool.save({...settings, enabled: false});
  assert.equal((await tool.runNow()).message, '巡检完成');
  assert.deepEqual(args[2][2], ['--run-now', '--settings-stdin']);
  assert.deepEqual(args[2][4], {webhook, recipient: settings.recipient});
});

test('internal defaults work without saved settings and allow local overrides', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'taobao-reminders-defaults-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const directory = path.join(root, 'taobao-reminders');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'qianniu-auth.json'), '{}');
  await fs.writeFile(path.join(root, DEFAULTS_FILE), JSON.stringify({webhook, recipient: settings.recipient}));

  const sent = [];
  const options = {
    platform:'win32', app: {isPackaged: true, getPath: () => root}, resourcesPath: root,
    safeStorage: {isEncryptionAvailable: () => true, encryptString: Buffer.from,
      decryptString: value => value.toString()},
    progress: () => {}, exclusive: fn => fn(), blocked: () => false,
    browserFinder: () => 'chrome', runner: async (...args) => {sent.push(args[4]); return '巡检完成';},
  };
  const config = path.join(directory, 'settings.bin');
  const preset = {webhook, recipient: settings.recipient};
  const local = {webhook: webhook.replace(/0000$/, '0001'), recipient: 'ou_local'};

  for (const saved of [null, {webhook: '', recipient: ''}, local]) {
    if (saved) await fs.writeFile(config, JSON.stringify({...settings, enabled: false, ...saved}));
    const tool = createTaobaoReminders(options);
    try {
      const expected = saved === local ? local : preset;
      assert.equal(tool.status().enabled, false);
      assert.equal(tool.status().hasWebhook, true);
      assert.equal(tool.status().recipient, expected.recipient);
      assert.equal('webhook' in tool.status(), false);
      await tool.runNow();
      assert.deepEqual(sent.at(-1), expected);
    } finally {
      tool.stop();
    }
  }
});

test('existing Mac background service reads the time set in the toolbox without a second schedule',
  {skip: process.platform !== 'darwin'}, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'taobao-native-reminders-'));
    const agents = path.join(root, 'Library', 'LaunchAgents');
    const state = path.join(root, 'Library', 'Application Support', 'TaobaoProductReminders', 'state');
    await fs.mkdir(agents, {recursive: true});
    await fs.mkdir(state, {recursive: true});
    await fs.writeFile(path.join(agents, 'com.linchaoyang.taobao-product-reminders.plist'), 'agent');
    await fs.writeFile(path.join(state, 'reminders.sqlite3'), 'ledger');
    const runs = [];
    const tool = createTaobaoReminders({
      app: {isPackaged: false, getPath: () => root},
      progress: () => {}, blocked: () => false, exclusive: fn => fn(),
      browserFinder: () => 'chrome',
      runner: async (...args) => { runs.push(args); return '巡检完成'; },
    });
    t.after(async () => { tool.stop(); await fs.rm(root, {recursive: true, force: true}); });
    assert.equal(tool.status().nativeAgent, true);
    await assert.rejects(tool.save(settings), /第二个定时/);
    const updated = await tool.save({at: '10:37', enabled: false, webhook: '', recipient: ''});
    assert.equal(updated.at, '10:37');
    assert.equal(updated.enabled, false);
    assert.equal(await fs.readFile(path.join(state, 'schedule-time'), 'utf8'), '10:37\n');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs.length, 0);
    await fs.writeFile(path.join(state, 'qianniu-auth.json'), '{}');
    await fs.writeFile(path.join(state, 'webhook'), webhook);
    await assert.rejects(tool.runNow(), /用户 ID/);
    const configured = await tool.save({...settings, enabled: false, at: '10:37'});
    assert.equal(configured.recipient, settings.recipient);
    assert.equal(await fs.readFile(path.join(state, 'recipient-id'), 'utf8'), settings.recipient + '\n');
    assert.equal((await fs.stat(path.join(state, 'recipient-id'))).mode & 0o777, 0o600);
    assert.equal((await tool.runNow()).message, '巡检完成');
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0][2], ['--run-now', '--settings-stdin']);
    assert.equal(runs[0][3].TAOBAO_REMINDER_STATE_DIR, state);
    assert.deepEqual(runs[0][4], {webhook: null, recipient: settings.recipient});
  });

test('Mac startup and passive diagnostics leave encrypted reminder defaults untouched', {skip:process.platform!=='darwin'}, async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-passive-defaults-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'taobao-reminders');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir,'defaults.bin'),'encrypted fixture');
  let reads=0;
  const tool=createTaobaoReminders({app:{isPackaged:true,getPath:()=>root},
    safeStorage:{decryptString(){reads++;return JSON.stringify(settings);}},
    resourcesPath:root,blocked:()=>false,progress:()=>{}});
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(tool.peekStatus().configDeferred,true);
    assert.equal(reads,0);
    assert.equal(tool.status().hasWebhook,false);
    assert.equal(reads,0);
  } finally {tool.stop();}
});

test('traffic actions are manual, select a workbook, only apply a confirmed offline preview', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'toolkit-traffic-'));
  const calls = [];
  let response = 0;
  const selected = path.join(root,'新品 表.xlsx');
  const summary = {token:'e'.repeat(64), preview:'淘宝新品数据-预览-20261224-100001-100000.xlsx',rows:2,total:24,missing:0};
  const panel = createTaobaoReminders({
    platform:'win32',app:{isPackaged:false,getPath:()=>root},blocked:()=>false,progress:()=>{},
    dialog:{showOpenDialog:async()=>({filePaths:[selected]}), showMessageBox:async()=>({response})},
    browserFinder:()=> 'chrome',
    runner: async (python,script,flags,env,settings)=>{
      assert.equal(path.basename(script),'fill_traffic.py');
      assert.equal(settings,undefined);
      assert.equal(env.TAOBAO_REMINDER_STATE_DIR,path.join(root,'taobao-reminders'));
      calls.push(flags);
      return '本次结果\n'+JSON.stringify(flags.includes('--plan')||flags.includes('--apply')?{}:summary);
    }
  });
  t.after(async()=>{panel.stop();await fs.rm(root,{recursive:true,force:true});});
  await new Promise(resolve=>setImmediate(resolve));
  const flow=panel.traffic;
  assert.equal(flow.status().file,String.raw`\\GONGXIANG\共享文件\谭\淘宝新品数据.xlsx`);
  assert.equal(calls.length,0);
  assert.equal((await flow.choose()).file,selected);
  await assert.rejects(flow.apply(),/预览/);
  assert.equal((await flow.plan()).ready,false);
  assert.equal((await flow.preview()).ready,true);
  assert.equal(await flow.apply(),null);
  assert.equal(await flow.resume(),null);
  assert.equal(calls.length,2);
  response=1;
  assert.equal((await flow.apply()).ready,false);
  const prefix=['--toolbox','--book',selected];
  assert.deepEqual(calls,[[...prefix,'--plan'],prefix,[...prefix,'--offline','--apply','--expected',summary.token]]);
  await assert.rejects(flow.apply(),/预览/);
  await flow.resume();
  assert.deepEqual(calls[3],[...prefix,'--resume']);
  await flow.choose();
  await assert.rejects(flow.apply(),/预览/);
});

test('traffic entry point runs with the isolated Python bundled for colleagues',async t=>{
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-traffic-runtime-'));
  t.after(()=>fs.rm(state,{recursive:true,force:true}));
  const {python}=runtimePaths({isPackaged:false});
  const script=path.join(__dirname,'../business/taobao-reminders-python/fill_traffic.py');
  const call=spawnSync(python,['-I','-B','-X','utf8',script,'--help'],{
    cwd:state,env:{...process.env,TAOBAO_REMINDER_STATE_DIR:state},encoding:'utf8',timeout:20000,
  });
  assert.ifError(call.error);
  assert.equal(call.status,0,call.stderr);
  assert.match(call.stdout,/--plan/);
  assert.match(call.stdout,/--offline/);
});

test('review is bound to one local ledger entry and never sends on cancel or acknowledgement', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'toolkit-reminder-review-'));
  const row = {item_id:'1000000000002',age:15,due:'2026-12-23',attempt:'legacy',title:'示例商品',code:'EXAMPLE-01'};
  let response=0;
  const calls=[], prompts=[];
  const tool=createTaobaoReminders({
    platform:'win32',app:{isPackaged:false,getPath:()=>root},blocked:()=>true,progress:()=>{},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:Buffer.from},
    browserFinder:()=>{throw Error('Review must not launch Chrome');},
    dialog:{showMessageBox:async(_win,options)=>{prompts.push(options);return {response};}},
    runner:async(_python,script,flags,_env,data)=>{
      assert.equal(path.basename(script),'remind.py');
      if(flags[1]==='list')return JSON.stringify([row]);
      calls.push({flags,data});
      return 'ok';
    },
  });
  t.after(async()=>{tool.stop();await fs.rm(root,{recursive:true,force:true});});
  assert.deepEqual(await tool.pending(),[row]);
  await assert.rejects(tool.resolve('resend',row),/Webhook/);
  await assert.rejects(tool.resolve('confirm',{...row,due:'2026-12-24'}),/已变化/);
  assert.equal(prompts.length,0);
  await tool.save({...settings,enabled:false});
  assert.equal(await tool.resolve('resend',row),null);
  assert.equal(prompts[0].defaultId,0);
  assert.match(prompts[0].detail,/1000000000002/);
  assert.equal(calls.length,0);
  response=1;
  const forged={...row,title:'替换标题',webhook:'spoof',recipient:'spoof'};
  await tool.resolve('resend',forged);
  assert.ok(!prompts[1].detail.includes('替换标题'));
  assert.equal(calls[0].data.webhook,webhook);
  assert.equal(calls[0].data.recipient,settings.recipient);
  assert.equal(calls[0].data.age,'15');
  assert.deepEqual(calls[0].flags,['--review','resend','--settings-stdin']);
  await tool.resolve('confirm',row);
  assert.deepEqual(calls[1].flags,['--review','confirm','--settings-stdin']);
  assert(!('webhook' in calls[1].data));
  assert(!('recipient' in calls[1].data));
});

test('old pending ledger opens read-only and can be confirmed without credentials or Chrome', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-legacy-'));
  const directory=path.join(root,'taobao-reminders');
  const ledger=path.join(directory,'reminders.sqlite3');
  const {python}=runtimePaths({isPackaged:false});
  const tool=createTaobaoReminders({platform:'win32',app:{isPackaged:false,getPath:()=>root},
    progress:()=>{},blocked:()=>true,browserFinder:()=>null,dialog:{showMessageBox:async()=>({response:1})}});
  t.after(async()=>{tool.stop();await fs.rm(root,{recursive:true,force:true});});
  assert.deepEqual(await tool.pending(),[]);
  await fs.mkdir(directory);
  const result=spawnSync(python,['-I','-B','-c',`import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.executescript("""CREATE TABLE delivery(item_id TEXT, age INTEGER, due DATE, state TEXT, PRIMARY KEY(item_id,age));
INSERT INTO delivery VALUES ('101',7,'2026-12-15','sent'),('101',15,'2026-12-23','sending'),('102',15,'2026-12-23','sending');""")
db.close()`,ledger],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const original=await fs.readFile(ledger);
  const rows=await tool.pending();
  assert.equal(rows.length,2);
  assert.deepEqual(await fs.readFile(ledger),original);
  assert.match(await tool.resolve('confirm',rows[0]),/未发送/);
  assert.deepEqual(await tool.pending(),rows.slice(1));
  await assert.rejects(tool.resolve('confirm',rows[0]),/已变化/);
});
