const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createTaobaoSoutuTool } = require('../business/taobao-soutu.cjs');

test('Windows 搜推专用浏览器重开时在首次导航前恢复已加密的千牛会话', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'toolkit-soutu-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cookie = { name: 'fixture-login', value: 'fixture-session', domain: '.taobao.com', path: '/', expires: -1 };
  const file = path.join(directory, 'taobao-soutu', 'session-cookies.bin');
  const contexts = [];
  function createTool() {
    return createTaobaoSoutuTool({
      app: { getPath: () => directory },
      platform: 'win32',
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: value => Buffer.from(Buffer.from(value).toString('base64')),
        decryptString: bytes => Buffer.from(bytes.toString(), 'base64').toString(),
      },
      progress: message => assert.fail(message),
      findBrowser: () => 'fixture',
      coreLoader: async () => ({
        MaterialPage: class {
          constructor(page) { this.page = page; }
          async checkAccess() {
            if (!this.page.url().includes('myseller.taobao.com')) throw Error('会话未登录或已过期');
          }
          async enter() {}
        },
        async launchBrowser() {
          let url = 'about:blank';
          const page = new EventEmitter();
          const frame = { url: () => url };
          const cookies = [];
          const navigate = next => {
            url = next;
            page.emit('framenavigated', frame);
          };
          page.url = frame.url;
          page.mainFrame = () => frame;
          page.isClosed = () => false;
          page.bringToFront = async () => {};
          page.goto = async target => navigate(cookies.length ? target : 'https://login.taobao.com');
          const context = new EventEmitter();
          context.pages = () => [page];
          context.cookies = async () => cookies;
          context.addCookies = async restored => cookies.push(...restored);
          context.close = async () => context.emit('close');
          contexts.push({ cookies, navigate, context });
          return context;
        },
      }),
    });
  }

  const first = createTool();
  t.after(() => first.cleanup());
  assert.match((await first.login()).message, /请在专用浏览器中登录/);
  contexts[0].cookies.push(cookie);
  contexts[0].navigate('https://myseller.taobao.com/home.htm');
  await first.cleanup();
  assert(!(await readFile(file)).includes(Buffer.from(cookie.value)));

  const restarted = createTool();
  t.after(() => restarted.cleanup());
  assert.match((await restarted.login()).message, /素材中心已就绪/);
  assert.deepEqual(contexts[1].cookies, [cookie]);
  assert.equal(contexts.length, 2);
});

test('搜推核对阶段只读，并仅提交再确认且未变动的原分组', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'toolkit-soutu-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, '搜推素材');
  await mkdir(source);
  const itemId = '1096716276168';
  const group = { key: '案例/1', keyword: '案例', images: [1, 2, 3], fingerprint: 'abc' };
  let current = group;
  let confirm = 0;
  let locks = 0;
  let launches = 0;
  let writes = 0;
  let waitForConfirmation = false;
  let unmatched;
  let fixtureState = {};
  const snapshots = [];
  const context = new EventEmitter();
  const page = { isClosed: () => false };
  context.pages = () => [page];
  context.close = async () => context.emit('close');
  const core = {
    MaterialPage: class { constructor(page) { this.page = page; } async checkAccess() {} },
    async launchBrowser() { launches++; return context; },
    async scanMaterials() { return unmatched ? [current, unmatched] : [current]; },
    async readState() { return fixtureState; },
    async resolveJobs(_page, jobs, options) {
      assert.equal(options.getModelKey(), 'test-key');
      return jobs.filter(({ group }) => {
        if (group !== unmatched) return true;
        options.onUnmatched({ group, error: Error('候选主图暂未读到') });
        return false;
      }).map(entry => ({ ...entry, itemId, title: '核对样例', matchedBy: 'deepseek', matchReason: '口袋细节吻合' }));
    },
    productKey: () => 'state-record',
    async lockRuntime() { locks++; return async () => { locks--; }; },
    async lockPublishSource() { locks++; return async () => { locks--; }; },
    async archivesFor() { return new Map(); },
    async runResolved(options) {
      assert.equal(locks, 2);
      assert.equal(options.resolved[0].itemId, itemId);
      options.onBatch?.('正在回查发布结果', 'active');
      writes++;
      if (waitForConfirmation) throw Object.assign(new Error('提交结果待核对'), { code: 'SOUTU_PENDING' });
      options.state['state-record'] = { status: 'published' };
      options.onBatch?.('千牛已确认发布', 'active');
      return { completed: 1, archived: [] };
    },
  };
  const tool = createTaobaoSoutuTool({
    app: { getPath: () => directory },
    win: {},
    dialog: {
      showOpenDialog: async () => ({ filePaths: [source] }),
      showMessageBox: async () => ({ response: confirm }),
    },
    progress: (_message, snapshot) => { if (snapshot) snapshots.push(snapshot); },
    getModelKey: () => 'test-key',
    coreLoader: async () => core,
    findBrowser: () => 'fixture',
  });
  assert.equal((await tool.choose()).rows[0].count, 3);
  const selection = [{ key: group.key }];
  const plan = await tool.plan(selection);
  assert.equal(plan.ready, true);
  assert.equal(plan.rows[0].itemId, itemId);
  assert.deepEqual(snapshots.map(({ operation, count, total, stage }) => [operation, count, total, stage]), [
    ['check', 0, 1, 'active'], ['check', 0, 1, 'active'], ['check', 1, 1, 'active'], ['check', 1, 1, 'done'],
  ]);
  assert.equal(snapshots.find(snapshot => snapshot.stage === 'active' && snapshot.count === 1)?.rows?.[0]?.status,
    '核对通过（DeepSeek）');
  assert.equal(plan.rows[0].matchReason, '口袋细节吻合');
  const eventsBeforeCancel = snapshots.length;
  assert.equal(await tool.publish(), null);
  assert.equal(snapshots.length, eventsBeforeCancel);
  assert.equal(writes, 0);

  confirm = 1;
  current = { ...group, fingerprint: 'changed' };
  await assert.rejects(tool.publish(), /已移动或发生变化/);
  assert.deepEqual([snapshots.at(-1)?.stage, snapshots.at(-1)?.count], ['error', 0]);
  assert.equal(locks, 0);
  assert.equal(writes, 0);
  current = group;
  await tool.plan(selection);
  assert.equal((await tool.publish()).completed, 1);
  assert.deepEqual([snapshots.at(-1)?.stage, snapshots.at(-1)?.count], ['done', 1]);
  assert.equal(writes, 1);
  assert.equal(launches, 1);
  assert.equal(locks, 0);
  fixtureState = {};
  waitForConfirmation = true;
  await tool.plan(selection);
  await assert.rejects(tool.publish(), /提交结果待核对/);
  assert.deepEqual([snapshots.at(-1)?.stage, snapshots.at(-1)?.count], ['pending', 0]);

  unmatched = { key: '案例/2', keyword: '案例', images: [4, 5, 6], fingerprint: 'def' };
  await tool.scan();
  const twoGroups = [...selection, { key: unmatched.key }];
  fixtureState = {};
  const partial = await tool.plan(twoGroups);
  assert.equal(partial.ready, true);
  assert.equal(partial.matched, 1);
  assert.equal(snapshots.at(-1).stage, 'partial');
  fixtureState = { previous: { status: 'pending', group: '另一款/1' } };
  const unrelated = await tool.plan(twoGroups);
  assert.equal(unrelated.ready, true);
  assert.equal(unrelated.pending, '');
  assert.equal(unrelated.matched, 1);
  assert.equal(snapshots.at(-1).stage, 'partial');
  fixtureState['state-record'] = { status: 'pending', group: group.key, itemId };
  const blocked = await tool.plan(twoGroups);
  assert.equal(blocked.ready, false);
  assert.equal(blocked.pending, group.key);
  assert.equal(blocked.matched, 0);
  assert.ok(blocked.rows.some(row => row.pending && !row.itemId));
  assert.equal(snapshots.at(-1).stage, 'pending');
  await assert.rejects(tool.publish(), /先核对/);
  await tool.cleanup();
});

test('核对后取消勾选只发布仍选中的通过组，并拒绝新增分组或变更的商品 ID', async t => {
  const source = await mkdtemp(path.join(tmpdir(), 'soutu-subset-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  const groups = ['保留/1', '保留/2', '取消/1', '失败/1'].map(key => ({
    key, keyword: key.split('/')[0], fingerprint: key, images: [1, 2, 3],
  }));
  const context = new EventEmitter();
  context.pages = () => [{ isClosed: () => false }];
  context.close = async () => context.emit('close');
  let checks = 0;
  let confirmed = false;
  const dialogs = [];
  const submitted = [];
  const core = {
    MaterialPage: class { constructor(page) { this.page = page; } async checkAccess() {} },
    launchBrowser: async () => context,
    scanMaterials: async () => groups,
    readState: async () => ({}),
    async resolveJobs(_page, jobs, options) {
      checks++;
      if (jobs[0].group.keyword === '失败') {
        options.onUnmatched({ group: jobs[0].group, error: Error('图片待核对') });
        return [];
      }
      return jobs.map(job => ({ ...job, itemId: '1094320322652' }));
    },
    productKey: group => group.key,
    lockRuntime: async () => async () => {},
    lockPublishSource: async () => async () => {},
    async archivesFor(_config, _current, resolved) {
      assert.deepEqual(resolved.map(job => job.group.key), ['保留/1', '保留/2']);
      return new Map();
    },
    async runResolved({ resolved }) {
      submitted.push(...resolved.map(job => job.group.key));
      return { completed: resolved.length, archived: [] };
    },
  };
  const tool = createTaobaoSoutuTool({
    app: { getPath: () => source }, findBrowser: () => 'fixture', coreLoader: async () => core,
    progress: () => {},
    dialog: {
      showOpenDialog: async () => ({ filePaths: [source] }),
      async showMessageBox(_win, options) {
        dialogs.push(options);
        return { response: confirmed ? 1 : 0 };
      },
    },
  });
  t.after(() => tool.cleanup());
  await tool.choose();
  const selection = groups.map(({ key }) => ({ key, itemId: '' }));
  assert.equal((await tool.plan(selection)).matched, 3);
  const kept = selection.slice(0, 2);
  await assert.rejects(tool.publish([]), /没有核对通过/);
  await assert.rejects(tool.publish(selection.slice(-1)), /没有核对通过/);
  await assert.rejects(tool.publish([...kept, { key: '新增/1' }]), /重新核对/);
  await assert.rejects(tool.publish([{ ...kept[0], itemId: '1096477952101' }]), /重新核对/);
  assert.equal(dialogs.length, 0);
  await tool.publish(selection.slice(0, 3));
  assert.match(dialogs[0].message, /3 组/);
  assert.doesNotMatch(dialogs[0].detail, /待核对/);
  assert.deepEqual(submitted, []);
  confirmed = true;
  await tool.publish(kept);
  assert.match(dialogs[1].message, /2 组/);
  assert.match(dialogs[1].detail, /1 款/);
  assert.deepEqual(submitted, ['保留/1', '保留/2']);
  assert.equal(checks, 3);
});

test('Windows 旧待确认不阻塞 15 组，混选时从确认、发布和归档清单中排除待确认组', async t => {
  const source = await mkdtemp(path.join(tmpdir(), 'soutu-old-pending-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  const { productKey } = await import('../modules/taobao-soutu/materials.mjs');
  const itemId = '1000000000001';
  const makeGroup = (keyword, name) => ({ keyword, key: keyword + '/' + name, images: [1, 2, 3], fingerprint: name });
  const brown = makeGroup('示例款', '棕色');
  const fresh = Array.from({ length: 15 }, (_, index) => makeGroup('其他款', String(index)));
  const context = new EventEmitter();
  context.pages = () => [{ isClosed: () => false }];
  context.close = async () => context.emit('close');
  const pending = { status: 'pending', group: brown.key, itemId };
  const state = { [productKey(brown, itemId)]: pending };
  const confirmations = [];
  const core = {
    productKey,
    MaterialPage: class {
      constructor(page) { this.page = page; }
      async checkAccess() {}
      async retry(work) { return work(); }
      async findProductRow() { return { row: { innerText: async () => '商品信息' } }; }
    },
    validateItemId: value => value,
    launchBrowser: async () => context,
    scanMaterials: async () => [...fresh, brown],
    readState: async () => state,
    resolveJobs: async (_page, jobs) => jobs.map(job => ({ ...job, itemId })),
    lockRuntime: async () => async () => {},
    lockPublishSource: async () => async () => {},
    async archivesFor(_cfg, _current, resolved) {
      assert.deepEqual(resolved.map(job => job.group), fresh);
      return new Map();
    },
    async runResolved({ resolved }) {
      assert.deepEqual(resolved.map(job => job.group), fresh);
      return { completed: resolved.length, archived: [] };
    },
  };
  const tool = createTaobaoSoutuTool({
    app: { getPath: () => source }, platform: 'win32', findBrowser: () => 'fixture', coreLoader: async () => core,
    progress: () => {},
    dialog: {
      showOpenDialog: async () => ({ filePaths: [source] }),
      async showMessageBox(_win, options) { confirmations.push(options); return { response: 1 }; },
    },
  });
  t.after(() => tool.cleanup());
  await tool.choose();
  const selection = fresh.map(({ key }) => ({ key }));
  const clean = await tool.plan(selection);
  assert.equal(clean.pending, '');
  assert.equal(clean.ready, true);
  assert.equal(clean.matched, 15);
  const mixed = [...selection, { key: brown.key, itemId }];
  const review = await tool.plan(mixed);
  assert.equal(review.pending, brown.key);
  assert.equal(review.matched, 15);
  assert.equal(review.ready, true);
  assert.equal(review.rows.find(row => row.key === brown.key).pending, true);
  assert.equal((await tool.publish(mixed)).completed, 15);
  assert.match(confirmations[0].message, /15 组/);
  assert.match(confirmations[0].detail, /1 组待核对/);
  assert.deepEqual(state[productKey(brown, itemId)], pending);
});

test('Mac 搜推用专用 Chrome 恢复会话，打开和退出均不访问工具箱钥匙串', {
  skip: process.platform !== 'darwin' || !require('node:fs').existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'soutu-chrome-session-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const {launchBrowser} = await import('../modules/taobao-soutu/browser.mjs');
  const runtime = path.join(directory,'taobao-soutu');
  await mkdir(runtime);
  await require('node:fs/promises').writeFile(path.join(runtime,'session-cookies.bin'),'old encrypted fixture');
  let ctx, accesses=0;
  for(let n=0;n<2;n++){
    const tool=createTaobaoSoutuTool({
      app:{getPath:()=>directory}, platform:'darwin', progress:()=>{},
      safeStorage:new Proxy({}, {get(){accesses++;throw Error('unexpected Keychain access');}}),
      findBrowser:()=>'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      coreLoader:async()=>({
        async launchBrowser(root,config){
          ctx=await launchBrowser(root,config);
          await ctx.route('**/*',route=>route.fulfill({body:'fixture'}));
          return ctx;
        },
        MaterialPage:class {constructor(page){this.page=page;} async checkAccess(){} async enter(){}}
      })
    });
    try{
      await tool.login();
      if(n===0)await ctx.addCookies([{name:'fixture',value:'test',domain:'localhost',path:'/',expires:-1,httpOnly:true}]);
      else assert((await ctx.cookies()).some(cookie=>cookie.name==='fixture'&&cookie.expires===-1));
    }finally{await tool.cleanup();}
  }
  assert.equal(accesses,0);
});
