'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const JSZip=require('jszip');

const names={'erp-stock-rules':'库存规则批量上传','taobao-reminders':'淘宝商品提醒','taobao-stock':'自动库存填写',
  'taobao-soutu':'千牛搜推素材','return-rate':'退货率报表',monthly:'分级总表',report:'丹姐表格',price:'批量导入价格',
  sycm:'生意参谋数据抓取',taobao:'淘宝素材上传',toolkit:'工具箱'};
const clock=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
  hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3});
function stamp(t){return clock.format(new Date(t)).replace(',','.');}
function buildArchive(snapshot,history,redact){
  // Never collect directories, raw UI screenshots, HTTP bodies or browser profiles.
  const zip=new JSZip();
  const sanitize=value=>{
    if(typeof value==='string')return redact(value,1500);
    if(Array.isArray(value))return value.map(sanitize);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,sanitize(v)]));
    return value;
  };
  const {generatedAt,processStartedAt,app,runtime,running,stockSchedule}=snapshot;
  const incomplete=Boolean(history.incomplete||snapshot.incomplete);
  const summary=['钊叔工具箱 · 本机诊断（北京时间） '+stamp(generatedAt),
    ['v'+app?.version,app?.platform,app?.os,app?.arch,'Chrome '+(runtime?.browser?.version||'未知'),
      'Python '+(runtime?.python?.version||'未知')].filter(Boolean).join(' · '),
    '记录按项目分组，时间轴中的 +ms 从本次操作开始计算。无结束记录可能是仍在执行、程序中断或日志轮换。',
    incomplete?'部分日志不可用，请核对采集时间。':'', '本文件仅供排障，请检查后再分享。'];
  zip.file('运行快照.json',JSON.stringify(sanitize({generatedAt,processStartedAt,app,runtime,running,stockSchedule,incomplete}),null,2));
  for(const project of history.projects){
    if(!Object.hasOwn(names,project.tool))continue;
    const {tool,events,unfinished}=sanitize(project);
    const folder=zip.folder(names[tool]);
    const latest=events.findLast(e=>!e.ok);
    summary.push('',names[tool]+' · '+events.length+' 条记录 · '+events.filter(e=>!e.ok).length+' 条异常',
      latest?['最近异常',stamp(latest.at),latest.action,latest.code,latest.message||latest.error,latest.id].filter(Boolean).join(' · '):'',
      ...unfinished.map(e=>[stamp(e.at),'无结束记录',e.action,e.id,e.step].join(' · ')));
    const log=events.map(row=>{
      const {at,action,id,ms,ok,stock,erpPage,source,timeline,version,kind,code}=row;
      return [[stamp(at),version,action,ok?'已返回':'异常',ms!=null?ms+' ms':'',kind,code,id].filter(Boolean).join(' · '),
        row.message||row.error||row.note,source,row.screen,stock&&JSON.stringify(stock),erpPage&&JSON.stringify(erpPage),
        ...(timeline||[]).map(({offset,label})=>'  +'+offset+'ms  '+label)].filter(Boolean).join('\n');
    });
    folder.file('操作记录.txt','\uFEFF'+log.join('\n\n'));
    folder.file('排障数据.json',JSON.stringify({tool,events,unfinished},null,2));
  }
  zip.file('先看这里.txt','\uFEFF'+summary.filter(Boolean).join('\n'));
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE',compressionOptions:{level:5}});
}
function register({ipcMain,win,dialog,diagnostics,activity,redact}){
  let exporting=false;
  ipcMain.handle('business-ops-export',async event=>{
    if(win.isDestroyed()||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw Error('非法调用来源');
    if(exporting)return {ok:false,error:'正在导出诊断包。'};
    exporting=true;
    let temp;
    try{
      const {canceled,filePath}=await dialog.showSaveDialog(win,{title:'保存脱敏诊断包（仅本机）',
        defaultPath:'钊叔工具箱诊断-'+stamp(Date.now()).slice(0,19).replace(/[: ]/g,'-')+'.zip',
        filters:[{name:'诊断包',extensions:['zip']}]});
      if(canceled||!filePath)return {ok:true,data:false};
      if(path.extname(filePath).toLowerCase()!=='.zip')throw Error('请使用 .zip 扩展名');
      const [snapshot,history]=await Promise.all([diagnostics.snapshot(),activity.archive()]);
      const data=await buildArchive(snapshot,history,redact);
      temp=filePath+'.'+randomUUID()+'.tmp';
      await fs.writeFile(temp,data,{flag:'wx',mode:0o600});
      await fs.rename(temp,filePath);
      temp=null;
      return {ok:true,data:true};
    }catch(error){return {ok:false,error:'诊断包导出失败，'+redact(error.code||error.message,100)};}
    finally{exporting=false;if(temp)await fs.unlink(temp).catch(()=>{});}
  });
}
module.exports={buildArchive,register};
