function setupDiagnostics({tools,request,toast}) {
  const find = id => document.getElementById(id);
  const visible=()=>!find('ops').hidden;
  let view = 'attention';
  let selected = '';
  let job = null;
  let jobSourceReady = false;
  let jobMessage = '';
  let update = null;
  let snapshot = null;
  let load = null;
  let snapshotFailed = false;

  const element = (tag, text, className) => {
    const result = document.createElement(tag);
    if (text != null) result.textContent = text;
    if (className) result.className = className;
    return result;
  };
  const button = (text, className) => {
    const result = element('button', text, className);
    result.type = 'button';
    return result;
  };
  function destination(id, text, className, focus) {
    const result = button(text, className);
    result.dataset.view = id;
    if (focus) result.dataset.focus = focus;
    return result;
  }
  const toolName = id => tools.get(id)?.name || '工具箱';
  const timeFormat = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const showTime = value => value && Number.isFinite(new Date(value).getTime()) ? timeFormat.format(new Date(value)) : '';
  const loginStates = {present:'有本机记录',missing:'未找到记录',configured:'已配置',unknown:'待确认'};
  const machineIssueNames = {update:'软件更新',python:'内置 Python',browser:'浏览器',encryption:'系统加密'};
  function actionName(action) {
    const special = {choose:'选择 Excel',login:'登录','taobao-reminders-scheduled':'定时巡检','erp-stock-rules-scheduled':'定时上传'};
    const control = find(action);
    return special[action] || (control?.tagName === 'BUTTON' ? control.textContent.trim() : '操作');
  }

  const updateLabels = {
    idle:'尚未检查',checking:'正在检查',current:'当前已是最新版本',available:'有新版可下载',unsupported:'当前设备没有适用安装包',
    error:'检查失败',downloading:'正在下载',preparing:'正在准备新版',downloaded:'新版已就绪',installing:'正在重启更新',
  };
  function updateText() {
    return [updateLabels[update?.status] || '尚未检查',update?.latest ? 'v'+update.latest : ''].filter(Boolean).join(' · ');
  }

  function activeRecord() {
    if (!job) return null;
    return {key:'active',tool:job.tool,name:toolName(job.tool),status:'运行中',tone:'',at:job.since,
      detail:[actionName(job.action),jobMessage].filter(Boolean).join(' · '),next:'返回工具查看当前进展。'};
  }

  function issues() {
    if (!snapshot) return [];
    const {tools:state={},runtime,update} = snapshot;
    const items = [];
    const add = (key,tool,status,detail,next,focus,at) => {
      if (job?.tool===tool && tool) return;
      items.push({key,tool,status,detail,next,focus,at,name:machineIssueNames[key]||toolName(tool),tone:status==='异常'?'error':'warn'});
    };
    for (const failed of (update?.failures||[]).slice(0,1)) {
      add('update',null,'异常',['更新未完成',failed.version,failed.reason].filter(Boolean).join(' · '),
        '检查更新日志，确认原因后再重试。',null,failed.at);
    }
    if (runtime?.python?.ok===false) add('python',null,'异常','缺少内置 Python。','重新安装工具箱后检测。');
    if (runtime?.browser?.ok===false) add('browser',null,'异常','未检测到 Chrome 或 Edge。','安装常用浏览器后重新检测。');
    if (runtime?.encryption===false) add('encryption',null,'异常','系统加密当前不可用。','检查系统账户的凭证设置。');
    for (const part of runtime?.components||[]) {
      if (!part.ok) add('component-'+part.id,part.id,'异常','缺少内置运行文件。','核对本机安装是否完整。');
    }
    const soutu=state['taobao-soutu'];
    if (soutu?.records?.pending) add('soutu-pending','taobao-soutu','待核对',soutu.records.pending+' 组发布结果待确认。',
      '在千牛核对发布结果，再回工具核对待确认记录。','taobao-soutu-resolve');
    if (soutu?.staleLock) add('soutu-lock','taobao-soutu','待核对','存在本机搜推运行锁。',
      '确认是否还有其他搜推任务在执行。',null,soutu.staleLock.at);
    if (state.taobao?.records?.unknown) add('taobao-unknown','taobao','待核对',state.taobao.records.unknown+' 条发布结果未明确。',
      '到淘宝作品管理核对，再回工具查看发布记录。','taobao-history');
    const plan=snapshot.stockSchedule;
    if(plan?.state==='review') add('stock-loop','erp-stock-rules','待核对',plan.review?.reason||'库存规则已暂停。',
      '在项目日志核对最后一条规则及快麦受理状态，避免重复上传。',null,plan.review?.at);
    const reminder=state['taobao-reminders'];
    if (reminder?.configUnreadable || reminder?.lastFailed) add('reminder','taobao-reminders','异常',
      reminder.lastMessage || '最近巡检未正常结束。','打开提醒工具核对登录和飞书设置。','taobao-reminders-login');
    const stock=state['taobao-stock']?.jobs;
    if (stock?.resumable) add('stock-resume','taobao-stock','可继续',stock.resumable+' 个近期库存任务尚未结束。',
      '确认二店账号，再点击「继续未完成任务」。','taobao-stock-resume',stock.latest?.createdAt);
    if (stock?.needsReview) add('stock-review','taobao-stock','待核对',stock.needsReview+' 个近期库存任务的记录待检查。',
      '打开库存工具，先查看简洁报告。','taobao-stock-report');
    const sycm=state.sycm?.lastTask;
    if (sycm?.incomplete || sycm?.error) add('sycm-prior','sycm','待核对',sycm.error||'上轮采集有未完成或失败项目。',
      '用「打开结果文件夹」核对记录，再决定是否继续上轮。','sycm-results',sycm.at);
    return items;
  }

  function statusPill(record) { return element('span',record.status,['status-label',record.tone].filter(Boolean).join(' ')); }

  function recordButton(record, text, className) {
    if (tools.has(record.tool)) return destination(record.tool,text,className,record.focus);
    return destination('ops',text,className,'machine');
  }

  function machineFacts() {
    const app=snapshot?.app, runtime=snapshot?.runtime;
    const browser=runtime?.browser,python=runtime?.python;
    const platform={darwin:'macOS',win32:'Windows'}[app?.platform];
    return [
      ['系统版本',[platform,app?.os,app?.arch].filter(Boolean).join(' ')||'未检测'],
      ['工具箱版本',app?.version?'v'+app.version:'未检测'],
      ['软件更新',snapshot?.update?.pending?'上次更新仍在等待确认 · '+updateText():updateText()],
      ['浏览器',browser?.ok===false?'未找到 Chrome 或 Edge':[browser?.name,browser?.version].filter(Boolean).join(' ')||'未检测'],
      ['Python',python?.ok===true?['已找到',python.version].filter(Boolean).join(' · '):python?.ok===false?'缺少内置运行环境':'未检测'],
      ['系统加密',runtime?.encryption===true?'可用':runtime?.encryption===false?'不可用':'未检测'],
      ['剩余磁盘',runtime?.diskFreeGB!=null?runtime.diskFreeGB+' GB':'未检测'],
    ];
  }

  function renderMachine() {
    find('ops-summary').replaceChildren(...machineFacts().map(([label,value])=>{
      const row=element('div');
      row.append(element('dt',label),element('dd',value));
      return row;
    }));
    const logText=[snapshot?.logs?.events,snapshot?.logs?.install,snapshot?.logs?.startup].filter(Boolean).map(localize).join('\n');
    find('ops-install-details').hidden=!logText;
    find('ops-install-log').textContent=logText;
    const rows=[];
    for (const entry of snapshot?.logins||[]) {
      const related=entry.tools.filter(id=>tools.has(id));
      if (!related.length) continue;
      const row=element('tr'),state=element('td'),actions=element('td');
      state.dataset.state=entry.state;
      state.append(element('strong',loginStates[entry.state]||'待确认'));
      if (entry.note) state.title=entry.note;
      for (const id of related) actions.append(destination(id,toolName(id),'button-text'));
      row.append(element('td',entry.label),state,actions);
      rows.push(row);
    }
    find('ops-logins').replaceChildren(...rows);
  }

  function renderRecord(record) {
    if (!record) {
      find('ops-task-detail').replaceChildren(element('p','请选择任务查看进展。'));
      return;
    }
    const tool=tools.get(record.tool),facts=element('dl');
    for (const [name,value] of [['进展',record.detail],['下一步',record.next]]) {
      const row=element('div');
      row.append(element('dt',name),element('dd',value));
      facts.append(row);
    }
    const header=[tool?.owner,showTime(record.at)].filter(Boolean).join(' · ');
    find('ops-task-detail').replaceChildren(statusPill(record),element('h2',record.name),element('p',header),facts,
      recordButton(record,tool?'打开相关工具':'打开本机检查','button-quiet'));
  }

  function renderOps() {
    const active=activeRecord();
    const pending=issues();
    const rows = [...(active?[active]:[]),...pending];
    const version=snapshot?.app?.version;
    const scoped='当前电脑';
    const last=snapshot ? ' · 检测时间（北京） '+showTime(snapshot.generatedAt)+(snapshot.incomplete?' · 部分读取超时':'') : '';
    find('ops-status').textContent=scoped+(snapshotFailed?' · 读取失败，可重新检测':load?' · 正在读取…':last);
    const metrics=[['待处理',snapshot ? pending.length : '—'],['运行中',jobSourceReady ? Number(Boolean(active)) : '—'],['本机版本',version?'v'+version:'—']];
    find('ops-metrics').replaceChildren(...metrics.map(([label,value])=>{
      const item=element('span',label+' ');
      item.append(element('strong',value));
      return item;
    }));
    for (const tab of document.querySelectorAll('[data-ops-view]')) tab.setAttribute('aria-pressed',String(tab.dataset.opsView===view));
    find('ops-queue').hidden=view!=='attention';
    find('ops-projects').hidden=view!=='all';
    find('ops-machine').hidden=view!=='machine';
    find('ops-copy').disabled=!snapshot;
    if (view==='machine') {renderMachine();return;}
    if(view==='all'){renderProjects();return;}
    find('queue-title').textContent='待处理';
    const chosen=rows.find(row=>row.key===selected)||rows[0];
    selected=chosen?.key||'';
    const buttons=rows.map(row=>{
      const item=button(null,'a-task'),label=element('span');
      label.append(element('strong',row.name),element('small',[tools.get(row.tool)?.owner,showTime(row.at)].filter(Boolean).join(' · ')));
      item.append(label,statusPill(row));
      item.dataset.recordKey=row.key;
      item.setAttribute('aria-pressed',String(row.key===selected));
      return item;
    });
    find('ops-attention').replaceChildren(...(buttons.length?buttons:[element('p',snapshot?'当前暂无对应记录。':snapshotFailed?'读取失败，请重新检测。':'等待本机检测结果。','a-empty')]));
    renderRecord(chosen);
  }

  async function refresh() {
    if (load) return load.catch(()=>{});
    load=request('ops-snapshot');
    find('ops-refresh').disabled=true;
    if (visible()) renderOps();
    try {
      const next=await load;
      if (!next || !Array.isArray(next.logins)) throw Error('诊断数据无法读取');
      snapshot=next;
      snapshotFailed=false;
    } catch {snapshotFailed=true;}
    finally {
      load=null;
      find('ops-refresh').disabled=false;
      if (visible()) renderOps();
    }
  }

  find('ops').addEventListener('click',event=>{
    const target=event.target.closest('button');
    if (!target) return;
    if (target.dataset.copyProject) void copyReport(target.dataset.copyProject);
    if (target.dataset.opsView) {view=target.dataset.opsView;renderOps();}
    if (target.dataset.recordKey) {
      selected=target.dataset.recordKey;
      renderOps();
      find('ops-attention').querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
    }
  });
  find('ops-refresh').addEventListener('click',refresh);
  find('ops-export').addEventListener('click',async event=>{
    const button=event.currentTarget;
    button.disabled=true;
    try{if(await request('ops-export'))toast('已保存本机诊断包，请核对内容后再分享。');}
    catch(error){toast(error.message||'诊断包保存失败');}
    finally{button.disabled=false;}
  });
  find('ops-copy').addEventListener('click',()=>void copyReport());
  const clock = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',
      day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const format = value => value!=null && Number.isFinite(new Date(value).getTime()) ? clock.format(new Date(value)) : '时间未知';
  function stockPage(page) {
    if (!page) return '';
    const stage = {opening:'正在打开页面',login:'登录页',erp_other:'快麦其他页面',rules_loading:'规则页加载中',
      waiting_list:'规则页等待接口',rules_page:'规则页',ready:'规则页已加载',outside:'未进入支持的快麦页面'}[page.stage];
    const login = {profile:page.stage==='ready'?'已沿用 Chrome 登录':'正在检查 Chrome 登录',
      restoring:'正在尝试工具箱登录记录',restored:'工具箱登录记录已复用',required:'快麦要求登录',login_completed:'已在登录页完成登录'}[page.loginReuse];
    return [page.host && '快麦域名 '+page.host, stage && '页面阶段 '+stage,
      '规则列表接口 '+(page.listStatus==null?'未收到响应':'HTTP '+page.listStatus), login].filter(Boolean).join(' · ');
  }
  function stockLines(stock) {
    const lines=[];
    const label = {pending:'等待执行',running:'执行中',stopping:'即将停止',review:'待核对',cancelled:'已停止',completed:'已完成',invalid:'记录异常'};
    lines.push('库存规则循环 · '+(label[stock.state]||'待确认'));
    if(stock.capacity)lines.push('自适应 · 最近占用 '+stock.capacity.used+' 条 · 上限 '+stock.capacity.limit+' 条'+(stock.capacity.waiting?' · 等待空位':''));
    if (stock.review) {
      const review=stock.review;
      const phase={watch:'跟进已受理任务',bind:'关联已受理任务',preflight:'提交前检查',submit:'提交及核对'}[review.step];
      lines.push([review.mode,review.position&&'队列第 '+review.position+' 条',
        review.number&&'规则编号 '+review.number,phase,review.percent!=null&&'最后进度 '+review.percent+'%']
        .filter(Boolean).join(' · '));
      if (review.reason) lines.push('暂停原因 · '+review.reason);
      if (review.canResume) lines.push(review.step==='preflight'?'读取规则后可从本条继续上传。':'读取规则后可继续跟进原任务。');
      if (review.startedAt || review.at) lines.push([review.startedAt&&'本条开始 '+format(review.startedAt),
        review.at&&'暂停 '+format(review.at)].filter(Boolean).join(' · '));
    }
    if (stock.next?.percent!=null) lines.push('跟进规则 '+stock.next.number+' · 任务进度 '+stock.next.percent+'% · 达到 80% 继续');
    if (stock.next?.readRetry || stock.next?.loginRecheck) lines.push(stock.next.reason,'下次只读重查 · '+format(stock.next.at));
    else if (stock.next?.at) lines.push([stock.next.retry?'重试':'下次执行',format(stock.next.at),
      stock.next.number && '规则编号 '+stock.next.number].filter(Boolean).join(' · '));
    if(stock.next?.retry && stock.next.reason)lines.push(stock.next.reason);
    if (stock.current) lines.push(`最近执行 第 ${stock.current.number} 轮 · 开始 ${format(stock.current.startedAt)}`);
    if (stock.counts) lines.push([
      stock.result ? `受理结果 第 ${stock.result.number} 轮 · 记录 ${format(stock.result.finishedAt)}` : '受理结果 旧记录未保存轮次和时间',
      `快麦已受理 ${stock.counts.accepted}/${stock.counts.total} 条`,
    ].join(' · '));
    return lines;
  }
  function localize(text) {
    return text.split('\n').map(line=>line.replace(/^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?)/,
      stamp=>{const date=Date.parse(stamp.replace(' ','T'));return Number.isFinite(date)?format(date):stamp;})
      .replace(/(idle|checking|current|available|unsupported|error|downloading|preparing|downloaded|installing) → (\w+)/,
        (_,from,to)=>(updateLabels[from]||from)+' → '+(updateLabels[to]||to))
      .replace(/(待检查|尚未检查|当前已是最新版本|已是最新版本|有新版可下载) → 正在检查 · 上一阶段 /,'$1 → 正在检查 · 等待间隔 ')).join('\n').trim();
  }

  function projects() {
    if (!snapshot) return [];
    const groups=new Map((snapshot.history?.projects||[]).map(item=>[item.tool,{...item,notes:[]}]));
    const ensure=tool=>{
      if (!groups.has(tool)) groups.set(tool,{tool,events:[],incidents:[],notes:[]});
      return groups.get(tool);
    };
    if(snapshot.stockSchedule) ensure('erp-stock-rules').notes.push(...stockLines(snapshot.stockSchedule));
    for(const issue of issues()) {
      if(!issue.tool || issue.key==='stock-loop') continue;
      const g=ensure(issue.tool);
      if(!g.incidents.some(row=>(row.message||row.error) && issue.detail?.includes(row.message||row.error))) {
        g.notes.push(issue.status+' · '+issue.detail);
      }
    }
    const run=snapshot.running;
    if(run?.tool) ensure(run.tool).notes.push(['执行中',format(run.since),run.action,run.step,stockPage(run.erpPage)].filter(Boolean).join(' · '));
    const priority=g=>g.tool==='erp-stock-rules'&&snapshot.stockSchedule?.state==='review'?2:Number(Boolean(g.incidents.length||g.notes.length));
    return [...groups.values()].sort((a,b)=>priority(b)-priority(a)||String(b.events[0]?.at||'').localeCompare(a.events[0]?.at||''));
  }

  function eventText(row,details=false) {
    const trace=row.stock;
    const outcome={slot:'等待空位',recover:'未提交，等待复查',recheck:'等待重查原任务',retry:'快麦忙，等待重试',accepted:'快麦已受理',watching:'已受理，跟进中',advanced:'已达到继续条件',
      linkSkipped:'确认框超时，未提交，本轮跳过',skipped:'快麦忙，本轮跳过',review:'暂停待核对',cancelled:'已停止'}[trace?.outcome];
    const phase={preflight:'提交前检查',submit:'提交',bind:'关联任务',watch:'跟进进度'}[trace?.phase];
    const line=[format(row.at),outcome||(row.ok?'已返回':'失败'),row.action,Number.isFinite(row.ms)&&row.ms+' ms',
      trace?.round&&'第 '+trace.round+' 轮',trace?.position&&'队列 '+trace.position+'/'+trace.total,
      trace?.number&&'规则 #'+trace.number,phase,trace?.limit?'自适应 · 占用 '+trace.used+' / '+trace.limit:trace?.byProgress?'80% 模式':trace?.minutes&&trace.minutes+' 分钟间隔',
      trace?.linkIssues?.length&&'打开确认框 '+trace.linkIssues.join(' → '),
      trace?.readRetry&&'进度重查 '+trace.readRetry,trace?.retry&&'重试 '+trace.retry,trace?.percent!=null&&trace.percent+'%',trace?.nextAt&&'下次 '+format(trace.nextAt),
      trace?.accepted&&['review','cancelled','recheck'].includes(trace.outcome)&&'快麦已受理',row.code&&'错误码 '+row.code].filter(Boolean);
    if(!details) return line.join(' · ');
    const info=[row.version&&'v'+row.version, row.id&&'任务编号 '+row.id,
      Number.isFinite(row.ms)&&'开始 '+format(Date.parse(row.at)-row.ms),row.source].filter(Boolean);
    const sequence=row.timeline?.map(p=>'+'+p.offset+'ms '+p.label).join(' → ');
    return [line.join(' · '),[row.kind,row.message||row.error||row.note].filter(Boolean).join(' · '),sequence?'过程 '+sequence:'',sequence?'': row.trail?.length?'步骤 '+row.trail.join(' → '):row.step&&'最后进度 '+row.step,
      row.screen&&'界面快照 '+row.screen,stockPage(row.erpPage),info.join(' · ')].filter(Boolean).join('\n');
  }

  function projectText(group,detailed) {
    const lines=[...group.notes];
    const shown=new Set();
    for(const incident of group.incidents.slice(0,detailed?10:3)) {
      const current=Date.parse(incident.at)>=Date.parse(snapshot.processStartedAt);
      const label=incident.stock?.outcome==='recheck'?'进度查询中断':current?'本次运行失败':'历史失败';
      lines.push(label+(incident.count>1?' · 共 '+incident.count+' 次，最早 '+format(incident.firstAt):''),
        eventText(incident,true));
      shown.add(incident.id);
      for(const entry of incident.prior||[]) {
        if(!shown.has(entry.id)) lines.push('此前 '+eventText(entry));
        shown.add(entry.id);
      }
    }
    const latest=group.events[0];
    if(latest?.ok && !shown.has(latest.id)) lines.push('最近 '+eventText(latest),stockPage(latest.erpPage));
    if(latest?.note && !group.notes.includes(latest.note))lines.push(latest.note);
    if(detailed) {
      const extra=group.events.filter(row=>row.ok && row!==latest && !shown.has(row.id));
      if(extra.length) lines.push('近期操作（从新到旧）',...extra.map(row=>eventText(row)));
    }
    return lines.filter(Boolean).join('\n');
  }

  function renderProjects() {
    const cards=projects().map(group=>{
      const card=element('section',null,'panel');
      const header=element('div',null,'panel-heading');
      const copy=button('复制本项目日志','button-quiet');
      copy.dataset.copyProject=group.tool;
      header.append(element('h2',toolName(group.tool)),copy);
      const log=element('pre',projectText(group,true),'ops-install-log');
      log.tabIndex=0;
      card.append(header,log);
      return card;
    });
    find('ops-projects').replaceChildren(...(cards.length?cards:[element('p',load?'正在读取…':'暂无项目记录。')]));
  }

  async function copyReport(tool) {
    await refresh();
    if(!snapshot) return toast('未能读取诊断，请重新检测。');
    const facts=machineFacts();
    const lines=['钊叔工具箱诊断（北京时间） '+format(snapshot.generatedAt),
      [facts[1][1],facts[0][1],facts[3][1],'Python '+facts[4][1].replace('已找到 · ',''),
       snapshot.processStartedAt&&'启动 '+format(snapshot.processStartedAt)].filter(Boolean).join(' · ')];
    if(snapshot.incomplete||snapshotFailed||snapshot.history?.incomplete) lines.push('部分日志写入或读取失败，请核对采集时间。');
    const groups=projects().filter(g=>tool?tool===g.tool:g.incidents.length||g.notes.length||g.events[0]?.stock?.outcome==='skipped');
    if(!tool && !groups.length) lines.push('当前没有可用的项目异常记录。');
    if(tool && !groups.length) return toast('项目记录已变化，请重新检测。');
    for(const group of groups) {
      const text=projectText(group,Boolean(tool));
      if(text) lines.push('','【'+toolName(group.tool)+'】',text);
    }
    if(!tool) {
      const faults=issues().filter(issue=>!issue.tool).map(issue=>issue.name+' · '+issue.detail);
      if(update?.status==='error'||snapshot.update?.pending) faults.push(updateText());
      if(faults.length) lines.push('','【本机环境】',...faults);
      const events=localize(snapshot.logs?.events||'').split('\n').filter(line=>/→ 检查失败|失败|ERR_/.test(line));
      if(events.length) lines.push('最近更新异常 · '+events.at(-1));
    }
    try {await navigator.clipboard.writeText(lines.join('\n'));toast('已复制诊断信息');}
    catch {toast('无法写入剪贴板，请重试。');}
  }

  return {
    open(focus){ if(focus==='machine')view='machine'; renderOps(); void refresh(); },
    setJob(value){
      const previous=job;
      if(previous?.tool!==value?.tool || previous?.action!==value?.action) jobMessage='';
      job=value;jobSourceReady=true;
      if(visible()){renderOps();if(previous&&!value)void refresh();}
    },
    setProgress(tool,message){if(job?.tool===tool){jobMessage=message;if(visible())renderOps();}},
    renderUpdate(value){update=value;if(visible())renderOps();}
  };
}
