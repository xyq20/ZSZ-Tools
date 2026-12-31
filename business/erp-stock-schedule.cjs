const fs = require('node:fs');
const path = require('node:path');

const STATES = ['pending', 'running', 'stopping', 'review', 'cancelled', 'completed'];
const READ_RETRY_MINUTES = [1, 3, 5];
const RETRY_MS = 5 * 60_000;
const CHROME_DELAYS = [15,30,60];
const RECOVERY = {
  CAPACITY_READ:[15,30,60],
  CHROME_START:CHROME_DELAYS, CHROME_TIMEOUT:CHROME_DELAYS, CHROME_LOCK:CHROME_DELAYS,
  CHROME_MISSING:[], CHROME_DENIED:[], ACCOUNT_LOGIN:[60], ACCOUNT_READ:[60], ACCOUNT_DENIED:[],
};
const LINK_SKIPPED = '确认框超时，未提交，本轮跳过';
// Saved rounds keep the wording of the limit they were skipped under.
const isSkipped = status => status === LINK_SKIPPED || /^重试.+次仍未受理，本轮跳过$/.test(status);
const busyMessage = attempt => `快麦任务忙，5 分钟后重试当前规则（第 ${attempt} 次，直至受理或手动停止）。`;
const validTime = value => Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime());
const validRound = value => Number.isSafeInteger(value?.number) && value.number >= 1 && validTime(value.startedAt);

function parseInterval(value=10) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
    throw Error('请输入大于 0 的整数分钟数。');
  }
  const minutes = Number(value);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || !validTime(Date.now() + minutes * 60_000)) {
    throw Error('请输入有效的正整数分钟数。');
  }
  return minutes;
}

function validTask(task) {
  return Number.isSafeInteger(task?.id) && task.id > 0 && validTime(task.opTime) &&
    typeof task.host === 'string' && /^(?:vip)?erp[a-z]?[0-9]*\.superboss\.cc$/.test(task.host) &&
    Number.isFinite(task.percent) && task.percent >= 0 && task.percent <= 100;
}

const MAX_ACTIVE=5;
const CAPACITY_POLL_MS=15_000;
const PROBE_DELAY_MS=30*60_000;
const validLimit=value=>Number.isInteger(value)&&value>=1&&value<=MAX_ACTIVE;
function validatePool(pool,rules) {
  return validLimit(pool.limit) && validTime(pool.probeAt) && Array.isArray(pool.jobs) &&
    pool.jobs.length<=MAX_ACTIVE && new Set(pool.jobs.map(j=>j.id)).size===pool.jobs.length &&
    pool.jobs.every(j=>validTask(j)&&rules.some(r=>r.number===j.number));
}

// Only one browser submits at a time. The server runs the accepted tasks concurrently.
function reconcile(pool,view) {
  if(!Number.isSafeInteger(view?.used)||view.used<0||!Array.isArray(view.live)||
    typeof view.duplicate!=='boolean'||view.live.length>view.used||
    new Set(view.live).size!==view.live.length||view.live.some(id=>!pool.jobs.some(j=>j.id===id))){
    throw Error('快麦并行任务信息无效，请核对任务中心。');
  }
  return {...pool,jobs:pool.jobs.filter(j=>view.live.includes(j.id)),used:view.used,waiting:false};
}

function createErpStockSchedule({file, execute, notify, now = Date.now, watch, stopWatch}) {
  let checking = false;
  let watchDone;
  let plan = null;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version === 1) {
      // Version 1 approved entire batches on a different cadence. Require a new start.
      if (saved.state === 'pending') {
        saved.state = 'cancelled';
        saved.message = '旧版整轮定时已停止。请读取规则并确认逐条上传间隔后重新启用。';
      }
      Object.assign(saved, {version:2, mode:'continuous', index:0, minutes:10, retry:0});
    }
    if (saved.version !== 2 || !['once','continuous'].includes(saved.mode) ||
        !Number.isSafeInteger(saved.index) || saved.index < 0 || !Number.isSafeInteger(saved.minutes) || !STATES.includes(saved.state) ||
        !validTime(saved.nextAt) ||
        (saved.results !== undefined && !Array.isArray(saved.results)) ||
        typeof saved.fingerprint !== 'string' || typeof saved.session !== 'string' ||
        !Array.isArray(saved.rules) || !saved.rules.length || saved.index >= saved.rules.length ||
        !Number.isSafeInteger(saved.retry) || saved.retry < 0 ||
        saved.rules.some(rule => !Number.isSafeInteger(rule.number) || rule.number < 1 ||
          typeof rule.name !== 'string' || typeof rule.created_at !== 'string') ||
        new Set(saved.rules.map(rule => rule.number)).size !== saved.rules.length) {
      throw Error('Invalid schedule');
    }
    parseInterval(saved.minutes);
    if(saved.adaptive && (saved.byProgress||saved.task||!validatePool(saved.pool,saved.rules)))throw Error('Invalid pool');
    if (saved.task && (!saved.byProgress || saved.retry || !validTask(saved.task) ||
        saved.results?.[saved.index]?.number !== saved.rules[saved.index].number ||
        saved.results[saved.index].status !== '快麦已受理')) throw Error('Invalid task');
    if (saved.loginCheck != null && (!saved.task || !['pending','done'].includes(saved.loginCheck))) {
      throw Error('Invalid login check');
    }
    if (saved.readRetry != null && (!Number.isInteger(saved.readRetry) || saved.readRetry < 0 ||
        saved.readRetry > READ_RETRY_MINUTES.length || (saved.readRetry && !saved.task))) throw Error('Invalid read retry');
    if (saved.recovery && (saved.task || !Object.hasOwn(RECOVERY,saved.recovery.code) ||
        ![saved.recovery.chrome,saved.recovery.account].every(n=>Number.isSafeInteger(n)&&n>=0) ||
        saved.results?.[saved.index]?.number!==saved.rules[saved.index].number ||
        saved.results[saved.index].status!=='未提交')) throw Error('Invalid recovery');
    if ((saved.state === 'pending' && (saved.index || saved.retry || saved.recovery || saved.pool?.waiting)) || saved.task) {
      if (!validRound(saved.round) ||
          !validTime(saved.ruleStartedAt) || saved.resultRound?.number !== saved.round.number ||
          !saved.rules.slice(0,saved.index).every((rule,i) =>
            saved.results?.[i]?.number === rule.number &&
            (saved.results[i].status === '快麦已受理' || isSkipped(saved.results[i].status)))) {
        throw Error('Invalid rule position');
      }
      if (saved.retry && !saved.recovery && saved.state==='pending' && !saved.message?.includes('直至受理')) saved.message = busyMessage(saved.retry);
    }
    if (!validRound(saved.round)) delete saved.round;
    if (!validRound(saved.resultRound) || !validTime(saved.resultRound.finishedAt)) delete saved.resultRound;
    plan = ['running','stopping'].includes(saved.state)
      ? {...saved, state: 'review', message: '上次定时执行中断，结果待核实。请先到快麦核对。'}
      : saved;
  } catch (error) {
    if (error.code !== 'ENOENT') plan = {state:'invalid', message:'无法读取本机定时记录，请重新设置。'};
  }

  function canResume() {
    if (plan?.state==='review' && plan.reviewStep==='preflight' && plan.recovery && !plan.task) return true;
    // Also recognize the last v0.4.99 read interruption. Never revive an unbound submission.
    return Boolean(plan?.state==='review' && plan.task && plan.reviewStep==='watch' &&
      (plan.readPaused===true || plan.message?.startsWith('已受理，进度待核实。快麦任务中心连续 3 次查询失败')));
  }

  function status() {
    if (!plan) return null;
    const {state, nextAt, minutes, rules, message, results, round, resultRound} = plan;
    const {mode, index, retry} = plan;
    return {state, nextAt, minutes, rules, message, results, round, resultRound, mode, index, retry,
      ...(plan.loginCheck==='pending' && state==='pending' && {loginRecheck:true}),
      ...(plan.adaptive && {adaptive:true,capacity:{used:plan.pool.used,limit:plan.pool.limit,waiting:plan.pool.waiting}}),
      ...(plan.recovery && {recovery:plan.recovery}),
      ...(canResume() && {canResume:true}), ...(plan.readRetry && {readRetry:plan.readRetry}),
      byProgress:plan.byProgress, percent:plan.task?.percent, reviewAt:plan.reviewAt,
      reviewStep:plan.reviewStep, ruleStartedAt:plan.ruleStartedAt};
  }

  function save(next) {
    if (next.state==='review') {
      next.reviewAt=now();
      next.reviewStep=next.task?'watch':next.reviewStep||'submit';
    }
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(next), {mode: 0o600, flush:true});
    fs.renameSync(temp, file);
    plan = next;
    const publicState = status();
    notify(publicState);
    return publicState;
  }

  function nextRun(minutes, slot, earliest) {
    const intervalMs = minutes * 60_000;
    const intervals = Math.max(1, Math.ceil((earliest - slot) / intervalMs));
    const nextAt = slot + intervals * intervalMs;
    if (!Number.isFinite(new Date(nextAt).getTime())) throw Error('间隔太长，请缩短后重试。');
    return nextAt;
  }

  function afterRule(active, result) {
    const {rules, index, round} = active;
    const number = rules[index].number;
    const row = result.rows?.[0];
    if (result.rows?.length !== 1 || row?.number !== number) {
      throw Error('快麦返回的规则编号不符，结果待核实。');
    }
    const stopping = plan.state === 'stopping';
    const finishedAt = now();
    const results = rules.map((rule, i) => {
      if (i < index) return active.results[i];
      return i === index ? row : {number:rule.number, status:'未处理'};
    });
    const next = {...active, results, resultRound:{...round, finishedAt}, retry:0};
    delete next.recovery;
    if(active.adaptive && result.capacity)next.pool=reconcile(active.pool,result.capacity);
    if(result.waiting){
      if(!active.adaptive || !result.capacity || result.task || result.preflight || result.retry || result.complete!==false ||
          row.status!=='等待空位'||(!result.capacity.duplicate && next.pool.used<next.pool.limit))throw Error('空位检查结果冲突。');
      if(stopping)return {...next,state:'cancelled',message:'已停止等待，当前规则未提交。'};
      next.pool.waiting=true;
      const reason=result.capacity.duplicate?'同名规则仍在执行':'并行任务已满';
      return {...next,state:'pending',retry:active.retry,nextAt:finishedAt+CAPACITY_POLL_MS,
        message:reason+'，15 秒后重新查询，不重复提交。'};
    }
    if (result.preflight) {
      if (!Object.hasOwn(RECOVERY,result.preflight) || result.complete!==false || result.retry ||
          result.task || result.linkTimeout || row.status!=='未提交') {
        throw Error('提交前检查结果冲突，请先核对快麦任务。');
      }
      const code=result.preflight;
      const recovery={chrome:0,account:0,...active.recovery,code};
      const field=code.startsWith('CHROME_')?'chrome':'account';
      const seconds=RECOVERY[code][recovery[field]];
      const message='本条未提交。'+result.error;
      if(stopping) return {...next,state:'cancelled',message:'已停止，本条未提交。'};
      if(!seconds) return {...next,state:'review',reviewStep:'preflight',recovery,message};
      recovery[field]++;
      return {...next,state:'pending',recovery,retry:active.retry,nextAt:finishedAt+seconds*1000,
        message:message+seconds+' 秒后重新检查当前规则（'+recovery[field]+'/'+RECOVERY[code].length+'）。'};
    }
    if (result.linkTimeout === true) {
      // Only the pre-confirmation path may mark a rule as safe to skip.
      if (result.complete !== false || result.retry || result.task || row.status !== '未提交' ||
          !Array.isArray(row.linkIssues) || row.linkIssues.length !== 2) {
        throw Error('无法确认本条是否已提交，请到快麦核对。');
      }
      if (stopping) return {...next,state:'cancelled',message:'本条未提交，已停止上传。'};
      results[index] = {...row,status:LINK_SKIPPED};
      return advance(next,finishedAt);
    }
    if (result.retry) {
      const retry = result.retry;
      if (result.complete || retry.code !== '20030013' ||
          retry.number !== number || row.status !== '等待重试') {
        throw Error('快麦重试结果不符，请先核对。');
      }
      if (stopping) {
        results[index] = {number, status:'未提交'};
        return {...next, state:'cancelled', message:'已停止上传。'};
      }
      if(active.adaptive){
        // The ERP has explicitly refused this submission. Remember the observed lower ceiling.
        next.pool.limit=Math.max(1,Math.min(next.pool.limit-1,result.capacity?.used||1));
        next.pool.probeAt=finishedAt+PROBE_DELAY_MS;
      }
      const attempt = active.retry + 1;
      return {...next, state:'pending', retry:attempt, nextAt:finishedAt + RETRY_MS,
        message:busyMessage(attempt)+(result.busyDetail||'')};
    } else if (result.complete !== true || row.status !== '快麦已受理') {
      return {...next, state:'review',reviewStep:row.status==='快麦已受理'?'bind':'submit', message:result.error || '上传结果待核实，请到快麦核对。'};
    }
    if (stopping) return {...next, state:'cancelled', message:'本条已受理，已停止上传。'};
    if(active.adaptive){
      if(!result.capacity || !validTask(result.task) || result.capacity.duplicate || next.pool.used>=next.pool.limit ||
          next.pool.jobs.some(j=>j.id===result.task.id||j.number===number)){
        return {...next,state:'review',reviewStep:'bind',message:'已受理，未能核实并行任务，请在快麦核对。'};
      }
      next.pool.jobs.push({...result.task,number});
      next.pool.used++;
      const advanced=advance(next,finishedAt);
      if(advanced.state==='pending' && next.pool.used>=next.pool.limit)advanced.nextAt=finishedAt+CAPACITY_POLL_MS;
      return advanced;
    }
    if (active.byProgress && !result.retry) {
      if (!validTask(result.task)) return {...next,state:'review',reviewStep:'bind',message:'已受理，未能定位快麦任务，请核对。'};
      results[index] = {...row,percent:result.task.percent};
      if (result.task.percent < 80) {
        return {...next,task:result.task,state:'pending',nextAt:finishedAt,message:''};
      }
    }
    return advance(next, finishedAt);
  }

  function advance(next, finishedAt) {
    const {rules,index,mode,results} = next;
    const last = index + 1 === rules.length;
    const skipped = results.filter(item=>isSkipped(item.status)).length;
    const summary = skipped ? `本轮已跳过 ${skipped} 条，详见受理记录。` : '';
    if (last && mode === 'once') {
      return {...next, state:'completed', message:summary || '本批规则均已受理。'};
    }
    // Anchor to the actual start of each rule. Skip missed slots instead of catching up in a burst.
    const nextAt = next.byProgress || next.adaptive ? finishedAt : nextRun(next.minutes,next.ruleStartedAt,finishedAt);
    return {...next, state:'pending', index:last ? 0 : index + 1, nextAt,
      message:summary || (last ? '本轮规则均已受理。' : '')};
  }

  // While waiting, only query the bound task. A restart can safely resume this read.
  async function checkTask() {
    const {task, index, rules, session} = plan;
    const restoreLogin = plan.loginCheck === 'pending';
    const current = () => plan.state === 'pending' && plan.task?.id === task.id;
    const update = (percent, host = task.host) => {
      if (!current()) return;
      const updated = {...task, percent, host};
      if (!validTask(updated)) throw Error('快麦任务进度无效。');
      const results = plan.results.map((row,i)=>i === index ? {...row,percent} : row);
      const next = {...plan, results, task:updated, readRetry:0, message:''};
      if (restoreLogin) next.loginCheck = 'done';
      if (percent >= 80) {
        delete next.loginCheck;
        delete next.task;
        save(advance(next, now()));
      } else if (percent !== plan.task.percent || plan.readRetry || restoreLogin) save(next);
    };
    checking = true;
    try {
      const result = await watch({action:'watch',task,session,name:rules[index].name,
        ...(restoreLogin && {restoreLogin:true, fingerprint:plan.fingerprint})}, percent=>{
        if (percent < 80) update(percent);
      });
      if (current() && !result?.cancelled) {
        if (result?.id !== task.id) throw Error('快麦任务编号变化。');
        if (result.readFailure || result.loginRequired) {
          const attempt=plan.readRetry||0;
          const minutes=READ_RETRY_MINUTES[attempt];
          if (result.sessionRejected === true && result.loginRequired && !plan.loginCheck) {
            // One session check per accepted task, including across restarts. No upload fallback.
            save({...plan,loginCheck:'pending',readRetry:0,nextAt:now()+60_000,
              message:result.loginRequired+'1 分钟后尝试复用现有登录，只查询原任务。'});
          } else if (!result.loginRequired && minutes && !restoreLogin) {
            // Retain the binding, not the upload job. This timer can only enter checkTask().
            save({...plan,readRetry:attempt+1,nextAt:now()+minutes*60_000,
              message:result.readFailure+'。仅重查原任务进度（'+(attempt+1)+'/'+READ_RETRY_MINUTES.length+'）。'});
          } else {
            const reason=result.loginRequired || result.readFailure+(restoreLogin?'。登录复查未完成。':'。自动重查已用完。');
            save({...plan,state:'review',loginCheck:restoreLogin?'done':plan.loginCheck,readPaused:true,
              message:'快麦已受理。'+reason});
          }
        } else update(result.percent, restoreLogin ? result.host : task.host);
      }
    } catch (error) {
      if (current()) save({...plan,state:'review',message:'已受理，进度待核实。'+error.message});
    } finally {
      checking = false;
    }
    return status();
  }

  async function runDue() {
    const instant = now();
    if (checking || plan?.state !== 'pending' || instant < plan.nextAt) return;
    if (plan.task) {
      watchDone = checkTask();
      return watchDone;
    }
    const startRound = plan.index === 0 && !plan.retry && !plan.recovery && !plan.pool?.waiting;
    const round = startRound ? {number:(plan.round?.number ?? 0) + 1, startedAt:instant} : plan.round;
    const active = {...plan, round, ruleStartedAt:instant,
      state:'running', message:'正在核对快麦会话和规则清单。'};
    if(active.adaptive && active.pool.limit<MAX_ACTIVE && instant>=active.pool.probeAt){
      active.pool={...active.pool,limit:active.pool.limit+1,probeAt:instant+PROBE_DELAY_MS};
    }
    try {
      save(active);
    } catch (error) {
      plan = {...active, state:'review', message:'定时记录无法保存，本条未执行。'};
      notify(status());
      throw error;
    }
    let final;
    try {
      const result = await execute({
        action:'upload', numbers:[active.rules[active.index].number],
        fingerprint:active.fingerprint, session:active.session, ...(active.byProgress || active.adaptive ? {track:true} : {}),
        ...(active.adaptive && {capacity:{limit:active.pool.limit,jobs:active.pool.jobs}}),
      }, {done:active.index,total:active.rules.length});
      final = afterRule(active, result);
    } catch (error) {
      final = {...active, recovery:undefined, state:'review', message:error.message + ' 如已点击确定，请先到快麦核对。'};
    }
    try {
      save(final);
    } catch {
      plan = {...final, state:'review', message:'结果保存失败，请核对后再安排下一批。'};
      notify(status());
    }
    return status();
  }

  return {
    status,
    isChecking: () => checking,
    waitForCancelledWatch: () => checking && plan?.state==='cancelled' ? watchDone : undefined,
    isDue: () => !checking && plan?.state === 'pending' && now() >= plan.nextAt,
    schedule(value, rules, fingerprint, session, mode='continuous') {
      if (!['once','continuous'].includes(mode)) throw Error('无效的上传任务。');
      if (['running','stopping'].includes(plan?.state)) throw Error('当前规则正在执行。');
      if (checking || (plan?.state === 'pending' && plan.task)) throw Error('请先停止当前任务监控。');
      const byProgress = value === 'progress';
      const adaptive=value==='adaptive';
      const minutes = byProgress || adaptive ? 10 : parseInterval(value);
      return save({version:2, mode, minutes, byProgress, index:0, retry:0, state:'pending',
        ...(adaptive && {adaptive:true,pool:{limit:MAX_ACTIVE,jobs:[],used:0,probeAt:0,waiting:false}}),
        nextAt:now(), rules, fingerprint, session});
    },
    resume(fingerprint,session) {
      if (checking || !canResume()) throw Error('当前没有可以继续跟进的原任务。');
      if (!session || !fingerprint || session!==plan.session || fingerprint!==plan.fingerprint)
        throw Error('快麦账号或规则清单已变化，请核对原任务。');
      return save({...plan,state:'pending',nextAt:now(),readRetry:0,readPaused:false,
        ...(plan.adaptive && {adaptive:true,capacity:{used:plan.pool.used,limit:plan.pool.limit,waiting:plan.pool.waiting}}),
      ...(plan.recovery && {recovery:{code:plan.recovery.code,chrome:0,account:0}}),
        reviewStep:undefined,reviewAt:undefined,message:''});
    },
    updateInterval(value) {
      if (plan?.state !== 'pending' || plan.byProgress || plan.adaptive) throw Error('当前没有可调整的上传任务。');
      const minutes = parseInterval(value);
      if (minutes === plan.minutes) return status();
      const nextAt = !plan.retry && !plan.recovery && validTime(plan.ruleStartedAt) ? Math.max(now(),plan.ruleStartedAt + minutes * 60_000) : plan.nextAt;
      return save({...plan,minutes,nextAt,message:plan.retry||plan.recovery ? plan.message : '间隔已更新。'});
    },
    cancel() {
      if (plan?.state === 'running') {
        return save({...plan, state:'stopping', message:'当前规则结束后停止。'});
      }
      if (plan?.state !== 'pending') throw Error('当前没有等待执行的上传任务。');
      if (checking) stopWatch?.();
      const results = plan.results?.map(row=>row.status==='等待重试' ? {...row,status:'未提交'} : row);
      return save({...plan, results, state:'cancelled', task:undefined, recovery:undefined, loginCheck:undefined, retry:0, readRetry:0, message:plan.task?'已停止跟进，快麦已受理的任务仍会继续。':undefined});
    },
    runDue,
  };
}

module.exports = {createErpStockSchedule, parseInterval};
