const path = require('node:path');

function createTrafficPanel({execute, stateDir, win, dialog, shell, platform = process.platform}) {
  let file = platform === 'win32'
    ? String.raw`\\GONGXIANG\共享文件\谭\淘宝新品数据.xlsx`
    : '/Volumes/共享文件/谭/淘宝新品数据.xlsx';
  let pending = null;
  const status = () => ({file, ready:Boolean(pending)});

  async function choose() {
    const result = await dialog.showOpenDialog(win, {
      title:'选择淘宝新品数据表', properties:['openFile'], filters:[{name:'Excel 工作簿', extensions:['xlsx']}],
    });
    if (result.canceled) return null;
    const selected = result.filePaths[0];
    if (!/\.xlsx$/i.test(selected) || path.basename(selected).startsWith('~$')) throw Error('请选择 xlsx 工作簿');
    file = selected;
    pending = null;
    return {...status(), message:'已选择工作簿，可先检查到期款。'};
  }

  async function processBook(flags) {
    const output = await execute('fill_traffic.py', ['--toolbox','--book',file,...flags]);
    const lines = output.split(/\r?\n/);
    const info = JSON.parse(lines.pop());
    if (info.token) {
      if (!/^[a-f0-9]{64}$/.test(info.token) || !/^淘宝新品数据-预览-\d+-\d+-\d+\.xlsx$/.test(info.preview))
        throw Error('预览结果不完整，请重新采集');
      pending = info;
    }
    return {...status(), message:lines.join('\n')};
  }

  async function preview(mode) {
    if (mode === 'resume') {
      const {response} = await dialog.showMessageBox(win, {
        type:'question', buttons:['取消','确认已恢复'], defaultId:0, cancelId:0,
        message:'生意参谋已恢复正常访问吗？', detail:'请先确认平台已解除限制。继续后只查询今天尚未采集的数据。'
      });
      if (response !== 1) return null;
    }
    pending = null;
    return processBook(mode ? ['--'+mode] : []);
  }

  async function apply() {
    if (!pending) throw Error('请先采集并预览');
    const {response} = await dialog.showMessageBox(win, {
      type:'question', buttons:['取消','备份并写回'], defaultId:0, cancelId:0,
      message:`确认补填 ${pending.rows} 行共 ${pending.total} 个空格？`,
      detail:[file,'请先关闭目标表格。仅写入本次预览的数字，原表将备份到本机。',
        pending.missing ? `另有 ${pending.missing} 格无有效数据，保持原样。` : ''].filter(Boolean).join('\n')
    });
    if (response !== 1) return null;
    const {token} = pending;
    pending = null;
    return processBook(['--offline','--apply','--expected',token]);
  }

  function reveal() {
    if (!pending) throw Error('没有可用的预览文件');
    shell.showItemInFolder(path.join(stateDir,'traffic',pending.preview));
    return null;
  }
  return {status, choose, plan:()=>preview('plan'), preview:()=>preview(), offline:()=>preview('offline'),
    resume:()=>preview('resume'), apply, reveal};
}

module.exports = {createTrafficPanel};
