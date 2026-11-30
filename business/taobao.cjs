const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path');
const {chromium}=require('playwright-core');
const {createTaobaoLoginState}=require('./taobao-login-state.cjs');
const {scanFolder}=require('../modules/taobao/scripts/catalog');
const {generateChoices}=require('../modules/taobao/scripts/model');
const {readState,writeState,assertRunnable}=require('../modules/taobao/scripts/state');
const {URL,frame,upload,collectProducts,fetchTopics,inspectMedia}=require('../modules/taobao/scripts/platform');
const {runPreparedBatch}=require('../modules/taobao/scripts/run-prepared-batch');
const {finalizeBatch}=require('../modules/taobao/scripts/finalize-batch');
const {armPublicationResult,waitPublicationResult}=require('../modules/taobao/scripts/publication-result');
function browserPath(){
 const candidates=process.platform==='darwin'?['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']:[process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)'],process.env.LOCALAPPDATA].filter(Boolean).flatMap(p=>[path.join(p,'Google/Chrome/Application/chrome.exe'),path.join(p,'Microsoft/Edge/Application/msedge.exe')]);
 return candidates.find(p=>fs.existsSync(p));
}
function createTaobaoTool({app,win,dialog,safeStorage,progress}){
 const dir=path.join(app.getPath('userData'),'taobao'),stateFile=path.join(dir,'history.json'),keyFile=path.join(dir,'model-key.bin');
 let context,page,loginState,batch,choices,activeRows,ready=false,submitting=false,ownsDraft=false;
 async function journal(){return readState(stateFile);}
 function apiKey(){if(!fs.existsSync(keyFile))return '';if(!safeStorage.isEncryptionAvailable())throw Error('本机系统加密不可用，请恢复系统钥匙串后重试');return safeStorage.decryptString(fs.readFileSync(keyFile));}
 async function settings(){return {hasKey:fs.existsSync(keyFile),model:'deepseek-flash',browser:browserPath()?path.basename(browserPath()):null};}
 async function saveKey(key){if(typeof key!=='string'||!key.trim())throw Error('请输入有效密钥');if(!safeStorage.isEncryptionAvailable())throw Error('系统加密不可用，不能保存密钥');await fsp.mkdir(dir,{recursive:true,mode:0o700});await fsp.writeFile(keyFile,safeStorage.encryptString(key.trim()),{mode:0o600});return settings();}
 async function login(){
  if(context&&page&&!page.isClosed()){await page.bringToFront();return {message:'已打开淘宝窗口'};}
  const executablePath=browserPath();if(!executablePath)throw Error('请先安装 Google Chrome 或 Microsoft Edge，再打开淘宝登录');
  context=await chromium.launchPersistentContext(path.join(dir,'browser-profile'),{executablePath,headless:false,viewport:null,locale:'zh-CN',acceptDownloads:false});
  context.setDefaultTimeout(20000);page=context.pages()[0]||await context.newPage();
  const openedContext=context;
  const savedLogin=createTaobaoLoginState({context:openedContext,file:path.join(dir,'session-cookies.bin'),encryption:safeStorage,onError:progress});
  loginState=savedLogin;
  await savedLogin.restore();
  savedLogin.start();
  context.on('close',()=>{savedLogin.stop();if(context===openedContext){context=null;page=null;loginState=null;ready=false;}});
  await page.goto(URL,{waitUntil:'domcontentloaded'});
  try {
   await waitEditor();
   return {message:'淘宝批量发布页已就绪，请选择视频目录。'};
  } catch {
   const loginPage=page.frames().some(frame=>{
    try {const url=new global.URL(frame.url());return /(^|\.)(login|havanalogin)\.taobao\.com$/.test(url.hostname);}
    catch {return false;}
   });
   return {message:loginPage?'淘宝当前显示登录页，请完成登录后再继续。':'淘宝页面已打开，尚未确认批量发布页就绪，请查看浏览器。'};
  }
 }
 async function waitEditor(){
  let editor=page.frames().find(f=>f.url().includes('/qianniu-batch-video'));
  if(!editor){try{editor=await page.waitForEvent('framenavigated',{predicate:f=>f.url().includes('/qianniu-batch-video'),timeout:45000});}catch{throw Error('淘宝编辑页未就绪，请完成登录并进入批量发布后重试');}}
  await editor.locator('#root').waitFor({state:'attached',timeout:45000});return editor;
 }
 async function choose(){
  if(submitting)throw Error('发布结果尚待确认，不能切换批次');
  const r=await dialog.showOpenDialog(win,{title:'选择具体月份/周次的视频目录',properties:['openDirectory']});if(r.canceled)return null;
  const state=await journal();
  const nextBatch=await scanFolder(r.filePaths[0],state.records);
  batch=nextBatch;
  ready=false;choices=null;activeRows=null;
  return batch;
 }
 async function prepare(){
  ready=false;choices=null;activeRows=null;
  if(!batch)throw Error('请先选择视频目录');
  if(!apiKey())throw Error('请先保存 DeepSeek API 密钥');
  const state=await journal();const refreshed=await scanFolder(batch.folder,state.records);
  if(JSON.stringify(refreshed.rows.map(x=>[x.file,x.fingerprint]))!==JSON.stringify(batch.rows.map(x=>[x.file,x.fingerprint])))throw Error('目录内容已变化，请重新选择目录');
  batch=refreshed;assertRunnable(batch.rows);
  if(!context||!page||page.isClosed())throw Error('请先打开淘宝并登录');
  if(ownsDraft){progress('正在清理本工具上次未提交的草稿，重新准备批次…');await page.goto(URL,{waitUntil:'domcontentloaded'});}
  await waitEditor();
  progress('正在读取视频时长，用于校验活动参与要求…');const media=await inspectMedia(context,batch.rows);await page.bringToFront();
  const failures=[...(media.failures||[])];
  progress('开始上传视频');ownsDraft=true;const uploaded=await upload(page,media,progress);failures.push(...(uploaded.failures||[]));
  if(!uploaded.length){const summary={success:0,failed:failures.length,failures};progress(`准备完成：成功 0，跳过 ${failures.length} 条。`);return {status:'no_success',choices:[],summary};}
  const items=await collectProducts(page,uploaded,progress);failures.push(...(items.failures||[]));
  if(!items.length){const summary={success:0,failed:failures.length,failures};progress(`准备完成：成功 0，跳过 ${failures.length} 条。`);return {status:'no_success',choices:[],summary};}
  progress('正在读取当前推荐与服饰话题及活动要求…');const topics=await fetchTopics(page);
  if(!topics.length)throw Error('平台没有返回话题候选');
  const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  progress(`正在生成 ${items.length} 条文案，从 ${topics.length} 个实时话题中选择…`);
  choices=await generateChoices({items,topics,date,key:apiKey(),history:state.captions});
  progress('正在填写商品、文案、话题、标签及声明…');const prepared=await runPreparedBatch(page,choices,{publish:false});
  failures.push(...(prepared.failed||[]));choices=prepared.choices||[];activeRows=batch.rows.filter(row=>choices.some(choice=>choice.file===row.file));
  const summary={success:choices.length,failed:failures.length,failures};
  ready=prepared.status==='ready_for_publish'&&choices.length>0;
  progress(`准备完成：成功 ${summary.success}，跳过 ${summary.failed} 条。${ready?'请核对后确认发布。':''}`);
  return {status:ready?'ready':prepared.status,choices:choices.map(({file,caption,product_name,product_id,products,topic_title})=>({file,caption,product_name,product_id,products,topic_title})),summary};
 }
 async function publish(){
  if(!ready||!choices||!activeRows?.length||submitting)throw Error('请先完成上传、填写和整批核验');
  const confirm=await dialog.showMessageBox(win,{type:'question',buttons:['取消','确认发布到淘宝'],defaultId:0,cancelId:0,message:`确认将 ${choices.length} 条视频发布到当前淘宝店铺？`,detail:'请核对淘宝窗口中的店铺账号、视频内容、商品关联、文案与话题。发布后不能通过工具箱撤回。'});
  if(confirm.response!==1)return null;
  const state=await journal();const current=await scanFolder(batch.folder,state.records);assertRunnable(current.rows);
  const currentActive=current.rows.filter(row=>activeRows.some(active=>active.file===row.file));
  if(JSON.stringify(currentActive.map(x=>[x.file,x.fingerprint]))!==JSON.stringify(activeRows.map(x=>[x.file,x.fingerprint])))throw Error('发布前视频文件发生变化，请重新选择并核验');
  ready=false;
  submitting=true;
  let staged=false,notClicked=false;
  try{
   progress('正在核对已确认的整批视频…');
   const submission=await finalizeBatch(page,choices,{publish:true,beforeClick:async()=>{
    await armPublicationResult(page);
    // Persist intent before attempting the click so an uncertain submission cannot be retried.
    const at=new Date().toISOString();
    for(const row of activeRows)state.records[row.fingerprint]={file:row.file,status:'submitted',at};
    await writeState(stateFile,state);
    staged=true;
   }});
   if(!submission.clicked){
    notClicked=true;
    if(staged){
     for(const row of activeRows)delete state.records[row.fingerprint];
     try{await writeState(stateFile,state);}
     catch(cause){throw Error('本批未提交，但无法清除本机预提交记录，请检查存储后再试。',{cause});}
    }
    const firstFailure=submission.failed[0];
    const detail=firstFailure
     ?`${firstFailure.file} 未通过核验：${firstFailure.error}。`
     :'千牛的批次或发布按钮状态已变化。';
    return {status:'blocked',message:`本批未提交。${detail}请重新核验后再确认发布。`};
   }
   progress('已提交整批视频，正在等待淘宝回执；请保持浏览器打开…');
   const result=await waitPublicationResult(page,choices);
   for(const row of activeRows)state.records[row.fingerprint].status=result.status;
   if(result.status==='published')state.captions.push(...choices.map(c=>c.caption));
   await writeState(stateFile,state);progress(result.message);return result;
  }catch(error){
   if(!staged||notClicked)throw error;
   for(const row of activeRows)state.records[row.fingerprint].status='unknown';await writeState(stateFile,state);
   throw Error('发布结果待核实，已锁定本批次，请到淘宝作品管理检查。'+error.message);
  }finally{submitting=false;}
 }
 async function history(){const state=await journal();return Object.values(state.records).sort((a,b)=>b.at.localeCompare(a.at));}
 return {settings,saveKey,getModelKey:apiKey,login,choose,prepare,publish,history,cleanup:async()=>{if(context){await loginState?.flush();await context.close();}}};
}
module.exports={createTaobaoTool,browserPath};
