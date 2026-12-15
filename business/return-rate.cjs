const fs = require('node:fs/promises');
const path = require('node:path');

const SHANGHAI_MONTH = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
});

function validateOptions(input, now = new Date()) {
  const {month, minimum, excluded, selectionGroup} = input || {};
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith('0000')
      || month >= SHANGHAI_MONTH.format(now)) {
    throw Error('请选择已结束的付款月份');
  }
  if (!Number.isSafeInteger(minimum) || minimum < 1) throw Error('销量门槛请输入正整数');
  if (typeof selectionGroup !== 'string' || !selectionGroup.trim() || selectionGroup.length > 100) {
    throw Error('请输入选款使用的店铺分组');
  }
  if (typeof excluded !== 'string' || excluded.length > 20000) throw Error('排除商家编码无效');
  return {
    month, minimum, selectionGroup: selectionGroup.trim(),
    excludedCodes: [...new Set(excluded.split(/[\r\n,，、]+/).map(code => code.trim()).filter(Boolean))],
  };
}

async function returnRateProfile(app, platform = process.platform, stat = fs.stat) {
  const dedicated = path.join(app.getPath('userData'), 'return-rate', 'chrome');
  if (platform !== 'darwin') return dedicated;
  const existing = path.join(app.getPath('home'), 'Library', 'Application Support', 'ERP Excel Sync', 'ChromeProfile');
  for (const profile of [dedicated, existing]) {
    try {
      if ((await stat(profile))?.isDirectory()) return profile;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return dedicated;
}

function createReturnRateTool({app, win, dialog, shell, progress, runner}) {
  const {runtimePaths, runPython} = require('./monthly.cjs');
  const execute = runner || runPython;
  const paths = {
    ...runtimePaths(app),
    bridge: path.join(app.isPackaged ? process.resourcesPath : __dirname, 'return-rate-python', 'bridge.py'),
  };
  const fixedExcludedCodes = require(path.join(path.dirname(paths.bridge), "excluded-codes.json"));
  let resultFile;

  function status() {
    return {fixedExcludedCodes};
  }

  async function start(options) {
    const request = validateOptions(options);
    const choice = await dialog.showSaveDialog(win, {
      title: '保存退货率报表', buttonLabel: '查询并保存',
      defaultPath: path.join(app.getPath('downloads'), `${request.month}退货率_付款时间.xlsx`),
      filters: [{name: 'Excel 工作簿', extensions: ['xlsx']}],
    });
    if (choice.canceled || !choice.filePath) return null;
    if (path.extname(choice.filePath).toLowerCase() !== '.xlsx') throw Error('请选择 .xlsx 保存路径');
    const job = {...request, output: choice.filePath, profile: await returnRateProfile(app)};
    const result = await execute(paths, job, data => progress(data.message, data), {label: '退货率'});
    const output = await fs.realpath(choice.filePath);
    if (await fs.realpath(result.file) !== output) throw Error('退货率程序返回了异常的保存路径');
    resultFile = output;
    return {...result, file: output};
  }

  async function reveal() {
    if (!resultFile) throw Error('请先导出退货率报表');
    await fs.access(resultFile);
    shell.showItemInFolder(resultFile);
  }

  return {status, start, reveal};
}

module.exports = {createReturnRateTool, returnRateProfile, validateOptions};
