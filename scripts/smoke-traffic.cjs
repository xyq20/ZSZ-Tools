// Standalone Electron smoke test. All fixtures and process state live in a fresh temporary directory.
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runtimePaths } = require('../business/monthly.cjs');

(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-traffic-ui-'));
  const root = path.resolve(__dirname,'..');
  const { python } = runtimePaths({isPackaged:false});
  const file = path.join(temp,'淘宝新品数据.xlsx');
  const state = path.join(temp,'team-toolkit','taobao-reminders');
  const py = script => execFileSync(python,['-I','-B','-X','utf8','-c',script,
    path.join(root,'business','taobao-reminders-python'),file,state],{stdio:'inherit'});
  let app;
  try {
    py(`import sys
sys.path.insert(0,sys.argv[1])
from traffic_book import *
from traffic_state import State
from openpyxl import Workbook
from contextlib import closing
today = datetime.now(BEIJING).date()
end = str(today-timedelta(days=1))
wb = Workbook()
wb.remove(wb.active)
folder = Path(sys.argv[3])/'traffic'
folder.mkdir(parents=True)
with closing(State(folder/'traffic.sqlite3')) as state:
    for cat in ['鞋子','上衣','裤子']:
        for age in (7,15):
            ws = wb.create_sheet(f'{cat}（{age}天）')
            ws.append(HEADER)
            ws.append(['参考','平均值'])
        seven, fifteen = wb.worksheets[-2:]
        seven.append(['old','历史款', date(2026,11,1)])
        if cat!='鞋子': continue
        seven.append(['t7','测试七天',today-timedelta(days=8)])
        seven.append(['t15','测试十五天',today-timedelta(days=16)])
        seven['E4']=0
        seven['F4']='=E4/D4'
        for col in 'ABC': fifteen[col+'3']=f"='鞋子（7天）'!{col}5"
        for age,days,label in [(7,7,'测试七天'),(15,30,'测试十五天')]:
            state.put((end,f't{age}',label),{'id':str(age)})
            state.put((end,str(age),days),dict.fromkeys(COLUMNS,days))
wb.save(sys.argv[2])`);
    const entry = path.join(temp,'main.cjs');
    await fs.writeFile(entry,`const {app,dialog,safeStorage}=require('electron');
      app.setPath('appData',${JSON.stringify(temp)});
      app.setPath('home',${JSON.stringify(temp)});
      if(process.platform==='darwin'){
        global.keychainCalls=0;
        for(const key of ['isEncryptionAvailable','encryptString','decryptString'])
          safeStorage[key]=()=>{global.keychainCalls++;throw Error('unexpected Keychain request');};
      }
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[${JSON.stringify(file)}]});
      dialog.showMessageBox=async(_win,options)=>({response:options.message.includes('确认补填')?1:0});
      require(${JSON.stringify(path.join(root,'main.cjs'))});`);
    app = await _electron.launch({args:[entry],executablePath:require('electron'),env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
    const page=await app.firstWindow();
    page.setDefaultTimeout(10000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.locator('[data-view=taobao-reminders]').first().click();
    const field=id=>page.locator('#taobao-reminders-traffic-'+id);
    const result=field('result');
    await field('choose').click();
    await field('file').filter({hasText:temp}).waitFor();
    await field('plan').click();
    await result.filter({hasText:'仅检查表格'}).waitFor();
    assert.match(await result.innerText(),/到期且有空格 2 行/);
    assert.doesNotMatch(await result.innerText(),/历史款/);
    assert(await field('apply').isDisabled());
    await page.locator('#taobao-reminders .traffic-panel summary').click();
    await field('offline').click();
    await result.filter({hasText:'23 个空格'}).waitFor();
    await page.locator('#taobao-reminders-traffic-apply:enabled').waitFor();
    if(process.env.TRAFFIC_SCREENSHOT) await page.screenshot({path:process.env.TRAFFIC_SCREENSHOT,fullPage:true});
    await field('apply').click();
    await result.filter({hasText:'写回并回读成功'}).waitFor();
    assert(await field('apply').isDisabled());
    assert(!await page.locator('#taobao-reminders-enabled').isChecked());
    if(process.platform==='darwin')assert.equal(await app.evaluate(()=>global.keychainCalls),0);
    assert.deepEqual(errors,[]);
    py(`import sys
from openpyxl import load_workbook
from pathlib import Path
book=load_workbook(sys.argv[2])
seven,fifteen=book.worksheets[:2]
assert seven['D4'].value==7 and seven['E4'].value==0 and seven['F4'].value=='=E4/D4'
assert seven['D3'].value is None and seven['D5'].value is None
assert fifteen['D3'].value==30 and fifteen['W3'].value==30
assert len(list((Path(sys.argv[3])/'traffic').glob('写前备份-*.xlsx')))==1`);
    console.log('Electron 新品补表通过，合成六表、检查到期款、离线预览、23 格写回和备份。');
  } finally {
    if (app) await app.close();
    await fs.rm(temp,{recursive:true, force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
