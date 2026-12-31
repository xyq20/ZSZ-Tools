'use strict';
const {AsyncLocalStorage}=require('node:async_hooks');
const {randomUUID}=require('node:crypto');
const context=new AsyncLocalStorage();

// Retain a short start sequence and the most recent transitions even for multi-hour jobs.
function begin(tool,action,redact,checkpoint){
  const task={tool,action,id:randomUUID(),started:Date.now(),timeline:[]};
  let lastWrite=-Infinity;
  function mark(message){
    try{
      const label=redact(message,180);
      const points=task.timeline;
      if(!label||points.at(-1)?.label===label)return;
      const offset=Math.max(0,Date.now()-task.started);
      points.push({offset,label});
      if(points.length>32)points.splice(4,1);
      if(offset-lastWrite>=2000){
        checkpoint?.(task);
        lastWrite=offset;
      }
    }catch{} // diagnostics must not block a business operation
  }
  Object.defineProperty(task,'mark',{value:mark});
  mark('开始执行');
  return task;
}
function mark(label){context.getStore()?.mark?.(label);}
function observeChild(child,label){
  const task=context.getStore();
  if(!task)return;
  const start=Date.now();
  task.mark(label+' · 启动 Python');
  child.once('spawn',()=>task.mark(label+' · Python 已启动'));
  child.once('error',err=>task.mark(label+' · '+(err.code||'启动异常')));
  child.once('close',(code,signal)=>task.mark(label+' · 退出 '+(signal||code)+' · '+(Date.now()-start)+' ms'));
}
function traceFrames(text){
  return [...String(text).matchAll(/File "[^"\n]*[/\\]([\w.-]+\.py)", line (\d+)/g)]
    .slice(-5).map(m=>m[1]+':'+m[2]).reverse().join(' ← ');
}
module.exports={context,begin,mark,observeChild,traceFrames};

// A page-state snapshot contains only control types/counts. Never read screen pixels, text or values.
function pageState(win,tool){
  if(win.isDestroyed()||!/^[-a-z]+$/.test(tool))return null;
  return win.webContents.executeJavaScript(`(()=>{
    const panel=document.getElementById('${tool}');
    if(!panel||!panel.getClientRects().length)return null;
    const counts=['button','button:disabled','input[type=checkbox]:checked','tbody tr','progress','[role=dialog],dialog[open]']
      .map(selector=>Array.from(panel.querySelectorAll(selector)).filter(el=>el.getClientRects().length).length);
    return [innerWidth,innerHeight,...counts];
  })()`);
}
module.exports.pageState=pageState;
