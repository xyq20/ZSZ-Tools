const fs = require('node:fs/promises');
const {readFileSync, mkdirSync, writeFileSync, renameSync} = require('node:fs');
const path = require('node:path');
const {runtimePaths, runPython} = require('./monthly.cjs');
const {createErpStockSchedule, parseInterval} = require('./erp-stock-schedule.cjs');

const {isErpCookieDomain} = require('./kuaimai-origins.cjs');

function ruleKey(rule) {
  return JSON.stringify([rule.name, String(rule.priority), rule.created_at]);
}

function restoreSelection(file, rules) {
  let saved;
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return rules;
  }
  if (!Array.isArray(saved) || !saved.length) return rules;
  const preferred = new Map(saved.map((key,i)=>[key,i]));
  const counts = new Map();
  for (const rule of rules) {
    const key = ruleKey(rule);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return rules.map(rule => {
    const key = ruleKey(rule);
    return rule.manual_status === '启用' && preferred.has(key) && counts.get(key) === 1
      ? {...rule, selected: true, order:preferred.get(key)}
      : rule;
  });
}

function selectedRules(rules, numbers) {
  if (!Array.isArray(numbers) || !numbers.length || new Set(numbers).size !== numbers.length ||
      numbers.some(number => !Number.isSafeInteger(number) || number < 1 || number > rules.length)) {
    throw Error('请选择有效的库存规则。');
  }
  const selected = numbers.map(number => rules[number - 1]);
  if (selected.some(rule => rule.manual_status !== '启用')) {
    throw Error('所选规则中有未启用手动上传的规则。');
  }
  return selected;
}

function chromeCookies(cookies) {
  return cookies.filter(cookie => isErpCookieDomain(cookie.domain)).map(cookie => {
    const {name, value, domain, path: cookiePath, httpOnly, secure, sameSite, expirationDate} = cookie;
    const policy = {strict: 'Strict', lax: 'Lax', no_restriction: 'None'}[sameSite];
    return {
      name, value, domain, path: cookiePath || '/', httpOnly, secure,
      ...(policy && {sameSite: policy}),
      ...(expirationDate && {expires: expirationDate}),
    };
  });
}

function createErpStockRulesTool({app, win, dialog, shell, getCookies, progress, onPage = () => {}, notifySchedule = () => {},
  runner = runPython, now = Date.now}) {
  const root = path.join(app.getPath('userData'), 'erp-stock-rules');
  const output = path.join(root, '全部上传规则.csv');
  const selection = path.join(root, 'last-selection.json');
  const home = app.getPath('home');
  const support = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : path.join(home, 'Library', 'Application Support');
  const existing = path.join(support, 'ERP Excel Sync', 'ChromeProfile');
  const paths = {
    ...runtimePaths(app),
    bridge: path.join(app.isPackaged ? process.resourcesPath : __dirname, 'erp-stock-rules-python', 'bridge.py'),
  };
  let catalog = null;

  async function execute(job, onProgress = data => progress(data.message)) {
    const hasExisting = await fs.stat(existing).then(entry => entry.isDirectory(), () => false);
    const profile = hasExisting ? existing : path.join(root, 'chrome');
    const cookies = job.action==='watch' && !job.restoreLogin ? [] : await getCookies().then(chromeCookies, () => []);
    return runner(paths, {...job, profile, cookies}, data => {
      if (data.erpPage) onPage(data.erpPage);
      if (job.action === 'watch' || typeof data.message === 'string') onProgress(data);
    }, {label: '库存规则'});
  }

  async function uploadOne(job, {done,total}) {
    const publish = message => progress(message, {ruleBatch:{action:'upload', total, done, phase:'running'}});
    publish('正在核对快麦会话和规则清单…');
    return execute({...job,recoverBeforeSubmit:true}, data => publish(data.message));
  }

  let cancelFile;
  function stopWatch() {
    if (cancelFile) writeFileSync(cancelFile,'');
  }
  win?.once?.('closed',stopWatch);
  async function watch(job, onPercent) {
    const dir = await fs.mkdtemp(path.join(root,'watch-'));
    cancelFile = path.join(dir,'stop');
    try {
      if (schedule.status()?.state !== 'pending') return;
      return await execute({...job,cancelFile}, data=>onPercent(data.percent));
    } finally {
      cancelFile = null;
      await fs.rm(dir,{force:true,recursive:true});
    }
  }
  const schedule = createErpStockSchedule({
    watch, stopWatch,
    file:path.join(root, 'schedule.json'), execute:uploadOne, now,
    notify:status=>{
      if(status.canResume)catalog=null;
      notifySchedule(status);
    },
  });
  const autoHint='按所选顺序提交，快麦最多同时处理 5 条。任务满时等待空位，快麦限制收紧时自动减少并行数。';
  const describeRules = rules => rules.map(rule => `${rule.number}. ${rule.name}（优先级 ${rule.priority} · ${rule.created_at}）`).join('\n');

  return {
    async list() {
      // A cancelled watcher can still hold the profile while its Python process exits.
      if (schedule.isChecking()) await schedule.waitForCancelledWatch();
      if (schedule.isChecking()) throw Error('请先停止当前任务监控。');
      catalog = null;
      catalog = await execute({action: 'list', output});
      return restoreSelection(selection, catalog.rules);
    },
    saveSelection(numbers) {
      if (!catalog) throw Error('请先读取库存规则。');
      const keys = Array.isArray(numbers) && numbers.length === 0
        ? []
        : selectedRules(catalog.rules, numbers).map(ruleKey);
      mkdirSync(root, {recursive:true,mode:0o700});
      const temporary = selection + '.tmp';
      writeFileSync(temporary, JSON.stringify(keys), {mode:0o600,flush:true});
      renameSync(temporary, selection);
    },
    async preview(numbers) {
      if (!catalog) throw Error('请先读取库存规则。');
      selectedRules(catalog.rules, numbers);
      let done = 0;
      const publish = (message,phase) => progress(message,{ruleBatch:{action:'preview',total:numbers.length,done,phase}});
      const job = {action:'preview', numbers, fingerprint:catalog.fingerprint, session:catalog.session};
      publish('正在准备预检…','running');
      try {
        const result = await execute(job, ({message,row}) => {
          if (row?.status === '已核对并取消') done++;
          publish(message,'running');
        });
        done = result.rows.filter(row => row.status === '已核对并取消').length;
        publish(result.complete ? '预检完成' : result.error, result.complete ? 'complete' : 'stopped');
        return result;
      } catch (error) {
        publish(error.message,'stopped');
        throw error;
      }
    },
    async upload(numbers, value) {
      if (!catalog) throw Error('请先读取库存规则。');
      const selected = selectedRules(catalog.rules,numbers);
      const minutes = ['adaptive','progress'].includes(value) ? value : parseInterval(value);
      const prior = schedule.status();
      if (['pending','running','stopping'].includes(prior?.state)) throw Error('请先停止当前上传任务。');
      const warning=prior?.canResume?'将替换暂停的队列，从头上传，可能重复提交。若要续接，请取消并选择「继续跟进原任务」。\n\n':'';
      const confirmation = await dialog.showMessageBox(win, {
        type:'question', buttons:['取消','确认上传'], defaultId:0, cancelId:0,
        message:'按顺序上传所选的 ' + selected.length + ' 条规则？',
        detail:warning+'快麦忙时每 5 分钟重试同一条，直至受理或手动停止。\n'+(minutes==='adaptive'? autoHint+'本次只执行一轮。\n\n'+describeRules(selected):minutes==='progress'
          ? '本次只执行一轮，第一条立即开始，当前任务达到 80% 后继续下一条。\n\n'+describeRules(selected)
          : '本次只执行一轮，第一条立即开始，之后每隔 ' + minutes + ' 分钟执行下一条。\n\n' + describeRules(selected)),
      });
      if (confirmation.response !== 1) return null;
      schedule.schedule(minutes,selected,catalog.fingerprint,catalog.session,'once');
      catalog = null;
      const state = await schedule.runDue();
      if (state?.state === 'completed' && state.results.every(row=>row.status==='快麦已受理')) {
        return {complete:true,rows:state.results};
      }
      return {schedule:state ?? schedule.status()};
    },
    async reveal() {
      await fs.access(output);
      shell.showItemInFolder(output);
    },
    scheduleStatus: schedule.status,
    scheduleDue: schedule.isDue,
    runScheduled: schedule.runDue,
    cancelSchedule: schedule.cancel,
    async resumeSchedule() {
      const prior=schedule.status();
      if (!prior?.canResume) throw Error('当前没有可以继续跟进的原任务。');
      if (!catalog) throw Error('请先点击「读取规则」核对登录和规则清单。');
      const current=prior.rules[prior.index];
      const mode=prior.mode==='once'?'本轮结束后停止。':'本轮结束后继续循环。';
      const answer=await dialog.showMessageBox(win,{
        type:'question',buttons:['取消',prior.recovery?'从本条继续上传':'继续跟进'],defaultId:0,cancelId:0,
        message:(prior.recovery?'从未提交的规则继续上传第 ':'继续跟进第 ')+prior.round.number+' 轮的「'+current.name+'」？',
        detail:(prior.recovery?'将提交当前规则，按原队列继续，不重传前面的规则。':'先查询原任务，不重复提交当前规则。达到 80% 后按原队列继续上传。')+mode+
          '\n使用暂停时保存的顺序，不使用新勾选的规则。\n\n'+describeRules(prior.rules),
      });
      return answer.response===1 ? schedule.resume(catalog.fingerprint,catalog.session) : null;
    },
    cancelRetry() {
      const current = schedule.status();
      if ((!current?.retry && !current?.recovery) || current.state !== 'pending') return false;
      schedule.cancel();
      return true;
    },
    updateScheduleInterval: schedule.updateInterval,
    async saveSchedule(numbers, value) {
      if (!catalog) throw Error('请先读取库存规则。');
      const rules = selectedRules(catalog.rules,numbers);
      const minutes = ['adaptive','progress'].includes(value) ? value : parseInterval(value);
      const prior=schedule.status();
      const replacing = prior?.state === 'pending';
      const result = await dialog.showMessageBox(win, {
        type:'question', buttons:['取消', '启用循环'], defaultId:0, cancelId:0,
        message:minutes==='adaptive'?'自适应循环上传 '+rules.length+' 条规则？':minutes==='progress'?`按以下顺序循环上传 ${rules.length} 条规则？`:`每隔 ${minutes} 分钟上传一条，循环执行所选的 ${rules.length} 条规则？`,
        detail:[prior?.canResume?'将替换暂停的队列，从头上传，可能重复提交。若要续接，请取消并选择「继续跟进原任务」。':'',replacing ? '将替换当前任务，从第一条重新开始。' : '',
          minutes==='adaptive'?autoHint+'最后一条受理后回到第一条。':minutes==='progress'?'立即开始，当前任务达到 80% 即执行下一条，最后一条达到 80% 后回到第一条。':
          '第一条立即开始，最后一条之后按相同间隔回到第一条，直到停止。',
          '快麦任务忙时每 5 分钟重试当前规则，直至受理或停止。请保持电脑唤醒、工具箱运行及快麦登录。', describeRules(rules)].filter(Boolean).join('\n\n'),
      });
      if (result.response !== 1) return null;
      return schedule.schedule(minutes,rules,catalog.fingerprint,catalog.session);
    },
  };
}

module.exports = {createErpStockRulesTool, selectedRules};
