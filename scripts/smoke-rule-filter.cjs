const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

async function check() {
  const project = path.resolve(__dirname, '..');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolkit-rule-filter-'));
  const rules = ['拼多多', '夏一同步库存', '白胖不补款式', '格子衫（NRL089）'].map((name,index) => ({
    number:index+1, name, priority:40-index, manual_status:index===2?'停用':'启用',
    effective_status:'生效中', created_at:'2026-02-02', result:'',
  }));
  const preload = path.join(dir,'preload.cjs');
  const main = path.join(dir,'main.cjs');
  await fs.writeFile(preload,`const {contextBridge,ipcRenderer}=require('electron');
    contextBridge.exposeInMainWorld('desktop',{
      business:(...args)=>ipcRenderer.invoke('fixture',...args),onBusy:()=>{},
      onProgress:callback=>ipcRenderer.on('fixture-progress',(_event,value)=>callback(value)),onUpdate:()=>{},
      updateState:async()=>({status:'idle'}),getVersion:async()=>'0.4.50',mainWindowReady:async()=>{}
    });`);
  await fs.writeFile(main,`const {app,BrowserWindow,ipcMain}=require('electron');
    app.setPath('userData',${JSON.stringify(dir)});
    const rules=${JSON.stringify(rules)}; global.selections=[]; global.scheduled=null; let remembered=[];
    ipcMain.handle('fixture',(event,id,numbers,count)=>{
      let data=null;
      if(id==='ops-export'){global.exported=true;data=true;}
      const progress=(action,done,phase,message)=>event.sender.send('fixture-progress',{
        tool:'erp-stock-rules',message,batch:{ruleBatch:{action,done,total:numbers.length,phase}}
      });
      if(id==='ops-snapshot')data={generatedAt:'2026-11-24T06:05:00Z',processStartedAt:'2026-11-24T06:00:00Z',
        stockSchedule:{state:'review',review:{position:1,number:18,step:'watch',percent:63,
          reason:'原任务查询超时',at:'2026-11-24T06:03:30Z'},current:{number:2,startedAt:'2026-11-24T06:02:00Z'},
          result:{number:1,startedAt:'2026-11-24T06:01:00Z',finishedAt:'2026-11-24T06:01:30Z'},counts:{accepted:2,total:2}},
        logins:[],activity:[],errors:[
          ...Array.from({length:7},(_,i)=>({id:'repeat-'+i,at:'2026-11-24T06:04:0'+i+'Z',
            tool:'taobao-reminders',action:'taobao-reminders-scheduled',message:'飞书待核实'})),
          {id:'fixture-task',at:'2026-11-24T06:03:00Z',tool:'report',action:'report-query',step:'查询月份',ms:240,code:'ETIMEDOUT',message:'请求超时'},
          {at:'2026-11-24T06:02:30Z',tool:'erp-stock-rules',action:'erp-stock-rules-scheduled',message:'读取失败',
            erpPage:{host:'erpb.superboss.cc',stage:'rules_page',listStatus:503,loginReuse:'restored'}},
          {at:'2026-11-23T06:00:00Z',action:'price-save',message:'旧版错误'}],
        logs:{events:'2026-11-24T06:03:00.000Z · 自动 · 0.4.63 · checking → current · 处理耗时 737 ms',installTarget:'0.4.63',install:'已确认主窗口'},tools:{taobao:{records:{unknown:1}}},runtime:{}};
      if(id==='ops-snapshot'){
        const {groupHistory}=require(${JSON.stringify(path.join(project,'business/diagnostics.cjs'))});
        data.history={projects:groupHistory(data.errors)};
      }
      if(id==='erp-stock-rules-list')data=rules.map(rule=>({...rule,selected:remembered.includes(rule.number),order:remembered.indexOf(rule.number)}));
      if(id==='erp-stock-rules-selection-save')remembered=numbers;
      if(id==='erp-stock-rules-preview'){
        global.selections.push(numbers);
        progress('preview',numbers.length,'complete','预检完成');
        data={complete:true,rows:numbers.map(number=>({number,status:'已核对并取消'}))};
      }
      if(id==='erp-stock-rules-upload'){
        progress('upload',0,'running','正在核对清单');
        return new Promise(resolve=>{
          global.waitForRetry=()=>progress('upload',1,'waiting','3 分钟后继续');
          global.stopUpload=()=>{
            const error='快麦会话已变化，请重新读取规则。';
            progress('upload',1,'stopped',error);
            resolve({ok:true,data:{complete:false,error,rows:[
              {number:numbers[0],status:'快麦已受理'},{number:numbers[1],status:'未提交'}
            ]}});
          };
        });
      }
      if(id==='erp-stock-rules-schedule-status')data=global.scheduled;
      if(id==='erp-stock-rules-schedule-save'){
        global.scheduled={state:'pending',minutes:Number(count),mode:'continuous',
          nextAt:Date.now()+30000,rules:numbers.map(number=>rules[number-1])};data=global.scheduled;
      }
      if(id==='erp-stock-rules-schedule-resume'){
        global.scheduled={...global.scheduled,state:'pending',canResume:false,readRetry:1,nextAt:Date.now()+60000};
        data=global.scheduled;
      }
      if(id==='erp-stock-rules-schedule-interval'){
        global.scheduled={...global.scheduled,minutes:Number(numbers),nextAt:Date.now()+45000};data=global.scheduled;
      }
      if(id==='erp-stock-rules-schedule-cancel'){
        global.scheduled={...global.scheduled,state:'cancelled'};data=global.scheduled;
      }
      return {ok:true,data};
    });
    app.whenReady().then(()=>{global.win=new BrowserWindow({show:false,width:1280,height:820,webPreferences:{preload:${JSON.stringify(preload)}}});global.win.loadFile(${JSON.stringify(path.join(project,'app/index.html'))});});`);
  const env={...process.env}; delete env.ELECTRON_RUN_AS_NODE;
  let desktop;
  try {
    for(const file of [main,preload]) require('node:child_process').execFileSync(process.execPath,['--check',file]);
    desktop=await _electron.launch({executablePath:require('electron'),args:[main],env});
    const page=await desktop.firstWindow();
    page.setDefaultTimeout(8000);
    const pageErrors=[];
    page.on('pageerror',error=>pageErrors.push(error.message));
    assert.equal(await page.locator('#home-title').textContent(),'项目总览');
    const overview=page.locator('.overview-link');
    const people=page.locator('#people-nav .person-link');
    const tanNav=page.getByRole('button',{name:'谭',exact:true});
    const projects=page.locator('.project-link:visible');
    const projectSearch=page.locator('#search');
    assert.equal(await overview.locator('.nav-count').textContent(),'10');
    assert.deepEqual(await page.locator('.person-heading h2').allTextContents(),['丹姐','三公','双姐','谭','董卓','小林']);
    assert.deepEqual(await page.locator('.person-count').allTextContents(),['1 项','2 项','2 项','3 项','1 项','1 项']);
    assert.equal(await people.count(),6);
    for(const size of [{width:1280,height:820},{width:1000,height:650}]){
      await page.setViewportSize(size);
      assert.equal(await projects.count(),10);
      const layout=await page.evaluate(()=>({
        lastRow:Math.max(...[...document.querySelectorAll('.project-link')].map(row=>row.getBoundingClientRect().bottom)),
        footerTop:document.querySelector('main .status').getBoundingClientRect().top,
        scrollWidth:document.documentElement.scrollWidth-innerWidth,
      }));
      assert(layout.lastRow<=layout.footerTop && layout.scrollWidth<=0,
        'All projects should fit at '+size.width+'×'+size.height+' '+JSON.stringify(layout));
    }
    await tanNav.click();
    assert.equal(await tanNav.getAttribute('aria-current'),'page');
    assert.equal(await projects.count(),3);
    assert.equal(await page.locator('.project-group:visible h2').textContent(),'谭');
    await projectSearch.fill('ＥＲＰ 库存');
    assert.equal(await projects.count(),1);
    await projectSearch.fill('无此项目');
    assert(await page.locator('#empty').isVisible());
    await page.locator('#reset-filters').click();
    assert.equal(await projects.count(),3);
    assert(await projectSearch.evaluate(input=>input===document.activeElement));
    await overview.click();
    await projectSearch.fill('三公');
    assert.equal(await projects.count(),2);
    await projectSearch.fill('销售月报');
    assert.equal(await projects.first().getAttribute('data-view'),'report');
    await page.locator('#reset-filters').click();
    for(const link of await projects.all()){
      const id=await link.getAttribute('data-view');
      await link.focus();
      await link.press('Enter');
      assert(await page.locator('#'+id).isVisible());
      assert(await page.locator('#'+id+' h1').evaluate(heading=>heading===document.activeElement));
      await overview.click();
    }
    await page.locator('aside [data-view="ops"]').click();
    await page.locator('#ops-task-detail').getByRole('heading',{name:'淘宝素材上传'}).waitFor();
    await page.locator('#ops-task-detail [data-view="taobao"]').click();
    assert(await page.locator('#taobao-history').evaluate(button=>button===document.activeElement));
    await page.locator('aside [data-view="ops"]').click();
    await page.locator('[data-ops-view="machine"]').click();
    assert(await page.locator('#ops-summary').isVisible());
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.testSummary=text;}}}));
    await page.locator('#ops-export').click();
    assert.equal(await desktop.evaluate(()=>global.exported),true);
    await page.locator('#ops-copy').click();
    await page.waitForFunction(()=>Boolean(window.testSummary));
    const summary=await page.evaluate(()=>window.testSummary);
    assert.match(summary,/本次运行失败[\s\S]*14:03:00[\s\S]*ETIMEDOUT[\s\S]*查询月份[\s\S]*fixture-task[\s\S]*历史失败[\s\S]*旧版错误/);
    assert.doesNotMatch(summary,/本次运行更新记录|已确认主窗口|登录与配置|检查 → 当前已是最新版本/);
    assert.match(summary,/共 7 次/);
    assert.equal(summary.split('飞书待核实').length,2);
    assert.match(await page.locator('#ops-install-log').textContent(),/正在检查 → 当前已是最新版本/);
    await page.locator('[data-ops-view="all"]').click();
    await page.locator('[data-copy-project="erp-stock-rules"]').click();
    await page.waitForFunction(()=>window.testSummary.includes('原任务查询超时')&&!window.testSummary.includes('飞书'));
    const projectLog=await page.evaluate(()=>window.testSummary);
    assert.match(projectLog,/库存规则批量上传[\s\S]*读取失败/);
    assert.doesNotMatch(projectLog,/fixture-task|旧版错误/);
    assert.match(summary,/规则编号 18 · 跟进已受理任务 · 最后进度 63%/);
    assert.match(summary,/暂停原因 · 原任务查询超时/);
    assert.match(summary,/暂停 .*14:03:30/);
    assert.match(summary,/最近执行 第 2 轮 · 开始 .*14:02:00/);
    assert.match(summary,/受理结果 第 1 轮 · 记录 .*14:01:30 · 快麦已受理 2\/2 条/);
    assert.match(summary,/快麦域名 erpb\.superboss\.cc · 页面阶段 规则页 · 规则列表接口 HTTP 503 · 工具箱登录记录已复用/);
    await tanNav.click();
    await page.locator('#home [data-view="erp-stock-rules"]').click();
    await page.getByRole('button',{name:'读取规则',exact:true}).click();
    const search=page.getByRole('textbox',{name:'搜索规则'}).or(page.getByRole('searchbox',{name:'搜索规则'}));
    await search.waitFor();
    const first=page.locator('#erp-stock-rules-table tr:visible input');
    await first.nth(1).check();
    await search.fill('ｎｒｌ０８９');
    assert.equal(await first.count(),1);
    await first.nth(0).check();
    await page.getByText(/其中 1 条在筛选外/).first().waitFor();
    await page.getByRole('button',{name:'调整顺序'}).click();
    const queue=page.locator('#erp-stock-rules-queue li');
    const grip=page.getByRole('button',{name:/拖动排序规则 4/});
    await grip.dragTo(queue.first());
    assert.match(await queue.first().innerText(),/NRL089/);
    await grip.press('ArrowDown');
    assert.match(await queue.last().innerText(),/NRL089/);
    await queue.last().getByText('NRL089').dragTo(queue.first());
    assert.match(await queue.first().innerText(),/NRL089/);
    await queue.first().getByText('NRL089').dragTo(queue.last());
    assert.match(await queue.last().innerText(),/NRL089/);
    await page.keyboard.press('ArrowUp');
    assert.match(await queue.first().innerText(),/NRL089/);
    assert.deepEqual(await queue.locator('strong').allTextContents(),['1','2']);
    const columns=await page.evaluate(()=>['.rule-order-columns','#erp-stock-rules-queue li'].map(selector=>
      [...document.querySelector(selector).children].map(cell=>Math.round(cell.getBoundingClientRect().right))));
    assert.deepEqual(columns[0],columns[1],'Order headings should line up with their columns');
    const handle=await queue.first().evaluate(row=>({name:row.lastElementChild.className,
      inset:row.getBoundingClientRect().right-row.lastElementChild.getBoundingClientRect().right}));
    assert.equal(handle.name,'rule-grip','The drag handle should be the last column');
    assert(handle.inset>16,'A macOS overlay scrollbar covers 16px and must not catch a press on the drag handle');
    await page.getByRole('button',{name:'保存顺序'}).click();
    await search.fill('2');
    assert(await first.first().isChecked());
    await page.getByRole('button',{name:'预检所选规则（不上传）'}).click();
    await page.getByText(/已预览 2 条规则|预检完成/).first().waitFor();
    const bar=page.getByRole('progressbar',{name:'预检进度'});
    await bar.waitFor();
    assert.deepEqual(await bar.evaluate(el=>[el.value,el.max]),[2,2]);
    assert.deepEqual(await desktop.evaluate(()=>global.selections.at(-1)),[4,2]);
    await search.fill('无此规则');
    await page.getByText('没有匹配的规则',{exact:false}).first().waitFor();
    assert.equal(await first.count(),0);
    await search.fill('');
    assert.equal(await first.count(),4);
    assert(await first.nth(1).isChecked());
    assert(await first.nth(2).isDisabled());
    assert(await first.nth(3).isChecked());
    await page.getByRole('button',{name:'读取规则',exact:true}).click();
    await page.getByText(/已选 2 条/).first().waitFor();
    assert(await first.nth(1).isChecked());
    assert(await first.nth(3).isChecked());
    await page.getByRole('button',{name:'上传所选库存（2 条）',exact:true}).click();
    const uploadBar=page.getByRole('progressbar',{name:'上传进度'});
    await uploadBar.waitFor();
    assert.deepEqual(await uploadBar.evaluate(el=>[el.value,el.max]),[0,2]);
    await desktop.evaluate(()=>global.waitForRetry());
    await page.getByRole('button',{name:'停止重试',exact:true}).waitFor();
    assert.deepEqual(await uploadBar.evaluate(el=>[el.value,el.max]),[1,2]);
    await desktop.evaluate(()=>global.stopUpload());
    await page.getByText(/本批已停止。快麦会话已变化/).waitFor();
    assert.deepEqual(await uploadBar.evaluate(el=>[el.value,el.max]),[1,2]);
    assert(await page.getByRole('button',{name:'停止重试',exact:true}).isHidden());
    await page.getByRole('button',{name:'读取规则',exact:true}).click();
    await page.getByText(/已选 2 条/).first().waitFor();
    assert(await uploadBar.isHidden());
    const schedule=page.getByRole('button',{name:'启用循环上传',exact:true});
    const updateInterval=page.getByRole('button',{name:'更新间隔',exact:true});
    const cancel=page.getByRole('button',{name:'停止循环',exact:true});
    const gap=page.getByLabel('上传间隔（分钟）',{exact:true});
    assert.equal(await gap.inputValue(),'10');
    const strategy=page.locator('#erp-stock-rules-strategy');
    assert.equal(await strategy.inputValue(),'adaptive');
    assert(await gap.isHidden());
    await strategy.selectOption('progress');
    assert.equal(await strategy.inputValue(),'progress');
    assert(await gap.isHidden());
    await strategy.selectOption('interval');
    await gap.fill('0');
    assert(await schedule.isDisabled());
    await gap.fill('10');
    await schedule.click();
    await cancel.waitFor();
    assert.equal(await desktop.evaluate(()=>global.scheduled.minutes),10);
    assert.deepEqual(await desktop.evaluate(()=>global.scheduled.rules.map(rule=>rule.number)),[4,2]);
    assert(await updateInterval.isDisabled());
    await gap.fill('20');
    await updateInterval.click();
    await page.locator('#erp-stock-rules-schedule-status').filter({hasText:'每 20 分钟一条'}).waitFor();
    assert.equal(await desktop.evaluate(()=>global.scheduled.minutes),20);
    await cancel.click();
    await page.locator('#erp-stock-rules-schedule-status').getByText(/已停止/).waitFor();
    assert(await cancel.isHidden());
    await desktop.evaluate(()=>{
      global.scheduled={...global.scheduled,state:'review',canResume:true,percent:50,index:0,byProgress:true};
      global.win.webContents.send('fixture-progress',{tool:'erp-stock-rules',batch:{schedule:global.scheduled}});
    });
    const resume=page.getByRole('button',{name:'继续跟进原任务'});
    await resume.waitFor();
    assert(await resume.isDisabled());
    await page.locator('#erp-stock-rules-list').click();
    await resume.click();
    await page.locator('#erp-stock-rules-schedule-status').filter({hasText:'下次重查（北京时间）'}).waitFor();
    assert(await resume.isHidden());
    assert.equal(await page.locator('#erp-stock-rules-batch-count').textContent(),'50%');
    await cancel.click();
    assert.deepEqual(pageErrors,[]);
    console.log('项目总览与库存规则通过：双窗口尺寸、项目导航、筛选、跨筛选勾选、预检、启用循环、调整间隔和停止循环。');
  } finally {
    if(desktop) await desktop.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
}
check().catch(error=>{console.error(error);process.exitCode=1;});
