const search = document.getElementById('search');
const resetFilters = document.getElementById('reset-filters');
const peopleNav = document.getElementById('people-nav');
const normalizeSearch = value => value.normalize('NFKC').trim().toLowerCase();
const projects = new Map();
const projectGroups = [...document.querySelectorAll('.project-group')].map(group => {
 const person = group.dataset.person;
 const owner = group.querySelector('h2').textContent;
 const entries = [...group.querySelectorAll('.project-link')].map(button => {
  const project = {
   name: button.querySelector('.project-title').textContent,
   owner,
   person,
   row: button.closest('li'),
   keywords: normalizeSearch(`${owner} ${button.textContent} ${button.dataset.keywords}`),
  };
  projects.set(button.dataset.view, project);
  return project;
 });
 const nav = document.createElement('button');
 nav.type = 'button';
 nav.className = 'person-link';
 nav.dataset.view = 'home';
 nav.dataset.person = person;
 const count = document.createElement('span');
 count.className = 'nav-count';
 count.setAttribute('aria-hidden', 'true');
 count.textContent = entries.length;
 nav.append(group.querySelector('.person-avatar').cloneNode(true), owner, count);
 peopleNav.append(nav);
 return {group, person, entries, count: group.querySelector('.person-count')};
});
document.querySelector('.overview-link .nav-count').textContent = projects.size;
const views = ['home', ...projects.keys(), 'ops'];
const navButtons = [...document.querySelectorAll('aside [data-view]')];
let selectedPerson = 'all';

function filterProjects() {
 const query = normalizeSearch(search.value);
 const terms = query.split(/\s+/).filter(Boolean);
 let visible = 0;
 for (const {group, person, entries, count} of projectGroups) {
  const isSelected = selectedPerson === 'all' || selectedPerson === person;
  group.classList.toggle('person-selected', selectedPerson === person);
  let matches = 0;
  for (const project of entries) {
   const show = isSelected && terms.every(term => project.keywords.includes(term));
   project.row.hidden = !show;
   if (show) matches++;
  }
  group.hidden = matches === 0;
  count.textContent = `${matches} 项`;
  visible += matches;
 }
 resetFilters.hidden = !query;
 document.getElementById('empty').hidden = visible > 0;
 document.getElementById('result-count').textContent = `共 ${visible} 个项目`;
}
search.addEventListener('input', filterProjects);
resetFilters.addEventListener('click', () => {
 search.value = '';
 filterProjects();
 search.focus();
});
filterProjects();

const stockSection=document.createElement('section');
stockSection.id='taobao-stock';stockSection.hidden=true;
stockSection.innerHTML='<h1>自动库存填写（三公）</h1><p>中古Remake商店 · 按 Excel 二店名称和 SKU 商家编码同步库存</p><div class="toolbar"><button id="taobao-stock-login" data-job>打开二店登录</button><button id="taobao-stock-verify-login" data-job>检查登录</button><button id="taobao-stock-choose" data-job>选择库存 Excel</button><button id="taobao-stock-start" data-job>开始填写库存</button><button id="taobao-stock-resume" data-job>继续未完成任务</button><button id="taobao-stock-report" data-job>查看简洁报告</button></div><p id="taobao-stock-book">尚未选择库存表</p><p id="taobao-stock-progress" role="status" aria-live="polite">登录和任务记录保存在本机。任务中断后可继续处理。</p>';
document.querySelector('main').insertBefore(stockSection,document.querySelector('main .status'));
document.addEventListener('click',event=>{
 const button=event.target.closest('button[data-view]');
 if(!button)return;
 const name=button.dataset.view;
 const project=projects.get(name);
 if(name==='home'){
  selectedPerson=button.dataset.person||'all';
  filterProjects();
 }
 for(const id of views)document.getElementById(id).hidden=id!==name;
 document.getElementById('crumb').textContent=project?`${project.owner} / ${project.name}`:name==='ops'?'本机诊断':'项目总览';
 const person=name==='home'?selectedPerson:project?.person;
 for(const nav of navButtons){
  const active=person?nav.dataset.person===person:nav.dataset.view===name;
  nav.classList.toggle('active',active);
  if(active)nav.setAttribute('aria-current',project?'location':'page');else nav.removeAttribute('aria-current');
 }
 window.scrollTo(0,0);
 openToolName=name;
 refreshPending=true;
 refreshToolWhenIdle();
 if(name==='ops') diagnostics.open(button.dataset.focus);
 const control=document.getElementById(button.dataset.focus);
 if(control&&!control.disabled){for(let d=control.closest('details');d;d=d.parentElement?.closest('details'))d.open=true;control.focus();}
 else if(button.closest('[hidden]')){
  const heading=document.getElementById(name).querySelector('h1');
  heading.tabIndex=-1;
  heading.focus({preventScroll:true});
 }
});
const checkButton=document.getElementById('check-update');
const downloadButton=document.getElementById('download-update');
const installButton=document.getElementById('install-update');
const cancelUpdateButton=document.getElementById('cancel-update');
const updateStatus=document.getElementById('update-status');
let updateNotesVersion=null;
const updateSize=value=>value<1024?value+' B':value<1024*1024?(value/1024).toFixed(1)+' KB':(value/1024/1024).toFixed(1)+' MB';
function updateDetail(r){
 if(r.phase==='compare'||r.phase==='assemble'||r.phase==='warmup'){
  return r.count?r.completed+' / '+r.count+' 个文件':'';
 }
 if(r.phase==='cache')return r.count?r.completed+' / '+r.count+' 个数据块':'';
 if(r.phase==='manifest')return updateSize(r.completed)+' / '+updateSize(r.count);
 if(r.phase==='verify')return '';
 const total=r.mode==='delta'?r.total:r.total??r.size;
 if(!Number.isFinite(total))return '';
 if(r.mode==='delta'&&total===0)return '已复用本机数据';
 return updateSize(r.status==='downloading'?r.bytes:total)+' / '+updateSize(total);
}
window.desktop?.getVersion().then(v=>document.getElementById('app-version').textContent='v'+v+' · 桌面版').catch(()=>{});
const updateDialog=document.getElementById('update-dialog');
document.getElementById('close-update').addEventListener('click',()=>updateDialog.close());
function renderUpdate(r){
 diagnostics?.renderUpdate(r);
 const messages={idle:'点击检查更新获取新版。',checking:'正在检查更新…',current:'当前已是最新版本（v'+r.current+'）。',available:r.message||'发现新版本 v'+r.latest+'，可直接下载更新。',unsupported:r.message||'当前系统或芯片的安装包尚未发布。',error:r.message,downloading:r.message||'正在下载 v'+r.latest+'，可以关闭此窗口继续工作。',preparing:r.message,downloaded:r.message||'新版已准备好，可重启更新。',installing:r.message||'正在准备更新…'};
 updateStatus.textContent=messages[r.status]||'请重新检查更新。';
 const notes=document.getElementById('update-notes'),notesDetails=document.getElementById('update-notes-details');
 notes.textContent=r.notes||'';notesDetails.hidden=!r.notes;
 if(updateNotesVersion!==r.latest){notesDetails.open=false;updateNotesVersion=r.latest;}
 const progressVisible=['downloading','preparing','downloaded','installing'].includes(r.status);
 document.getElementById('update-download-progress').hidden=!progressVisible;
 const incremental=r.mode==='delta'&&['downloading','preparing'].includes(r.status);
 const indeterminate=r.status==='preparing'&&!incremental;
 const percent=Math.min(100,Math.max(0,Number(r.percent)||0));
 const bar=document.getElementById('update-progress-bar');
 if(indeterminate)bar.removeAttribute('value');else bar.value=percent;
 document.getElementById('update-percent').textContent=indeterminate?'':percent+'%';
 const labels={preparing:'正在准备新版',downloaded:'更新已就绪',installing:'正在重启'};
 document.getElementById('update-progress-label').textContent=incremental?'增量更新总进度':labels[r.status]||'下载进度';
 const route=r.network==='system-proxy'?'系统代理':r.network==='direct'?'直连':'';
 const comparison=r.mode==='delta'&&r.fullSize&&Number.isFinite(r.total)?'完整包 '+updateSize(r.fullSize):'';
 const transfer=!incremental||r.phase==='transfer'||r.phase==='manifest';
 document.getElementById('update-transfer-detail').textContent=[updateDetail(r),transfer&&comparison,transfer&&route].filter(Boolean).join(' · ');
 downloadButton.hidden=r.status!=='available';downloadButton.disabled=false;
 installButton.hidden=r.status!=='downloaded';installButton.disabled=false;
 cancelUpdateButton.hidden=!['downloading','preparing'].includes(r.status);
 cancelUpdateButton.textContent=r.status==='preparing'?'取消准备':'取消下载';
 const sidebar={available:'发现新版 v'+r.latest,downloaded:'更新已就绪',preparing:'正在准备新版',downloading:'下载中 '+percent+'%'};
 checkButton.textContent=incremental?'增量更新 '+percent+'%':sidebar[r.status]||'检查更新';
}
window.desktop?.onUpdate?.(renderUpdate);
checkButton.addEventListener('click',async()=>{
 document.getElementById('update-notes-details').open=false;updateDialog.showModal();checkButton.disabled=true;
 try{if(!window.desktop)throw Error('请在桌面软件中检查更新。');renderUpdate(await window.desktop.checkUpdate());}
 catch(e){updateStatus.textContent=e.message;}
 finally{checkButton.disabled=false;}
});
downloadButton.addEventListener('click',async()=>{downloadButton.disabled=true;try{renderUpdate(await window.desktop.downloadUpdate());}catch(e){updateStatus.textContent=e.message;downloadButton.disabled=false;}});
cancelUpdateButton.addEventListener('click',()=>window.desktop.cancelUpdate().catch(e=>{updateStatus.textContent=e.message;}));
installButton.addEventListener('click',async()=>{installButton.disabled=true;try{renderUpdate(await window.desktop.installUpdate());}catch(e){updateStatus.textContent=e.message.replace(/^Error invoking remote method 'install-update': Error: /,'');}finally{installButton.disabled=false;}});

let hasSycmBook=false,hasSycmResult=false;
let hasTaobaoFolder=false,taobaoReady=false;
let independentReminder=false,trafficReady=false;
let soutuDirectory=false;
let soutuReview;
let soutuStyles=[];
let soutuPublishBlock='';
let hasReturnRateResult=false;
let erpOrder=[],erpDraft=[],erpDrag=null;
let erpRules=null,erpRulesReady=false,erpSchedule=null,erpStopping=false;
let busy=false,currentTask=null,localTool=null,hasBook=false,hasPrices=false,hasFillablePrices=false,hasReport=false,hasMonthlyBook=false,hasMonthlyPreview=false,hasMonthlyReport=false,canSaveMonthly=false,hasStockBook=false;
const statusFor=tool=>document.getElementById(tool+'-progress');
function renderTaobaoTaskHint(locked){
 const hint=document.getElementById('taobao-task-hint');
 const action=currentTask?.action;
 const name=projects.get(currentTask?.tool||localTool)?.name;
 const label={
  'erp-stock-rules-scheduled':'定时上传',
  'taobao-reminders-scheduled':'定时巡检',
 }[action]||document.getElementById(action)?.textContent.trim();
 const waiting={
  'taobao-choose':'正在等待选择视频目录。请完成或关闭目录选择窗口。',
  'taobao-publish':'正在确认或提交发布，请查看工具箱弹窗或千牛窗口。',
 }[action];
 const message=locked?(waiting||`${name?'「'+name+'」':'工具箱'}正在执行${label?'「'+label+'」':'任务'}，完成后可继续。`):'';
 if(hint.textContent!==message)hint.textContent=message;
 hint.hidden=!locked;
}
function refreshActions(){
 const locked=busy||Boolean(currentTask);
 for(const button of document.querySelectorAll('[data-job]'))button.disabled=locked;
 renderTaobaoTaskHint(locked);
 refreshSoutuActions();
 refreshErpRulesActions(locked);
 for(const [id,ready] of [
  ['return-rate-reveal',hasReturnRateResult],
  ['taobao-reminders-traffic-reveal',trafficReady],['taobao-reminders-traffic-apply',trafficReady],
  ['taobao-reminders-enabled',!independentReminder],['sycm-start',hasSycmBook],['sycm-results',true],
  ['taobao-prepare',hasTaobaoFolder],['taobao-publish',taobaoReady],
  ['price-query',hasBook],['price-save',hasFillablePrices],['price-export',hasPrices],
  ['report-export',hasReport],['taobao-stock-start',hasStockBook],['monthly-preview',hasMonthlyBook],
  ['monthly-save',canSaveMonthly],['monthly-export',hasMonthlyPreview],['monthly-reports',hasMonthlyReport],
 ])document.getElementById(id).disabled=locked||!ready;
}
async function call(action,...args){if(!window.desktop?.business)throw Error('请在新版桌面程序中使用此功能');const r=await window.desktop.business(action,...args);if(!r.ok)throw Error(r.error);return r.data;}
async function run(tool,fn){
 if(busy||currentTask)return;
 busy=true;
 localTool=tool;
 diagnostics.setJob(currentTask||{tool});
 refreshActions();
 try{await fn();}
 catch(error){statusFor(tool).textContent=error.message;}
 finally{
  busy=false;
  localTool=null;
  renderTask(currentTask);
  syncTaskState();
 }
}
function table(target,headers,rows,totals){const root=document.getElementById(target);root.replaceChildren();const t=document.createElement('table'),head=document.createElement('thead'),tr=document.createElement('tr');headers.forEach(x=>{const th=document.createElement('th');th.textContent=x;tr.append(th);});head.append(tr);t.append(head);const body=document.createElement('tbody');for(const row of rows){const r=document.createElement('tr');for(const value of row){const cell=document.createElement('td');cell.textContent=value??'';r.append(cell);}body.append(r);}t.append(body);if(totals){const foot=document.createElement('tfoot'),r=document.createElement('tr');totals.forEach((value,i)=>{const cell=document.createElement(i===0?'th':'td');if(i===0)cell.scope='row';cell.textContent=value;r.append(cell);});foot.append(r);t.append(foot);}root.append(t);}
window.desktop?.onProgress(({ tool, message, batch }) => {
  if(tool==='erp-stock-rules'&&batch?.schedule){renderErpSchedule(batch.schedule);return;}
  if(tool==='erp-stock-rules'&&batch?.ruleBatch)renderErpRuleProgress(batch.ruleBatch);
  diagnostics?.setProgress(tool,message);
  if(tool==='taobao-reminders' && currentTask?.action?.startsWith('taobao-reminders-traffic-')){
   const box=reminderField('traffic-result');
   box.hidden=false;
   box.textContent=message;
   return;
  }
  if (tool === 'return-rate' && batch) renderReturnRateProgress(batch);
  if (tool === 'taobao-soutu' && batch) renderSoutuBatch(batch, message);
  else if (tool !== 'taobao-soutu' || soutuField('batch').hidden) statusFor(tool).textContent = message;
  if (tool === 'sycm' || tool === 'taobao-soutu') {
    const log = document.getElementById(tool + '-log');
    if (tool === 'taobao-soutu') soutuField('run-log').hidden = false;
    log.textContent = (log.textContent + message + '\n').slice(-30000);
    log.scrollTop = log.scrollHeight;
  }
});
for(const button of document.querySelectorAll('[data-login]'))button.addEventListener('click',async()=>{const tool=button.dataset.login;try{await call('login',tool);statusFor(tool).textContent='请在登录窗口完成登录，返回后点击查询。';}catch(e){statusFor(tool).textContent=e.message;}finally{}});
document.getElementById('choose').addEventListener('click',()=>run('price',async()=>{const b=await call('choose');if(!b)return;hasBook=true;hasPrices=false;hasFillablePrices=false;document.getElementById('book').textContent=`${b.name} · ${b.sheet} · ${b.rows} 行`;document.getElementById('price-results').replaceChildren();statusFor('price').textContent=`文件已读取：待补价格 ${b.pending} 行，已有内容或公式 ${b.skipped} 行将跳过。`;}));
document.getElementById('price-query').addEventListener('click',()=>run('price',async()=>{hasPrices=false;hasFillablePrices=false;document.getElementById('price-results').replaceChildren();statusFor('price').textContent='开始查询空白价格…';const rows=await call('price-query');hasPrices=true;table('price-results',['行','货号','商品名称','原价格','淘宝价格','状态','说明'],rows.map(r=>[r.row,r.code,r.name,r.original,r.price,r.status,r.reason]));const n=rows.filter(r=>r.status==='待填入').length,skipped=rows.filter(r=>['已有价格','公式保留'].includes(r.status)).length;hasFillablePrices=n>0;statusFor('price').textContent=`核对完成：跳过 ${skipped} 行，${n} 行可补价格，${rows.length-skipped-n} 行待核对。${n?'请核对结果后确认填入。':''}`;}));
document.getElementById('price-save').addEventListener('click',()=>run('price',async()=>{const r=await call('price-save');if(r){hasPrices=false;hasFillablePrices=false;statusFor('price').textContent=`已填入 ${r.count} 行空白价格并回读验证。备份：${r.backup}`;document.getElementById('price-results').replaceChildren();}}));
for(const tool of ['price','report'])document.getElementById(tool+'-export').addEventListener('click',()=>run(tool,async()=>{const file=await call(tool+'-export');if(file)statusFor(tool).textContent='已导出：'+file;}));
const now=new Date(),month=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;document.getElementById('start').value=now.getFullYear()+'-01';document.getElementById('end').value=month;
document.getElementById('report-query').addEventListener('click',()=>run('report',async()=>{hasReport=false;document.getElementById('report-results').replaceChildren();statusFor('report').textContent='开始查询…';const r=await call('report-query',document.getElementById('start').value,document.getElementById('end').value);hasReport=true;table('report-results',['月份','订单买家已付金额','退款金额'],r.monthly.map(x=>[x.month,x.order_pay_amount,x.snapshot_refund_money]),['合计',r.totals.order_pay_amount,r.totals.snapshot_refund_money]);if (r.unassignedRefunds?.length) {
 const warning = document.createElement('p');
 warning.textContent = `待核对：${r.unassignedRefunds.length} 笔退款合计 ${r.unassignedRefundAmount} 元缺少有效付款时间，尚未计入月度汇总。导出表格包含待核对工单明细。`;
 warning.style.color = '#b45309';
 document.getElementById('report-results').prepend(warning);
}
statusFor('report').textContent=`${r.shops} 家店铺、${r.monthly.length} 个月，${r.unassignedRefunds?.length ? '采集完成，存在待核对退款' : '金额核对通过'}。查询时间：${new Date(r.queriedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}`;}));
refreshActions();

const returnRateField = name => document.getElementById(`return-rate-${name}`);

function erpRuleField(name){return document.getElementById('erp-stock-rules-'+name);}
function renderErpRuleProgress({action,total,done,phase}){
 const bar=erpRuleField('batch-bar');
 bar.max=total;
 bar.value=done;
 erpRuleField('batch-label').textContent=action==='preview'?'预检进度':'上传进度';
 erpRuleField('batch-count').textContent=`${action==='preview'?'已核对':'快麦已受理'} ${done} / ${total} 条`;
 erpRuleField('batch').dataset.phase=phase;
 erpRuleField('batch').hidden=false;
 erpRuleField('retry-cancel').hidden=phase!=='waiting';
}
function checkedErpRules(){return [...erpOrder];}
function erpTiming(){
 const strategy=erpRuleField('strategy').value;
 return strategy==='interval'?erpRuleField('gap-count').value:strategy;
}
function saveErpOrder(){
 const ranks=new Map(erpOrder.map((number,index)=>[number,index+1]));
 for(const input of erpRuleField('table').querySelectorAll('input')){
  input.nextElementSibling.textContent=ranks.get(Number(input.value))||'';
 }
 if(erpRulesReady)call('erp-stock-rules-selection-save',checkedErpRules()).catch(error=>{
  erpRuleField('progress').textContent='本次勾选或排序未能保存。'+error.message;
 });
}
const erpQueue=erpRuleField('queue');
const erpQueueView=erpQueue.parentElement;
const erpOrderDialog=erpRuleField('order');
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');

function slideErpRow(row,shift){
 if(shift&&!reducedMotion.matches)row.animate({transform:['translateY('+shift+'px)','none']},{duration:150,easing:'ease-out'});
}

// Unlike scrollIntoView, layout offsets are not skewed by a slide that is still running.
function revealErpRow(row){
 const lowest=row.offsetTop+row.offsetHeight-erpQueueView.clientHeight;
 erpQueueView.scrollTop=Math.min(row.offsetTop-erpQueue.offsetTop,Math.max(lowest,erpQueueView.scrollTop));
}

function moveErpRule(from,to){
 if(to<0||to>=erpDraft.length||from===to)return;
 const rows=[...erpQueue.children];
 const tops=rows.map(row=>row.offsetTop);
 erpDraft.splice(to,0,...erpDraft.splice(from,1));
 erpQueue.insertBefore(rows[from],rows[to+(from<to?1:0)]||null);
 Array.from(erpQueue.children).forEach((row,i)=>row.querySelector('strong').textContent=i+1);
 rows.forEach((row,i)=>{if(row!==erpDrag?.row)slideErpRow(row,tops[i]-row.offsetTop);});
}

function positionErpDrag(){
 const drag=erpDrag;
 const view=erpQueueView.getBoundingClientRect();
 const top=view.top+erpQueue.offsetTop,bottom=view.bottom;
 const card=Math.max(top,Math.min(bottom-drag.height,drag.y-drag.offset));
 // The row lands where its card covers most, measured on the list without that row so the target cannot flicker.
 let to=0,rest=card-erpQueue.getBoundingClientRect().top;
 for(const row of erpQueue.children){
  if(row===drag.row)continue;
  if(rest<=row.offsetHeight/2)break;
  rest-=row.offsetHeight;
  to++;
 }
 moveErpRule(erpDraft.indexOf(drag.number),to);
 drag.ghost.style.top=card+'px';
 drag.ghost.querySelector('strong').textContent=to+1;
 // Scroll only the way the pointer has travelled, so picking up a row beside an edge keeps the list still.
 const edge=40,y=Math.min(bottom,Math.max(top,drag.y));
 const speed=drag.y>drag.from?Math.max(0,y-bottom+edge):drag.y<drag.from?-Math.max(0,top+edge-y):0;
 if(speed&&!drag.frame){
  drag.frame=requestAnimationFrame(()=>{
   drag.frame=0;
   erpQueueView.scrollTop+=Math.sign(speed)*Math.ceil(Math.abs(speed)/3);
  });
 }
}

function finishErpDrag(commit){
 if(!erpDrag)return;
 const drag=erpDrag;
 const dropped=drag.ghost.getBoundingClientRect().top;
 erpDrag=null;
 cancelAnimationFrame(drag.frame);
 drag.ghost.remove();
 drag.row.classList.remove('is-moving');
 if(!commit)moveErpRule(erpDraft.indexOf(drag.number),drag.start);
 if(erpQueue.hasPointerCapture(drag.id))erpQueue.releasePointerCapture(drag.id);
 revealErpRow(drag.row);
 if(commit)slideErpRow(drag.row,dropped-drag.row.getBoundingClientRect().top);
 drag.row.querySelector('.rule-grip').focus({preventScroll:true});
}

erpQueue.onpointerdown=event=>{
 // Touch drags by the grip only, leaving the rest of the row free to scroll the list.
 const row=event.target.closest(event.pointerType==='touch'?'.rule-grip':'li')?.closest('li');
 if(!row||erpDrag||event.button!==0||!event.isPrimary)return;
 event.preventDefault();
 const number=Number(row.querySelector('.rule-grip').value);
 revealErpRow(row);
 const rect=row.getBoundingClientRect();
 const ghost=row.cloneNode(true);
 ghost.classList.add('rule-ghost');
 ghost.setAttribute('aria-hidden','true');
 ghost.inert=true;
 ghost.style.left=rect.left+'px';
 ghost.style.width=rect.width+'px';
 erpOrderDialog.append(ghost);
 row.classList.add('is-moving');
 // Capture on the list so moving the row between siblings does not end the gesture.
 erpQueue.setPointerCapture(event.pointerId);
 erpDrag={row,ghost,number,start:erpDraft.indexOf(number),id:event.pointerId,
  y:event.clientY,from:event.clientY,offset:event.clientY-rect.top,height:rect.height,frame:0};
 positionErpDrag();
};
erpQueue.onpointermove=event=>{
 if(erpDrag?.id!==event.pointerId)return;
 erpDrag.y=event.clientY;
 positionErpDrag();
};
erpQueueView.onscroll=()=>{
 if(erpDrag)positionErpDrag();
};
erpQueue.onpointerup=event=>{
 if(erpDrag?.id===event.pointerId)finishErpDrag(true);
};
erpQueue.onlostpointercapture=erpQueue.onpointercancel=event=>{
 if(erpDrag?.id===event.pointerId)finishErpDrag(false);
};
erpOrderDialog.oncancel=event=>{
 if(erpDrag){event.preventDefault();finishErpDrag(false);}
};
erpOrderDialog.onclose=()=>finishErpDrag(false);

function showErpQueue(){
 erpQueue.replaceChildren();
 erpRuleField('order-count').textContent=erpDraft.length+' 条规则';
 for(const [index,number] of erpDraft.entries()){
  const rule=erpRules[number-1];
  const row=document.createElement('li');
  const rank=document.createElement('strong');
  rank.textContent=index+1;
  const name=document.createElement('span');
  name.textContent=rule.name;
  const code=document.createElement('span');
  code.textContent=number;
  code.setAttribute('aria-label','编号 '+number);
  const priority=document.createElement('span');
  priority.textContent=rule.priority;
  priority.setAttribute('aria-label','优先级 '+rule.priority);
  const grip=document.createElement('button');
  grip.type='button';
  grip.className='rule-grip';
  grip.value=number;
  grip.setAttribute('aria-label','拖动排序规则 '+number+'，'+rule.name);
  grip.setAttribute('aria-keyshortcuts','ArrowUp ArrowDown');
  grip.title='按住上下拖动，也可使用 ↑ ↓ 键';
  grip.onkeydown=event=>{
   if(erpDrag||!['ArrowUp','ArrowDown'].includes(event.key))return;
   event.preventDefault();
   const from=erpDraft.indexOf(number);
   moveErpRule(from,from+(event.key==='ArrowUp'?-1:1));
   grip.focus({preventScroll:true});
   revealErpRow(row);
  };
  row.append(rank,name,code,priority,grip);
  erpQueue.append(row);
 }
}
erpRuleField('sort').onclick=()=>{
 erpDraft=checkedErpRules();
 showErpQueue();
 erpOrderDialog.showModal();
 erpQueueView.scrollTop=0;
};
erpRuleField('discard').onclick=()=>erpRuleField('order').close();
erpRuleField('apply').onclick=()=>{
 erpOrder=erpDraft;
 saveErpOrder();
 erpRuleField('order').close();
};
erpRuleField('strategy').onchange=refreshActions;
function filterErpRules(){
 const filter=erpRuleField('filter');
 filter.hidden=!erpRules?.length;
 if(filter.hidden)return;
 const query=erpRuleField('search').value.trim().normalize('NFKC').toLowerCase();
 let matches=0,selected=0,hiddenSelected=0;
 const rows=erpRuleField('table').querySelectorAll('tbody tr');
 for(const [index,rule] of erpRules.entries()){
  const row=rows[index];
  const match=String(rule.number)===query||rule.name.normalize('NFKC').toLowerCase().includes(query);
  row.hidden=!match;
  if(match)matches++;
  if(row.querySelector('input').checked){
   selected++;
   if(!match)hiddenSelected++;
  }
 }
 const prefix=matches?'显示 '+matches+' / '+erpRules.length+' 条':'没有匹配的规则';
 erpRuleField('count').textContent=prefix+' · 已选 '+selected+' 条'+(hiddenSelected?'（其中 '+hiddenSelected+' 条在筛选外）':'');
}
function refreshErpRulesActions(locked){
 const count=checkedErpRules().length;
 const gap=erpRuleField('gap-count');
 const waiting=erpSchedule?.state==='pending';
 const once=erpSchedule?.mode==='once'&&['pending','running','stopping'].includes(erpSchedule.state);
 const active=['pending','running','stopping'].includes(erpSchedule?.state);
 const tracking=active&&(erpSchedule.byProgress||erpSchedule.adaptive);
 erpRuleField('strategy').disabled=locked||active;
 erpRuleField('sort').disabled=locked||!erpRulesReady||count<2||active;
 erpRuleField('list').disabled=locked||tracking;
 const adaptive=erpTiming()==='adaptive';
 const byProgress=erpTiming()==='progress';
 erpRuleField('gap').hidden=byProgress||adaptive;
 const validGap=byProgress||adaptive||/^\d+$/.test(gap.value)&&gap.validity.valid;
 erpRuleField('schedule-save').hidden=once||tracking;
 const resume=erpRuleField('schedule-resume');
 resume.hidden=!erpSchedule?.canResume;
 resume.textContent=erpSchedule?.recovery?'从本条继续上传':'继续跟进原任务';
 resume.disabled=locked||!erpRulesReady;
 erpRuleField('timing-hint').textContent=adaptive?
   '按顺序填补空位，最多同时处理 5 条。快麦忙时自动降低并行数，5 分钟后重试当前规则。':byProgress?
   '首条立即上传，每 5 秒查询快麦任务进度，达到 80% 后继续下一条。循环时按相同顺序从头开始。':(once?'本次只执行一轮。':
   '启用循环后立即上传第一条，最后一条之后按相同间隔回到第一条。')+
   '请保持电脑唤醒、工具箱运行及快麦登录。';
 erpRuleField('preview').disabled=locked||tracking||!erpRulesReady||!count;
 erpRuleField('upload').disabled=locked||waiting||!erpRulesReady||!count||!validGap;
 erpRuleField('upload').textContent=count?`上传所选库存（${count} 条）`:'上传所选库存';
 erpRuleField('reveal').disabled=locked||!erpRules;
 erpRuleField('schedule-save').disabled=locked||!erpRulesReady||!count||!validGap;
 erpRuleField('schedule-interval').disabled=locked||!waiting||!validGap||Number(gap.value)===erpSchedule.minutes;
 erpRuleField('schedule-cancel').disabled=erpStopping||!['pending','running'].includes(erpSchedule?.state);
 for(const input of erpRuleField('table').querySelectorAll('input')){
  input.disabled=locked||tracking||!erpRulesReady||input.dataset.manual!=='启用';
 }
}
function renderErpSchedule(schedule){
 const previous=erpSchedule;
 if(schedule?.canResume && !previous?.canResume)erpRulesReady=false;
 erpSchedule=schedule;
 const status=erpRuleField('schedule-status');
 const list=erpRuleField('schedule-rules');
 status.hidden=!schedule;
 list.replaceChildren();
 erpRuleField('details').hidden=!schedule?.rules?.length;
 const waiting=schedule?.state==='pending';
 erpRuleField('schedule-cancel').hidden=!['pending','running'].includes(schedule?.state);
 erpRuleField('schedule-interval').hidden=!waiting||schedule.byProgress||schedule.adaptive;
 erpRuleField('schedule-save').textContent=waiting?'替换循环规则':'启用循环上传';
 erpRuleField('schedule-cancel').textContent=schedule?.mode==='once'?'停止上传':'停止循环';
 if(schedule){
  if(['pending','running','stopping'].includes(schedule.state)){
   erpRuleField('strategy').value=schedule.adaptive?'adaptive':schedule.byProgress?'progress':'interval';
  }
  if(schedule.minutes&&schedule.minutes!==previous?.minutes){
   erpRuleField('gap-count').value=String(schedule.minutes);
  }
  const index=schedule.index??0;
  const target=schedule.rules?.[index];
  const tracking=waiting&&schedule.percent!=null;
  const starting=waiting&&!schedule.capacity?.waiting&&!index&&!schedule.retry&&!schedule.recovery&&!tracking;
  const label={pending:schedule.capacity?.waiting?'等待空位':schedule.retry||schedule.recovery?'等待重试':starting?(schedule.round?'等待下一轮':'等待开始'):'等待下一条',running:'执行中',
   stopping:'即将停止',review:'请核对结果',completed:'已完成',cancelled:'已停止',invalid:'循环记录异常'}[schedule.state];
  const clock=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',
   day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const next=waiting&&(schedule.loginRecheck||schedule.readRetry)?'下次重查（北京时间）'+clock.format(schedule.nextAt):
    waiting&&!tracking?'下次北京时间 '+clock.format(schedule.nextAt):'';
  const round=schedule.round&&schedule.mode!=='once'?'第 '+(schedule.round.number+(starting?1:0))+' 轮':'';
  const current=target&&(waiting||schedule.state==='running'||schedule.state==='review')?(waiting&&!tracking&&!schedule.retry?'下一条 ':'当前 ')+target.number+' · '+target.name:'';
  const gap=schedule.adaptive?'自适应 · 最近占用 '+schedule.capacity.used+' 条 · 当前上限 '+schedule.capacity.limit+' 条':schedule.byProgress?'进度达 80% 继续':schedule.minutes?'每 '+schedule.minutes+' 分钟一条':'';
  const paused=schedule.state==='review'&&schedule.percent!=null?'最后进度 '+schedule.percent+'%':'';
  const resumeHint=schedule.canResume?(schedule.recovery?'请读取规则核对账号，再点「从本条继续上传」。':'请先读取规则，再点击「继续跟进原任务」。'):'';
  status.textContent=[gap,tracking?'任务中心 '+schedule.percent+'%':label,round,current,paused,next,schedule.message,resumeHint].filter(Boolean).join(' · ');
  const results=new Map((schedule.results||[]).map(row=>[row.number,
    row.status==='确认框超时，未提交，本轮跳过' && row.linkIssues?.length
      ? row.status+'（'+row.linkIssues.join(' → ')+'）' : row.status]));
  const summary=erpRuleField('details').querySelector('summary');
  summary.textContent=schedule.resultRound?'第 '+schedule.resultRound.number+' 轮受理记录（北京时间 '+clock.format(schedule.resultRound.finishedAt)+'）':
   results.size?'旧版保存的结果（未记录轮次和时间）':'查看任务规则';
  if(schedule.rules?.length){
   const active=schedule.state==='running'||schedule.state==='stopping';
   const done=active?index:[...results.values()].filter(value=>value==='快麦已受理').length;
   const phase=(schedule.retry||schedule.recovery)&&waiting?'waiting':schedule.state==='review'?'stopped':schedule.state;
   renderErpRuleProgress({action:'upload',total:schedule.rules.length,done,phase});
   erpRuleField('batch-label').textContent=starting&&results.size?'上一轮上传进度':'上传进度';
   if(tracking){
    erpRuleField('batch-label').textContent='快麦任务进度 · '+(index+1)+' / '+schedule.rules.length+' 条';
    erpRuleField('batch-count').textContent=schedule.percent+'%';
    erpRuleField('batch-bar').max=100;
    erpRuleField('batch-bar').value=schedule.percent;
   }
   for(const row of schedule.results||[]){
    if(row.percent!=null)results.set(row.number,row.status+' · '+row.percent+'%');
   }
   if(!active)erpRuleField('progress').textContent='';
   if(erpRules){
    const matches=schedule.rules.every(rule=>{
     const item=erpRules[rule.number-1];
     return item&&item.name===rule.name&&item.created_at===rule.created_at&&String(item.priority)===String(rule.priority);
    });
    if(matches){
     const rows=erpRuleField('table').querySelectorAll('tbody tr');
     for(const rule of erpRules){
      rule.result=active&&schedule.resultRound?.number!==schedule.round?.number?'':results.get(rule.number)||'';
      if(rows[rule.number-1])rows[rule.number-1].lastElementChild.textContent=rule.result;
     }
    }
   }
  }
  for(const rule of schedule.rules||[]){
   const row=document.createElement('li');
   row.textContent=[`${rule.name}（优先级 ${rule.priority} · ${rule.created_at}）`,results.get(rule.number)].filter(Boolean).join(' · ');
   list.append(row);
  }
 }
 refreshActions();
}
async function loadErpSchedule(){
 try{renderErpSchedule(await call('erp-stock-rules-schedule-status'));}
 catch(error){erpRuleField('schedule-status').hidden=false;erpRuleField('schedule-status').textContent=error.message;}
}
function renderErpRules(numbers=erpRules.filter(rule=>rule.selected).sort((a,b)=>a.order-b.order).map(rule=>rule.number)){
 erpOrder=[...numbers];
 const selected=new Set(numbers);
 table('erp-stock-rules-table',['顺序','编号','规则名称','优先级','手动上传','生效','创建时间','本批结果'],
  erpRules.map(rule=>['',rule.number,rule.name,rule.priority,rule.manual_status,rule.effective_status,rule.created_at,rule.result]));
 const rows=erpRuleField('table').querySelectorAll('tbody tr');
 for(const [index,rule] of erpRules.entries()){
  const input=document.createElement('input');
  input.type='checkbox';
  input.value=rule.number;
  input.checked=selected.has(rule.number);
  input.dataset.manual=rule.manual_status;
  input.setAttribute('aria-label',`选择 ${rule.name}，优先级 ${rule.priority}`);
  const rank=document.createElement('strong');
  rank.textContent=input.checked?numbers.indexOf(rule.number)+1:'';
  rows[index].firstElementChild.append(input,rank);
 }
}
erpRuleField('search').addEventListener('input',filterErpRules);
erpRuleField('table').addEventListener('change',({target})=>{
 const number=Number(target.value);
 erpOrder=erpOrder.filter(n=>n!==number);
 if(target.checked)erpOrder.push(number);
 filterErpRules();
 refreshActions();
 saveErpOrder();
});
erpRuleField('list').addEventListener('click',()=>run('erp-stock-rules',async()=>{
 erpOrder=[];erpRules=null;erpRulesReady=false;
 erpRuleField('batch').hidden=true;
 erpRuleField('table').replaceChildren();
 erpRuleField('search').value='';
 filterErpRules();
 erpRuleField('progress').textContent='正在读取规则…';
 erpRules=await call('erp-stock-rules-list');
 erpRulesReady=erpRules.length>0;
 renderErpRules();
 filterErpRules();
 erpRuleField('progress').textContent=`共 ${erpRules.length} 条规则。`;
}));
for(const action of ['preview','upload']){
 erpRuleField(action).addEventListener('click',()=>{
  const numbers=checkedErpRules();
  if(!erpRulesReady||!numbers.length)return;
  run('erp-stock-rules',async()=>{
   let result;
   try{result=await call('erp-stock-rules-'+action,numbers,erpTiming());}
   catch(error){if(action==='upload')erpRulesReady=false;throw error;}
   if(!result){erpRuleField('progress').textContent='已取消提交。';return;}
   const erpRulesSubmitted=action==='upload';
   if(erpRulesSubmitted)erpRulesReady=false;
   if(result.schedule){renderErpSchedule(result.schedule);return;}
   const statuses=new Map(result.rows.map(item=>[item.number,item.status]));
   for(const rule of erpRules)rule.result=statuses.get(rule.number)||'';
   renderErpRules(numbers);
   filterErpRules();
   erpRuleField('progress').textContent=result.complete
    ? action==='upload'?`快麦已受理 ${result.rows.length} 条规则。`:`已预览 ${result.rows.length} 条规则，确认框均已取消。`
    : `本批已停止。${result.error||'请查看各规则结果。'}${erpRulesSubmitted&&!result.cancelled?' 补传时请核对本批结果，只选择需要补传的规则。':''}`;
  });
 });
}
erpRuleField('reveal').addEventListener('click',()=>run('erp-stock-rules',()=>call('erp-stock-rules-reveal')));
erpRuleField('retry-cancel').addEventListener('click',async event=>{
 const button=event.currentTarget;
 button.disabled=true;
 try{await call('erp-stock-rules-retry-cancel');}
 catch(error){erpRuleField('progress').textContent=error.message;}
 finally{button.disabled=false;}
});
erpRuleField('gap-count').addEventListener('input',refreshActions);
erpRuleField('schedule-resume').addEventListener('click',()=>run('erp-stock-rules',async()=>{
 const schedule=await call('erp-stock-rules-schedule-resume');
 if(schedule)renderErpSchedule(schedule);
}));
erpRuleField('schedule-save').addEventListener('click',()=>run('erp-stock-rules',async()=>{
 const schedule=await call('erp-stock-rules-schedule-save',checkedErpRules(),erpTiming());
 if(schedule)renderErpSchedule(schedule);
}));
erpRuleField('schedule-interval').addEventListener('click',()=>run('erp-stock-rules',async()=>{
 const schedule=await call('erp-stock-rules-schedule-interval',erpRuleField('gap-count').value);
 renderErpSchedule(schedule);
}));
erpRuleField('schedule-cancel').addEventListener('click',async()=>{
 if(erpStopping)return;
 erpStopping=true;
 refreshActions();
 try{renderErpSchedule(await call('erp-stock-rules-schedule-cancel'));}
 catch(error){erpRuleField('schedule-status').textContent=error.message;}
 finally{erpStopping=false;refreshActions();}
});
const paidMonthParts = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit'})
  .formatToParts(new Date());
const paidYear = Number(paidMonthParts.find(part => part.type === 'year').value);
const paidMonth = Number(paidMonthParts.find(part => part.type === 'month').value);
const lastPaidMonth = `${paidMonth===1 ? paidYear-1 : paidYear}-${String(paidMonth===1 ? 12 : paidMonth-1).padStart(2,'0')}`;
returnRateField('month').value = lastPaidMonth;
returnRateField('month').max = lastPaidMonth;

async function loadReturnRateConfig() {
  try {
    const {fixedExcludedCodes} = await call('return-rate-status');
    const fixed = returnRateField('fixed-exclusions');
    fixed.textContent = '每月固定排除：' + fixedExcludedCodes.join('、');
    fixed.hidden = false;
    refreshActions();
  } catch (error) {
    statusFor('return-rate').textContent = error.message;
  }
}
function renderReturnRateProgress({completed,total}) {
  returnRateField('task').hidden = false;
  const bar = returnRateField('bar');
  bar.max = total;
  bar.value = completed;
  returnRateField('percent').textContent = Math.floor(completed * 100 / total) + '%';
}
returnRateField('form').addEventListener('submit', event => {
  event.preventDefault();
  return run('return-rate', async () => {
    hasReturnRateResult = false;
    returnRateField('totals').hidden = true;
    returnRateField('task').hidden = true;
    statusFor('return-rate').textContent = '请选择 Excel 保存位置。';
    const result = await call('return-rate-start', {
      month:returnRateField('month').value,
      selectionGroup:returnRateField('group').value,
      minimum:returnRateField('minimum').valueAsNumber,
      excluded:returnRateField('excluded').value,
    });
    if (!result) {
      statusFor('return-rate').textContent = '已取消保存。';
      return;
    }
    hasReturnRateResult = true;
    const fmt = new Intl.NumberFormat('zh-CN');
    const refunds = result.before + result.after;
    const rate = result.sales ? new Intl.NumberFormat('zh-CN', {
      style:'percent', minimumFractionDigits:2, maximumFractionDigits:2,
    }).format(refunds / result.sales) : '';
    table('return-rate-totals', ['款数','销量','未发货仅退款数量','退货退款数量','总退款率'],
      [[fmt.format(result.count),fmt.format(result.sales),fmt.format(result.before),fmt.format(result.after),rate]]);
    returnRateField('totals').hidden = false;
    statusFor('return-rate').textContent = '已核对并导出：' + result.file;
  });
});
returnRateField('reveal').addEventListener('click', () => run('return-rate', () => call('return-rate-reveal')));

const monthlyDate=document.getElementById('monthly-date');
monthlyDate.value=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
function monthlyPlan(plan){
 document.getElementById('monthly-book').textContent=plan.file;
 const c=plan.cycle;
 document.getElementById('monthly-cycle').textContent=`本次节点：${c.nodeDate} · 实发数量：${c.actualWindow.join(' 至 ')} · 三类退货率：${c.returnWindow.join(' 至 ')} · 保存名称：${plan.targetName}`;
}
function clearMonthlyPreview(){hasMonthlyPreview=false;hasMonthlyReport=false;canSaveMonthly=false;document.getElementById('monthly-results').replaceChildren();}
document.getElementById('monthly-choose').addEventListener('click',()=>run('monthly',async()=>{
 const plan=await call('monthly-choose',monthlyDate.value);if(!plan)return;clearMonthlyPreview();hasMonthlyBook=true;monthlyPlan(plan);statusFor('monthly').textContent='总表已读取。请确认日期范围，再查询并预览。';
}));
monthlyDate.addEventListener('change',()=>{if(!hasMonthlyBook)return;return run('monthly',async()=>{clearMonthlyPreview();monthlyPlan(await call('monthly-plan',monthlyDate.value));statusFor('monthly').textContent='日期范围已更新，请重新查询并预览。';});});
const monthlyStatus=value=>({exact:'精确匹配',alias:'已确认别名',unmatched:'未匹配',ambiguous:'匹配不唯一',review:'待核对',invalid:'数据无效',below_threshold:'销售不足 50',missing:'缺失',missing_value:'缺少数值',invalid_actual:'实发数量无效',invalid_value:'数据无效'}[value]||value||'');
const monthlyRate=value=>value==null||value===''?'':Number.isFinite(Number(value))?new Intl.NumberFormat('zh-CN',{style:'percent',minimumFractionDigits:2,maximumFractionDigits:2}).format(Number(value)):value;
document.getElementById('monthly-preview').addEventListener('click',()=>run('monthly',async()=>{
 clearMonthlyPreview();statusFor('monthly').textContent='正在读取总表并准备查询…';
 const result=await call('monthly-preview',monthlyDate.value),s=result.summary;
 hasMonthlyPreview=true;hasMonthlyReport=true;canSaveMonthly=s.canSave;
 document.getElementById('monthly-book').textContent=s.sourceWorkbook;
 document.getElementById('monthly-cycle').textContent=`本次节点：${s.nodeDate} · 实发数量：${s.actualWindow.join(' 至 ')} · 三类退货率：${s.returnWindow.join(' 至 ')} · 保存为：${s.workbook}`;
 table('monthly-results',['行','货号','商品名称','原实发','新实发','发货前退货率','发货后退货率','总退货率','实发匹配'],result.rows.map(r=>[r.row,r.sheet_sku,r.sheet_name,r.old_actual,r.new_actual,monthlyRate(r.new_before_return),monthlyRate(r.new_after_return),monthlyRate(r.new_return),monthlyStatus(r.actual_status)]));
 statusFor('monthly').textContent=s.canSave?`预览完成：${s.rowCount} 行，${s.manualReviewRows} 项待核对；关键货号与工作簿校验通过。确认后备份并更新总表。`:`预览完成：${s.rowCount} 行，${s.criticalFailures} 个关键货号校验未通过。请导出核对明细查看原因，原表保留。`;
}));
document.getElementById('monthly-save').addEventListener('click',()=>run('monthly',async()=>{
 const result=await call('monthly-save');if(!result)return;hasMonthlyBook=false;hasMonthlyPreview=false;canSaveMonthly=false;document.getElementById('monthly-book').textContent=result.workbook;statusFor('monthly').textContent=`总表已更新，图片与公式校验通过。备份：${result.backup}`;
}));
document.getElementById('monthly-export').addEventListener('click',()=>run('monthly',async()=>{const file=await call('monthly-export');if(file)statusFor('monthly').textContent='已导出核对明细：'+file;}));
document.getElementById('monthly-reports').addEventListener('click',()=>run('monthly',()=>call('monthly-reports')));
refreshActions();

for(const action of ['settings','save-key','login','choose','prepare','publish','history'])document.getElementById('taobao-'+action).addEventListener('click',()=>run('taobao',async()=>{
 if(action==='settings'||action==='save-key'){
  const r=await call('taobao-'+action,...(action==='save-key'?[document.getElementById('taobao-key').value]:[]));
  document.getElementById('taobao-key').value='';document.getElementById('taobao-config-status').textContent=`模型：${r.model} · 密钥：${r.hasKey?'已配置':'未配置'} · 浏览器：${r.browser||'请安装 Chrome 或 Edge'}`;return;
 }
 if(action==='login'){const r=await call('taobao-login');statusFor('taobao').textContent=r.message;return;}
 if(action==='choose'){
  const r=await call('taobao-choose');if(!r)return;taobaoReady=false;hasTaobaoFolder=true;
  document.getElementById('taobao-folder').textContent=`${r.folder} · ${r.rows.length} 条视频 · 跳过已处理 ${r.skipped} 条`;
  table('taobao-results',['文件','匹配词','记录状态'],r.rows.map(x=>[x.file,x.query,tbStatus(x.status)]));statusFor('taobao').textContent='目录已读取，请确认淘宝店铺后点击上传、生成并核验。';return;
 }
 if(action==='prepare'){
  taobaoReady=false;statusFor('taobao').textContent='开始准备批次…';const r=await call('taobao-prepare');
  const successRows=(r.choices||[]).map(x=>['成功',x.file,x.caption,x.products?.map(p=>p.title).join('\n')||x.product_name,x.products?.map(p=>p.id).join('、')||x.product_id,x.topic_title]);
  const failedRows=(r.summary?.failures||[]).map(x=>['跳过',x.file,x.error||'',x.stage||'', '', '']);
  table('taobao-results',['状态','视频','文案 / 原因','关联商品 / 阶段','商品 ID','话题'],[...successRows,...failedRows]);
  const summary=r.summary||{success:(r.choices||[]).length,failed:failedRows.length};
  const next=r.status==='ready'?'请核对成功项后确认发布。'
   :r.status==='blocked'?'千牛页面的批次状态未通过核验，请核对页面后重试。':'没有可发布的视频。';
  statusFor('taobao').textContent=`处理完成：成功 ${summary.success}，跳过 ${summary.failed} 条。${next}`;taobaoReady=r.status==='ready';return;
 }
 if(action==='publish'){
  try{const r=await call('taobao-publish');if(r){taobaoReady=false;statusFor('taobao').textContent=r.message;}}catch(e){taobaoReady=false;throw e;}return;
 }
 const rows=await call('taobao-history');table('taobao-results',['视频','提交时间','状态'],rows.map(x=>[x.file,new Date(x.at).toLocaleString('zh-CN'),tbStatus(x.status)]));
}));
function tbStatus(status){return {pending:'未提交',submitted:'已提交，待核实',unknown:'结果待核实，已锁定',published:'淘宝确认发布成功'}[status]||status;}

document.getElementById('sycm-login').addEventListener('click',()=>run('sycm',async()=>{statusFor('sycm').textContent='正在打开登录窗口…';const r=await call('sycm-login');statusFor('sycm').textContent=r.message;}));
document.getElementById('sycm-choose').addEventListener('click',()=>run('sycm',async()=>{const r=await call('sycm-choose');if(!r)return;hasSycmBook=true;document.getElementById('sycm-book').textContent=r.file;statusFor('sycm').textContent='已选择总表，将在本机副本中全量刷新本轮数据。';}));
document.getElementById('sycm-start').addEventListener('click',()=>run('sycm',async()=>{
 document.getElementById('sycm-log').textContent='';hasSycmResult=true;statusFor('sycm').textContent='正在创建工作副本…';
 const r=await call('sycm-start',{mode:document.getElementById('sycm-mode').value,color:document.getElementById('sycm-color').value,name:document.getElementById('sycm-name').value});
 const s=r.summary;statusFor('sycm').textContent=`${r.incomplete?'部分完成，请查看失败记录':'本次处理完成'}：成功 ${s.ok}，失败 ${s.fail}，跳过 ${s.skipped}。结果：${r.file}`;
}));
document.getElementById('sycm-results').addEventListener('click',()=>run('sycm',async()=>{await call('sycm-results');}));

document.getElementById('sycm-resume').addEventListener('click',()=>run('sycm',async()=>{
 document.getElementById('sycm-log').textContent='';statusFor('sycm').textContent='正在读取上轮任务…';
 const r=await call('sycm-resume'),s=r.summary;hasSycmResult=true;
 statusFor('sycm').textContent=`${r.incomplete?'部分完成，请查看失败记录':'本次处理完成'}：成功 ${s.ok}，失败 ${s.fail}，本轮已完成跳过 ${s.skipped}。结果：${r.file}`;
}));

document.getElementById('taobao-stock-login').addEventListener('click',()=>run('taobao-stock',async()=>{
 const result=await call('taobao-stock-login');statusFor('taobao-stock').textContent=result.message;
}));
document.getElementById('taobao-stock-verify-login').addEventListener('click',()=>run('taobao-stock',async()=>{
 const result=await call('taobao-stock-verify-login');statusFor('taobao-stock').textContent=result.message;
}));
document.getElementById('taobao-stock-choose').addEventListener('click',()=>run('taobao-stock',async()=>{
 const result=await call('taobao-stock-choose');if(!result)return;
 hasStockBook=true;document.getElementById('taobao-stock-book').textContent=result.name;
 statusFor('taobao-stock').textContent='库存表已选择。开始前会校验本机登录的店铺身份。';
}));
document.getElementById('taobao-stock-start').addEventListener('click',()=>run('taobao-stock',async()=>{
 statusFor('taobao-stock').textContent='正在校验二店账号…';
 const shop=await call('taobao-stock-verify-login');statusFor('taobao-stock').textContent=shop.message;
 const result=await call('taobao-stock-start');statusFor('taobao-stock').textContent=result.message;
}));
document.getElementById('taobao-stock-resume').addEventListener('click',()=>run('taobao-stock',async()=>{
 const result=await call('taobao-stock-resume');statusFor('taobao-stock').textContent=result.message;
}));
document.getElementById('taobao-stock-report').addEventListener('click',()=>run('taobao-stock',async()=>{
 await call('taobao-stock-report');statusFor('taobao-stock').textContent='已打开最近一次简洁报告。';
}));

function soutuField(name) {
  return document.getElementById('taobao-soutu-' + name);
}

function renderSoutuModel({ hasKey }) {
  soutuField('model-status').textContent = hasKey ? 'DeepSeek 密钥已配置。' : '尚未配置 DeepSeek 密钥。';
}

async function loadSoutuModel() {
  try {
    renderSoutuModel(await call('taobao-settings'));
  } catch (error) {
    soutuField('model-status').textContent = error.message;
  }
}

soutuField('model-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('taobao-soutu', async () => {
    const key = soutuField('model-key');
    try {
      renderSoutuModel(await call('taobao-save-key', key.value));
    } catch (error) {
      soutuField('model-status').textContent = error.message;
    } finally {
      key.value = '';
    }
  });
});

let soutuBatchTimer;
let soutuBatchStarted;

function tickSoutuBatch() {
  const seconds = Math.floor((performance.now() - soutuBatchStarted) / 1000);
  const elapsed = [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
  soutuField('batch-elapsed').textContent = '已用时 ' + elapsed;
}

function stopSoutuBatchTimer() {
  clearInterval(soutuBatchTimer);
  soutuBatchTimer = undefined;
}

function renderSoutuBatch({ operation, count, total, stage, rows }, message) {
  const panel = soutuField('batch');
  const checking = operation === 'check';
  const active = stage === 'active' || stage === 'retry';
  if (active && (!soutuBatchTimer || panel.dataset.operation !== operation)) {
    stopSoutuBatchTimer();
    soutuBatchStarted = performance.now();
    soutuBatchTimer = setInterval(tickSoutuBatch, 1000);
    statusFor('taobao-soutu').textContent = '';
  }
  panel.dataset.operation = operation;
  panel.dataset.stage = stage;
  soutuField('batch-title').textContent = checking ? '核对所选商品' : '发布搜推图文';
  soutuField('batch-stage').textContent = {
    active: checking ? '核对中' : '发布中',
    retry: '等待重试', partial: '部分待核对', pending: '待确认', error: '已停止', done: '已完成',
  }[stage];
  const tally = checking ? `已核对 ${count} / ${total} 组` : `已确认 ${count} / ${total} 篇`;
  soutuField('batch-count').textContent = tally;
  const progress = soutuField('batch-bar');
  progress.max = total;
  progress.value = count;
  progress.setAttribute('aria-valuetext', tally);
  soutuField('batch-detail').textContent = message;
  if (rows) updateSoutuRows(rows);
  if (soutuBatchTimer) tickSoutuBatch();
  if (!active) stopSoutuBatchTimer();
  panel.hidden = false;
}

function updateSoutuRows(results) {
  const byKey = new Map(results.map(result => [result.key, result]));
  for (const { groups, status } of soutuStyles) {
    if (!groups.some(group => byKey.has(group.key))) continue;
    for (const group of groups) {
      if (byKey.has(group.key)) group.result = byKey.get(group.key);
    }
    if (groups.length === 1) {
      status.textContent = soutuGroupStatus(groups[0]);
      continue;
    }
    const checked = groups.filter(group => group.result?.itemId).length;
    const summary = document.createElement('summary');
    summary.textContent = groups.some(group => group.result?.status === '核对中')
      ? `核对中 · ${checked} / ${groups.length} 组`
      : `已核对 ${checked} / ${groups.length} 组`;
    const details = document.createElement('details');
    details.open = Boolean(status.firstElementChild?.open);
    details.append(summary);
    for (const group of groups) {
      const line = document.createElement('div');
      line.textContent = `${group.label} · ${soutuGroupStatus(group)}`;
      details.append(line);
    }
    status.replaceChildren(details);
  }
}

function soutuGroupStatus({ key, label, issue, result }) {
  if (!result) return issue || '待核对';
  return [result.status, result.itemId, result.title, result.matchReason, result.error?.replaceAll(key, label)]
    .filter(Boolean).join(' · ');
}

function selectedSoutuGroups() {
  return soutuStyles.filter(style => style.selected.checked).flatMap(({ groups }) =>
    groups.filter(group => !group.issue).map(({ key, item }) => ({ key, itemId: item.value.trim() })));
}

function soutuSelectionStatus() {
  const selection = selectedSoutuGroups();
  if (!soutuReview) return { reason: soutuPublishBlock || (selection.length
    ? '请先核对所选商品。' : '勾选待办款式并核对通过后即可发布。') };
  if (!selection.length) return { reason: '请勾选要发布的款式。' };
  if (selection.some(({ key, itemId }) => soutuReview.inputs.get(key) !== itemId)) {
    return { reason: '新增了未核对的款式或修改了商品 ID，请重新核对所选商品。' };
  }
  const matched = selection.filter(({ key }) => soutuReview.passed.has(key)).length;
  if (!matched && selection.some(({ key }) => soutuReview.pending.has(key))) {
    return { reason: '所选素材有发布结果待确认，请点「核对待确认记录」。' };
  }
  if (!matched) return { reason: '所选款式中没有核对通过的分组。' };
  return { matched, total: selection.length };
}

function refreshSoutuActions() {
  const locked = busy || Boolean(currentTask);
  const valid = soutuStyles.filter(({ groups }) => groups.some(group => !group.issue));
  const count = valid.filter(({ selected }) => selected.checked).length;
  for (const { groups, selected } of soutuStyles) {
    selected.disabled = locked || groups.every(group => group.issue);
  }
  const all = soutuField('all');
  all.disabled = locked || !valid.length;
  all.checked = Boolean(valid.length && count === valid.length);
  all.indeterminate = count > 0 && count < valid.length;
  soutuField('scan').disabled = locked || !soutuDirectory;
  soutuField('plan').disabled = locked || !count;
  const publish = soutuField('publish');
  const { reason } = soutuSelectionStatus();
  publish.disabled = locked || Boolean(reason);
  const hint = soutuField('publish-hint');
  hint.hidden = !soutuDirectory || !publish.disabled;
  hint.textContent = locked ? '任务执行中，完成后可继续。' : reason || '';
  soutuField('archive').disabled = locked || !soutuDirectory;
}

function renderSoutuFolder(result) {
  if (!result) return;
  soutuDirectory = true;
  soutuReview = null;
  soutuPublishBlock = '';
  const rows = soutuField('rows');
  rows.replaceChildren();
  const styles = Map.groupBy(result.rows, ({ key }) => key.split('/')[0]);
  soutuStyles = [];
  for (const [name, incoming] of styles) {
    const row = document.createElement('tr');
    const selected = document.createElement('input');
    selected.type = 'checkbox';
    selected.dataset.job = '';
    selected.setAttribute('aria-label', '选择 ' + name);
    const groups = incoming.map((group, index) => {
      const label = `第 ${index + 1} 组${group.color ? `（${group.color}）` : ''}`;
      const item = document.createElement('input');
      item.type = 'text';
      item.inputMode = 'numeric';
      item.maxLength = 20;
      item.placeholder = '自动匹配';
      item.dataset.job = '';
      item.setAttribute('aria-label', `${name}${incoming.length > 1 ? ' ' + label : ''} 的商品 ID`);
      return { ...group, label, item };
    });
    const ids = document.createElement('div');
    const valid = groups.filter(group => !group.issue);
    if (groups.length === 1 && valid.length) {
      ids.append(valid[0].item);
    } else if (valid.length) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = '按组指定';
      details.append(summary);
      for (const group of valid) {
        const label = document.createElement('label');
        label.className = 'soutu-group-id';
        label.append(group.label, group.item);
        details.append(label);
      }
      ids.append(details);
    }
    const status = document.createElement('div');
    const invalid = groups.length - valid.length;
    status.textContent = groups.length === 1 ? soutuGroupStatus(groups[0])
      : invalid ? `${invalid} 组图片数量不符（每组须有 3–9 张）` : '待核对';
    const count = groups.reduce((total, group) => total + group.count, 0);
    for (const value of [selected, name, groups.length, count, ids, status]) {
      const cell = document.createElement('td');
      if (value instanceof HTMLElement) cell.append(value);
      else cell.textContent = value;
      row.append(cell);
    }
    soutuStyles.push({ groups, selected, status });
    rows.append(row);
  }
  soutuField('selection').hidden = !result.rows.length;
  soutuField('folder').textContent = `${result.source} · ${styles.size} 款 / ${result.rows.length} 组待办`;
}

function renderSoutuHistory(records) {
  table('taobao-soutu-history-table', ['素材组', '商品 ID', '素材 ID', '状态', '时间'], records.map(record => [
    record.group, record.itemId, record.id || '', record.status === 'published' ? '已发布' : '待确认',
    new Date(record.time).toLocaleString('zh-CN', { hour12: false }),
  ]));
}

function refreshSoutuSelection() {
  if (soutuReview) {
    const { matched, total, reason } = soutuSelectionStatus();
    if (reason) {
      soutuField('batch').hidden = true;
    } else {
      const stage = matched === total ? 'done' : 'partial';
      const message = matched === total ? `当前勾选的 ${matched} 组均已核对通过`
        : `可发布 ${matched} 组，另有 ${total - matched} 组待核对`;
      renderSoutuBatch({ operation: 'check', stage, count: matched, total }, message);
    }
  }
  refreshActions();
}

soutuField('all').addEventListener('change', event => {
  for (const { selected, groups } of soutuStyles) {
    selected.checked = event.target.checked && groups.some(group => !group.issue);
  }
  refreshSoutuSelection();
});
soutuField('rows').addEventListener('input', refreshSoutuSelection);

for (const action of ['login', 'choose', 'scan', 'plan', 'publish', 'history', 'resolve', 'archive']) {
  soutuField(action).addEventListener('click', () => run('taobao-soutu', async () => {
    const status = statusFor('taobao-soutu');
    if (action === 'choose' || action === 'scan') {
      const result = await call('taobao-soutu-' + action);
      if (result) {
        renderSoutuFolder(result);
        soutuField('batch').hidden = true;
        status.textContent = result.rows.length ? '请选择本批款式，再核对商品。' : '当前目录没有待办素材。';
      }
      return;
    }
    if (action === 'plan') {
      soutuReview = null;
      soutuPublishBlock = '';
      const selected = selectedSoutuGroups();
      status.textContent = '正在核对所选商品…';
      let result;
      try {
        result = await call('taobao-soutu-plan', selected);
      } catch (error) {
        soutuPublishBlock = error.message;
        if (soutuField('batch-detail').textContent === error.message) return;
        throw error;
      }
      updateSoutuRows(result.rows);
      if (result.ready) {
        soutuReview = {
          inputs: new Map(selected.map(({ key, itemId }) => [key, itemId])),
          passed: new Set(result.rows.filter(row => row.itemId).map(row => row.key)),
          pending: new Set(result.rows.filter(row => row.pending).map(row => row.key)),
        };
      } else {
        soutuPublishBlock = result.pending ? '有发布结果待确认，请先点「核对待确认记录」。'
          : '本批暂无核对通过的组，请查看各组原因后重试或填写已核实的商品 ID。';
      }
      return;
    }
    if (action === 'publish') {
      soutuField('log').textContent = '';
      try {
        const result = await call('taobao-soutu-publish', selectedSoutuGroups());
        if (result) {
          renderSoutuFolder(result.folder);
          status.textContent = `确认发布 ${result.completed} 组，归档 ${result.archived.length} 款。`;
          renderSoutuHistory(await call('taobao-soutu-history'));
        }
      } catch (error) {
        soutuReview = null;
        soutuPublishBlock = error.message;
        try { renderSoutuHistory(await call('taobao-soutu-history')); } catch {}
        if (soutuField('batch-detail').textContent === error.message) return;
        throw error;
      }
      return;
    }
    const result = await call('taobao-soutu-' + action);
    if (action === 'history') renderSoutuHistory(result);
    else status.textContent = result.message;
    if (action === 'resolve') {
      soutuReview = null;
      soutuPublishBlock = result.message;
      renderSoutuHistory(await call('taobao-soutu-history'));
    }
  }));
}

const reminderField = id => document.getElementById('taobao-reminders-' + id);
function renderTraffic(data) {
 trafficReady=data.ready;
 reminderField('traffic-file').textContent=data.file;
 if(data.message){
  const result=reminderField('traffic-result');
  result.textContent=data.message;
  result.hidden=false;
  result.scrollTop=result.scrollHeight;
 }
}
for(const action of ['choose','plan','preview','offline','resume','apply','reveal']){
 reminderField('traffic-'+action).addEventListener('click',()=>run('taobao-reminders',async()=>{
  try{
   const result=await call('taobao-reminders-traffic-'+action);
   if(result)renderTraffic(result);
  }catch(error){
   trafficReady=false;
   const output=reminderField('traffic-result');
   output.hidden=false;
   output.textContent=error.message;
   if(error.message.includes('暂停'))output.closest('.traffic-panel').querySelector('details').open=true;
  }
 }));
}
let pendingRevision=0;
async function refreshReminderRows(note=''){
 const revision=++pendingRevision;
 const panel=reminderField('review'),list=reminderField('review-rows');
 try{
  const rows=await call('taobao-reminders-pending');
  if(revision!==pendingRevision)return;
  panel.hidden=rows.length===0 && !note;
  reminderField('review-title').textContent=rows.length ? '飞书提醒待核实 · '+rows.length+' 条' : '暂无待核实提醒';
  reminderField('review-note').hidden=rows.length===0;
  reminderField('review-status').textContent=note;
  list.replaceChildren();
  for(const row of rows){
   const line=document.createElement('div');
   line.className='reminder-review-row';
   const info=document.createElement('div'),heading=document.createElement('strong'),detail=document.createElement('span');
   heading.textContent=[row.due,'满 '+row.age+' 天',row.code].filter(Boolean).join(' · ');
   detail.textContent=['商品 ID '+row.item_id,row.title].filter(Boolean).join(' · ');
   info.append(heading,detail);
   const actions=document.createElement('div');
   for(const [action,label] of [['confirm','群里已收到'],['resend','未收到，补发']]){
    const button=document.createElement('button');
    button.type='button';
    button.textContent=label;
    button.dataset.job='';
    button.dataset.action=action;
    button.addEventListener('click',()=>run('taobao-reminders',async()=>{
     const {item_id,age,due,attempt}=row;
     try{
      const message=await call('taobao-reminders-'+action,{item_id,age,due,attempt});
      if(message){
       reminderField('progress').textContent=message;
       reminderField('result').hidden=true;
       await refreshReminderRows(message);
      }
     }catch(error){
      await refreshReminderRows(error.message);
     }
    }));
    actions.append(button);
   }
   line.append(info,actions);
   list.append(line);
  }
  refreshActions();
 }catch(error){
  if(revision!==pendingRevision)return;
  list.replaceChildren();
  panel.hidden=false;
  reminderField('review-note').hidden=true;
  reminderField('review-title').textContent='待核实记录读取失败';
  reminderField('review-status').textContent=[note,error.message].filter(Boolean).join(' ');
 }
}
reminderField('refresh').addEventListener('click',()=>refreshReminderRows());
function renderReminders(state) {
 if(state.traffic)renderTraffic(state.traffic);
 independentReminder = state.nativeAgent;
 reminderField('at').value = state.at;
 reminderField('enabled').checked = state.enabled;
 reminderField('enabled').disabled = busy || Boolean(currentTask) || independentReminder;
 reminderField('recipient').value = state.recipient;
 reminderField('webhook').placeholder = state.hasWebhook ? '已配置，留空沿用' : state.sessionOnly ? '仅本次打开有效' : '仅加密保存在本机';
 for (const field of ['webhook','enabled']) reminderField(field).closest('label').hidden = state.nativeAgent;
 reminderField('settings').textContent = [
  state.hasLogin ? '已保存千牛登录' : '待扫码登录',
  state.hasWebhook ? '已配置飞书机器人' : '未配置飞书机器人',
  state.recipient ? '已配置 @小谭' : '待配置小谭的飞书用户 ID',
  state.enabled ? `工具箱每天 ${state.at} 巡检` : '工具箱定时未启用',
  state.sessionOnly ? '提醒设置仅本次打开有效' : '',
 ].filter(Boolean).join(' · ');
 statusFor('taobao-reminders').textContent = state.message || '';
 refreshActions();
}
function loadReminders() {
 void refreshReminderRows();
 return call('taobao-reminders-status').then(renderReminders).catch(error => {
  statusFor('taobao-reminders').textContent = error.message;
 });
}
reminderField('form').addEventListener('submit', event => {
 event.preventDefault();
 void run('taobao-reminders', async () => {
  const state = await call('taobao-reminders-save', {
   at: reminderField('at').value, webhook: reminderField('webhook').value,
   recipient: reminderField('recipient').value, enabled: reminderField('enabled').checked,
  });
  reminderField('webhook').value = '';
  renderReminders(state);
  statusFor('taobao-reminders').textContent = state.sessionOnly ? '提醒设置仅本次打开有效。' : '已保存提醒设置。';
 });
});
reminderField('login').addEventListener('click', () => run('taobao-reminders', async () => {
 renderReminders(await call('taobao-reminders-login'));
}));
reminderField('preview').addEventListener('click', () => run('taobao-reminders', async () => {
 const state = await call('taobao-reminders-preview');
 renderReminders({...state, message:'预览完成。'});
 reminderField('result').textContent = state.message;
 reminderField('result').hidden = false;
}));
reminderField('run-now').addEventListener('click', () => run('taobao-reminders', async () => {
 reminderField('result').hidden = true;
 const state = await call('taobao-reminders-run-now').finally(()=>refreshReminderRows());
 renderReminders({...state, message:state.message.includes('发送结果未知')?'巡检已完成，请核对飞书群消息。':'巡检完成。'});
 reminderField('result').textContent = state.message;
 reminderField('result').hidden = false;
}));

let openToolName=null,refreshPending=false;
function refreshToolWhenIdle(){
 if(!refreshPending||busy||currentTask)return;
 refreshPending=false;
 if(openToolName==='taobao-reminders')loadReminders();
 if(openToolName==='return-rate')loadReturnRateConfig();
 if(openToolName==='taobao-soutu')loadSoutuModel();
 if(openToolName==='erp-stock-rules')loadErpSchedule();
}
const diagnostics=setupDiagnostics({tools:projects,request:call,toast(message){
 const target=document.getElementById('toast');
 clearTimeout(toastTimeout);target.textContent=message;target.hidden=false;
 toastTimeout=setTimeout(()=>{target.hidden=true;},2500);
}});
let toastTimeout;
let taskStateRevision=0,taskStateCheck=null;
function renderTask(task){
 const scheduledEnded=currentTask?.action==='taobao-reminders-scheduled'&&!task;
 currentTask=task;
 if(scheduledEnded && openToolName==='taobao-reminders')void refreshReminderRows();
 diagnostics.setJob(task||(localTool?{tool:localTool}:null));
 refreshActions();
 refreshToolWhenIdle();
}
function syncTaskState(){
 if(!window.desktop?.business)return;
 const revision=++taskStateRevision;
 const check=call('task-state').then(task=>{
  // An older snapshot must not overwrite a newer task event or snapshot.
  if(revision===taskStateRevision)renderTask(task);
 }).catch(()=>{}).finally(()=>{
  if(taskStateCheck===check)taskStateCheck=null;
 });
 taskStateCheck=check;
}
window.desktop?.onBusy?.(task=>{
 taskStateRevision++;
 renderTask(task);
});
if(window.desktop?.business){
 window.addEventListener('focus',syncTaskState);
 setInterval(()=>{
  // Recover if the last notification belonged to a background task that has ended.
  if(currentTask&&!busy&&!taskStateCheck)syncTaskState();
 },2000);
 syncTaskState();
}
window.desktop?.updateState?.().then(renderUpdate).catch(()=>{});

// Report readiness after all page handlers are registered and the controls have been painted.
requestAnimationFrame(()=>requestAnimationFrame(()=>{
 if(checkButton.isConnected&&!checkButton.disabled&&checkButton.getBoundingClientRect().width>0)
  window.desktop?.mainWindowReady?.().catch(error=>console.error(error));
}));
