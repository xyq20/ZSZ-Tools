const fs = require('node:fs');
const path = require('node:path');
const { browserPath } = require('./taobao.cjs');
const { createTaobaoLoginState } = require('./taobao-login-state.cjs');

const defaults = require('../modules/taobao-soutu/defaults.json');
const materialOrigin = new URL(defaults.materialUrl).origin;

let bundle;
function loadCore() {
  bundle ??= Promise.all([
    import('../modules/taobao-soutu/browser.mjs'),
    import('../modules/taobao-soutu/materials.mjs'),
    import('../modules/taobao-soutu/state.mjs'),
    import('../modules/taobao-soutu/workflow.mjs'),
  ]).then(parts => Object.assign({}, ...parts));
  return bundle;
}

function createTaobaoSoutuTool({ app, win, dialog, shell, safeStorage, progress, getModelKey, fetchModel,
  coreLoader = loadCore, findBrowser = browserPath, platform = process.platform }) {
  const runtime = path.join(app.getPath('userData'), 'taobao-soutu');
  const suggested = process.platform === 'win32' ? '\\\\GONGXIANG\\美工文件\\搜推素材' : defaults.source;
  let source;
  let groups = [];
  let ready;
  let pendingReviewKey;
  let context;
  let material;
  let loginState;

  const config = () => ({ ...defaults, source });

  async function browser() {
    if (context && material && !material.page.isClosed()) return material;
    const core = await coreLoader();
    if (!context) {
      const executablePath = findBrowser();
      if (!executablePath) throw Error('请先安装 Google Chrome 或 Microsoft Edge。');
      const opened = await core.launchBrowser(runtime, { ...config(), executablePath, restorePreviousSession: platform === 'darwin' });
      const savedLogin = platform !== 'darwin' && safeStorage ? createTaobaoLoginState({
        context: opened,
        file: path.join(runtime, 'session-cookies.bin'),
        encryption: safeStorage,
        onError: message => progress(message),
      }) : null;
      context = opened;
      loginState = savedLogin;
      opened.on('close', () => {
        savedLogin?.stop();
        if (context === opened) {
          context = null;
          material = null;
          ready = null;
          loginState = null;
        }
      });
      await savedLogin?.restore();
      if (context !== opened) throw Error('独立 Chrome 窗口已关闭');
      savedLogin?.start();
    }
    const opened = context;
    const savedLogin = loginState;
    const page = opened.pages()[0] ?? await opened.newPage();
    if (savedLogin) {
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame() && new URL(frame.url()).origin === materialOrigin) void savedLogin.save();
      });
    }
    material = new core.MaterialPage(page, config());
    return material;
  }

  async function cleanup() {
    const opened = context;
    const savedLogin = loginState;
    context = null;
    material = null;
    ready = null;
    loginState = null;
    try {
      await savedLogin?.flush();
    } finally {
      await opened?.close();
    }
  }

  async function scan() {
    if (!source) return null;
    groups = await (await coreLoader()).scanMaterials(source);
    return {
      source,
      rows: groups.map(({ key, color, images, issue }) => ({ key, color, count: images.length, issue })),
    };
  }

  async function login() {
    const page = await browser();
    await page.page.bringToFront();
    if (page.page.url() === 'about:blank') {
      await page.page.goto(defaults.materialUrl, { waitUntil: 'domcontentloaded' });
    }
    try {
      await page.checkAccess();
      await page.enter();
      await loginState?.save();
      return { message: '千牛素材中心已就绪，后续操作会复用该会话。' };
    } catch (error) {
      if (!error.message.includes('会话未登录或已过期')) throw error;
      return { message: '请在专用浏览器中登录要发布的店铺，再回到工具箱核对商品。' };
    }
  }

  async function choose() {
    const result = await dialog.showOpenDialog(win, {
      title: '选择共享盘里的「搜推素材」文件夹',
      buttonLabel: '读取素材',
      properties: ['openDirectory'],
      ...(fs.existsSync(source ?? suggested) ? { defaultPath: source ?? suggested } : {}),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    source = result.filePaths[0];
    ready = null;
    return scan();
  }

  async function withBatch(operation, total, work) {
    let count = 0;
    const report = (message, stage = 'active', confirmed = count, rows) => {
      count = confirmed;
      progress(message, { operation, count, total, stage, rows });
    };
    try {
      return await work(report);
    } catch (error) {
      report(error.message, error.code === 'SOUTU_PENDING' ? 'pending' : 'error');
      throw error;
    }
  }

  async function plan(selection) {
    ready = null;
    pendingReviewKey = null;
    if (!source || !Array.isArray(selection) || !selection.length || selection.length > groups.length) {
      throw Error('请勾选要处理的素材组。');
    }
    return withBatch('check', selection.length, report => checkSelection(selection, report));
  }

  async function checkSelection(selection, report) {
    report('正在连接千牛并检查登录状态', 'active', 0,
      selection.map(row => ({ key: row?.key, status: '等待核对' })));
    const core = await coreLoader();
    const byKey = new Map(groups.map(group => [group.key, group]));
    const keys = new Set();
    const jobs = selection.map(row => {
      const group = byKey.get(row?.key);
      if (!group || keys.has(group.key) || group.issue) throw Error('素材列表已变化，请重新选择。');
      keys.add(group.key);
      return { group, itemId: row.itemId ? core.validateItemId(row.itemId) : undefined };
    });
    const page = await browser();
    await page.checkAccess();
    const state = await core.readState(runtime);
    const resolved = [];
    const missing = [];
    const checked = [];
    const recordMatch = match => {
      const { group, itemId, title, matchedBy, matchReason } = match;
      const key = core.productKey(group, itemId);
      const previous = state[key];
      if (previous?.status === 'pending') {
        pendingReviewKey ??= key;
        const row = {
          key: group.key, pending: true, status: '发布结果待确认',
          error: `商品 ID ${itemId}，本次跳过，请点「核对待确认记录」`,
        };
        missing.push(row);
        return row;
      }
      resolved.push(match);
      const status = matchedBy === 'deepseek' ? '核对通过（DeepSeek）' : '核对通过';
      const row = { key: group.key, itemId, title, matchReason, status: previous?.status === 'published' ? '已发布，跳过提交' : status };
      checked.push(row);
      return row;
    };
    const missingRow = (group, error) => ({ key: group.key, error: error.message, status: '待核对' });
    for (const [keyword, related] of Map.groupBy(jobs, job => job.group.keyword)) {
      const automatic = related.filter(job => !job.itemId);
      const manual = related.filter(job => job.itemId);
      if (automatic.length) {
        const label = automatic.length === 1 ? automatic[0].group.key : `${keyword}（${automatic.length} 组）`;
        report(`${label} · 正在等待千牛返回搜索结果`, 'active', resolved.length,
          automatic.map(({ group }) => ({ key: group.key, status: '核对中' })));
        let updates;
        try {
          const unmatched = [];
          const matches = await core.resolveJobs(page, automatic, {
            getModelKey,
            fetchImpl: fetchModel,
            onStage: (message, stage) => report(`${label} · ${message}`, stage),
            onUnmatched: ({ group, error }) => unmatched.push(missingRow(group, error)),
          });
          missing.push(...unmatched);
          updates = [...matches.map(recordMatch), ...unmatched];
        } catch (error) {
          await page.checkAccess();
          updates = automatic.map(({ group }) => missingRow(group, error));
          missing.push(...updates);
        }
        report(`${label} · 商品搜索结束`, 'active', resolved.length, updates);
      }
      for (const job of manual) {
        report(`${job.group.key} · 正在按商品 ID 核对`, 'active', resolved.length,
          [{ key: job.group.key, status: '核对中' }]);
        let update;
        try {
          const { row } = await page.retry(() => page.findProductRow(job.itemId),
            (message, stage) => report(`${job.group.key} · ${message}`, stage));
          const title = (await row.innerText()).split(/商品\s*ID/i)[0].replace(/\s+/g, ' ').trim();
          update = recordMatch({ ...job, title });
        } catch (error) {
          await page.checkAccess();
          update = missingRow(job.group, error);
          missing.push(update);
        }
        report(`${job.group.key} · 商品 ID 核对结束`, 'active', resolved.length, [update]);
      }
    }
    const rows = [...checked, ...missing];
    const pending = pendingReviewKey ? state[pendingReviewKey] : null;
    if (resolved.length) {
      const inputs = new Map(jobs.map(({ group, itemId }) => [group.key, itemId ?? '']));
      ready = { source, resolved, inputs };
    }
    let message = '请检查匹配结果，再确认发布';
    if (pending) {
      message = `「${pending.group}」发布结果待确认，请点「核对待确认记录」`;
      if (resolved.length) message = `可发布 ${resolved.length} 组，跳过 ${missing.length} 组。${message}`;
    } else if (missing.length) {
      message = resolved.length ? `可发布 ${resolved.length} 组，另有 ${missing.length} 组待核对`
        : '本批暂无核对通过的组，请查看各组原因';
    }
    const stage = pending && !resolved.length ? 'pending' : missing.length ? 'partial' : 'done';
    report(message, stage, resolved.length);
    return { rows, ready: Boolean(ready), pending: pending?.group || '', matched: resolved.length };
  }

  async function publish(selection) {
    if (!ready || ready.source !== source) throw Error('先核对本批商品。');
    const batch = ready;
    const included = new Set();
    if (selection === undefined) {
      for (const key of batch.inputs.keys()) included.add(key);
    } else {
      if (!Array.isArray(selection)) throw Error('请选择要发布的款式。');
      for (const row of selection) {
        if (!batch.inputs.has(row?.key) || included.has(row.key) ||
            batch.inputs.get(row.key) !== (row.itemId ?? '')) {
          throw Error('所选商品或商品 ID 有变化，请重新核对。');
        }
        included.add(row.key);
      }
    }
    const resolved = batch.resolved.filter(({ group }) => included.has(group.key));
    if (!resolved.length) throw Error('所选款式中没有核对通过的分组。');
    const selected = { resolved, skipped: included.size - resolved.length };
    const styles = new Set(selected.resolved.map(job => job.group.keyword));
    const confirmed = await dialog.showMessageBox(win, {
      type: 'question',
      message: `发布本批已核对的 ${selected.resolved.length} 组图文？`,
      detail: `涉及 ${styles.size} 款。整款全部回查成功后移入「已上」。${selected.skipped ? `本批有 ${selected.skipped} 组待核对，将留在原目录。` : ''}`,
      buttons: ['取消', '确认发布'],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmed.response !== 1) return null;
    if (ready !== batch) throw Error('核对结果已失效，请重新核对所选商品。');
    ready = null;
    const core = await coreLoader();
    const keys = new Set(selected.resolved.map(({ group, itemId }) => core.productKey(group, itemId)));
    return withBatch('publish', keys.size, async report => {
      const result = await publishSelection(core, selected, styles, keys, report);
      report(`本批素材均已确认，${result.archived.length} 款移入「已上」`, 'done');
      return result;
    });
  }

  async function publishSelection(core, selected, styles, keys, report) {
    report('正在检查本批素材和共享目录');
    const unlock = await core.lockRuntime(runtime);
    try {
      const release = await core.lockPublishSource(source);
      try {
        const current = await core.scanMaterials(source, { folders: styles });
        for (const { group } of selected.resolved) {
          if (!current.some(entry => entry.key === group.key && entry.fingerprint === group.fingerprint)) {
            throw Error(`素材「${group.key}」已移动或发生变化，请重新选择目录并核对。`);
          }
        }
        const cfg = config();
        const state = await core.readState(runtime);
        const confirmedCount = () => [...keys].filter(key => state[key]?.status === 'published').length;
        report('正在核对发布记录和归档条件', 'active', confirmedCount());
        const archives = await core.archivesFor(cfg, current, selected.resolved);
        const result = await core.runResolved({
          material: await browser(), config: cfg, runtime, resolved: selected.resolved, archives, state,
          onProgress: progress,
          onBatch: (message, stage) => report(message, stage, confirmedCount()),
        });
        report('正在刷新待办素材', 'active', confirmedCount());
        const folder = await scan();
        return { ...result, folder };
      } finally {
        await release();
      }
    } finally {
      await unlock();
    }
  }

  async function history() {
    const state = await (await coreLoader()).readState(runtime);
    return Object.values(state).sort((a, b) => String(b.time).localeCompare(String(a.time)));
  }

  async function resolvePending() {
    const core = await coreLoader();
    const unlock = await core.lockRuntime(runtime);
    try {
      const state = await core.readState(runtime);
      const pending = pendingReviewKey && state[pendingReviewKey]?.status === 'pending'
        ? [pendingReviewKey, state[pendingReviewKey]]
        : Object.entries(state).find(([, entry]) => entry.status === 'pending');
      if (!pending) return { message: '当前没有待确认记录。' };
      const [key, entry] = pending;
      const page = await browser();
      await page.retry(() => page.findProductRow(entry.itemId, { refresh: true }));
      await page.page.bringToFront();
      const answer = await dialog.showMessageBox({
        type: 'question',
        message: `核对「${entry.group}」的提交结果`,
        detail: `商品 ID ${entry.itemId}\n标题 ${entry.title || ''}\n请根据刚打开的千牛素材列表选择结果。`,
        buttons: ['稍后核对', '确认已发布', '确认平台未收到'],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response === 0) return { message: '已保留待确认记录。' };
      if (answer.response === 1) state[key] = { ...entry, status: 'published', time: new Date().toISOString() };
      if (answer.response === 2) delete state[key];
      await core.saveState(runtime, state);
      ready = null;
      return { message: '记录已更新，可重新核对剩余的素材组。' };
    } finally {
      await unlock();
    }
  }

  async function openArchive() {
    if (!source) throw Error('请先选择搜推素材目录。');
    const target = path.join(source, '已上');
    if (!fs.existsSync(target)) throw Error('这个目录还没有「已上」文件夹。');
    const error = await shell.openPath(target);
    if (error) throw Error(error);
    return { message: '已打开「已上」。' };
  }

  return { login, choose, scan, plan, publish, history, resolvePending, openArchive, cleanup };
}

module.exports = { createTaobaoSoutuTool };
