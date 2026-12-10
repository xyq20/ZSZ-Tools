// electron-builder 每生成一个安装包后调用：校验 Mac 应用签名，并为 DMG 和 Windows 在线更新 zip
// 生成增量更新文件（ZSZ-Tools-版本-系统-架构.delta.json / .delta.pack），与安装包一同上传到 Release。
// 只在本机试装、不需要增量文件时，可设置 TOOLKIT_DELTA=off 跳过。
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function verifyDmg(file) {
  const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-dmg-'));
  let attached = false;
  try {
    execFileSync('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, file]);
    attached = true;
    const app = path.join(mount, '钊叔工具箱.app');
    execFileSync('codesign', ['--verify', '--deep', '--strict', app]);
  } finally {
    if (attached) execFileSync('hdiutil', ['detach', mount]);
    fs.rmdirSync(mount);
  }
}

module.exports = async ({file}) => {
  if (!file) return;
  if (file.endsWith('.dmg')) verifyDmg(file);
  else if (!/-win-(?:x64|arm64)\.zip$/.test(file)) return;
  if (process.env.TOOLKIT_DELTA === 'off') return;
  await require('./build-delta.cjs').buildDelta(file);
};
