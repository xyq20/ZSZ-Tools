// Real Electron/SQLite, disposable legacy ledger. Intercept Python's webhook with a local recorder.
const {_electron} = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {runtimePaths} = require('../business/monthly.cjs');

(async()=>{
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-reminder-review-'));
  const state = path.join(tmp,'team-toolkit','taobao-reminders');
  const recorder = path.join(tmp,'local-messages.txt');
  const {python} = runtimePaths({isPackaged:false});
  const root = path.resolve(__dirname,'..');
  const script = path.join(tmp,'offline.py');
  let app;
  try {
    await fs.mkdir(state,{recursive:true});
    execFileSync(python,['-I','-B','-c',`import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.executescript("""CREATE TABLE delivery(item_id TEXT,age INTEGER,due DATE,state TEXT,PRIMARY KEY(item_id,age));
INSERT INTO delivery VALUES ('10001',7,'2026-12-15','sent'),('10001',15,'2026-12-23','sending'),('10002',15,'2026-12-23','sending');""")
db.close()`,path.join(state,'reminders.sqlite3')]);
    await fs.writeFile(script,`import sys, os, pathlib
sys.path.insert(0,sys.argv.pop(1))
import remind
assert str(remind.LOCAL)==os.environ["SMOKE_DIR"]
def offline(url, message):
    with open(os.environ["SMOKE_OUT"],"a",encoding="utf8") as f:
        print(message,file=f)
remind.send_webhook=offline
sys.exit(remind.main())`);
    const entry=path.join(tmp,'main.cjs');
    await fs.writeFile(entry,`const {app,dialog}=require('electron'),cp=require('node:child_process'),path=require('node:path');
      app.setPath('appData',${JSON.stringify(tmp)});
      app.setPath('home',${JSON.stringify(tmp)});
      const spawn=cp.spawn;
      cp.spawn=(exe,args,opts)=>{
        const i=args.findIndex(f=>path.basename(f)==='remind.py');
        if(i>=0){
          if(!args.includes('--review'))throw Error('Only ledger actions permitted');
          const src=path.dirname(args[i]);
          args.splice(i,1,${JSON.stringify(script)},src);
          Object.assign(opts.env,{SMOKE_DIR:${JSON.stringify(state)},SMOKE_OUT:${JSON.stringify(recorder)}});
        }
        return spawn(exe,args,opts);
      };
      global.confirmations=[];
      dialog.showMessageBox=async(_win,options)=>{
        global.confirmations.push(options.message);
        return {response:global.confirmations.length===1?0:1};
      };
      require(${JSON.stringify(path.join(root,'main.cjs'))});`);
    app=await _electron.launch({args:[entry],executablePath:require('electron'),env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
    const page=await app.firstWindow();
    page.setDefaultTimeout(12000);
    const failures=[];
    page.on('pageerror',error=>failures.push(error.message));
    await page.locator('[data-view=taobao-reminders]').first().click();
    const field=id=>page.locator('#taobao-reminders-'+id);
    const title=field('review-title');
    await title.filter({hasText:'2 条'}).waitFor();
    assert.match(await field('review-rows').innerText(),/商品 ID 10001/);
    if(process.env.REMINDER_SCREENSHOT)await page.screenshot({path:process.env.REMINDER_SCREENSHOT});
    await field('webhook').fill('https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000');
    await field('recipient').fill('ou_synthetic');
    await field('form').locator('button').click();
    await field('settings').filter({hasText:'已配置飞书机器人'}).waitFor();
    const first=page.locator('.reminder-review-row').first();
    await first.locator('[data-action=resend]').click();
    await page.locator('#taobao-reminders-refresh:enabled').waitFor();
    assert.equal(await app.evaluate(()=>global.confirmations.length),1);
    assert.match(await title.innerText(),/2 条/);
    await first.locator('[data-action=confirm]').click();
    await title.filter({hasText:'1 条'}).waitFor();
    assert.equal(await fs.stat(recorder).catch(()=>null),null);
    await first.locator('[data-action=resend]').click();
    await title.filter({hasText:'暂无待核实提醒'}).waitFor();
    assert.equal(await app.evaluate(()=>global.confirmations.length),3);
    const received=await fs.readFile(recorder,'utf8');
    assert.match(received,/商品 ID 10002/);
    assert.doesNotMatch(received,/10001/);
    assert.equal((received.match(/（补发）/g)||[]).length,1);
    assert(!await field('enabled').isChecked());
    assert.deepEqual(failures,[]);
    console.log('Electron 核实旧记录通过，取消、已收到、补发单条及列表刷新均正常，外发 0 条。');
  } finally {
    if(app)await app.close();
    await fs.rm(tmp,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
