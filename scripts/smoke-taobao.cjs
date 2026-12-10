const {_electron}=require('playwright-core'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'toolkit-taobao-ui-'));let electron;
 try{
  await fs.writeFile(path.join(temp,'红海 1.mp4'),'synthetic-video-for-read-only-scan');
  const project=path.join(__dirname,'..'),entry=path.join(temp,'main.cjs');
  await fs.writeFile(entry,`const {app}=require('electron');
    app.setPath('appData',${JSON.stringify(temp)});
    app.setPath('home',${JSON.stringify(temp)});
    require(${JSON.stringify(path.join(project,'main.cjs'))});`);
  electron=await _electron.launch({executablePath:process.env.TOOLKIT_SMOKE_EXECUTABLE||require('electron'),args:process.env.TOOLKIT_SMOKE_EXECUTABLE?[]:[entry],env:{...process.env,ELECTRON_RUN_AS_NODE:''}});
  const page=await electron.firstWindow();const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.locator('[data-view=taobao]').first().click();
  assert(await page.locator('#taobao').isVisible());assert(await page.locator('#taobao-prepare').isDisabled());assert(await page.locator('#taobao-publish').isDisabled());
  await page.locator('#taobao details').first().evaluate(e=>e.open=true);await page.locator('#taobao-settings').click();await page.locator('#taobao-config-status').filter({hasText:'模型：deepseek-flash'}).waitFor();
  await electron.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},temp);
  await page.locator('#taobao-choose').click();await page.locator('#taobao-results').getByText('红海 1.mp4',{exact:true}).waitFor();
  assert(await page.locator('#taobao-prepare').isEnabled());assert(await page.locator('#taobao-publish').isDisabled());

  const next=path.join(temp,'next-batch');
  await fs.mkdir(next);
  await fs.writeFile(path.join(next,'红海 2.mp4'),'second-local-scan-fixture');
  await electron.evaluate(({dialog,BrowserWindow},folder)=>{
    const contents=BrowserWindow.getAllWindows()[0].webContents;
    const send=contents.send;
    contents.send=function(channel,...args){
      if(channel==='business-busy'&&args[0]===null){
        contents.send=send;
        contents.smokeDroppedIdle=true;
        return;
      }
      return send.call(this,channel,...args);
    };
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
  },next);
  await page.locator('#taobao-choose').click();
  await page.locator('#taobao-results').getByText('红海 2.mp4',{exact:true}).waitFor();
  await page.locator('#taobao-prepare:enabled').waitFor();
  assert(await electron.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.smokeDroppedIdle));
  assert(await page.locator('#taobao-choose').isEnabled());
  assert(await page.locator('#taobao-task-hint').isHidden());
  assert(await page.locator('#taobao-publish').isDisabled());
  await page.screenshot({path:'/tmp/toolkit-taobao-ui.png',fullPage:true});
  assert.deepEqual(errors,[]);console.log('真实 Electron 窗口：目录扫描、丢失空闲通知后的按钮恢复和发布门槛通过');
 }finally{if(electron)await electron.close();await fs.rm(temp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
