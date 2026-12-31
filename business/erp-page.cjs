const {ERP_ORIGIN,SCM_ORIGIN,serviceOrigin}=require('./kuaimai-origins.cjs');
const erpOrigin=url=>serviceOrigin(url,ERP_ORIGIN);
function validatePayload(payload,form=false){
 if(!payload||typeof payload!=='object')throw Error('未返回有效数据，请先登录对应快麦账号');
 if(Number.isSafeInteger(payload.result))require('./ops-trace.cjs').mark('快麦业务码 '+payload.result);
 if(payload.result===901)throw Error('登录已过期，请重新登录后查询');
 if(payload.result!==1&&!(form&&payload.suc===true))throw Error('查询未成功：'+String(payload.message||payload.msg||payload.errorMsg||'接口未返回成功状态，请稍后重试').slice(0,160));
 return payload;
}
async function waitForPage(win,pattern=ERP_ORIGIN){
 const deadline=Date.now()+30000;let stableUrl='',stableSince=0;
 while(Date.now()<deadline){
  if(win.isDestroyed())throw Error('登录窗口已关闭，请重新查询');
  const url=win.webContents.getURL();
  const origin=serviceOrigin(url,pattern);
  if(win.webContents.isLoading()||!origin){stableUrl='';stableSince=0;}
  else if(pattern===SCM_ORIGIN && new URL(url).pathname.startsWith('/supplier/'))return origin;
  else if(url!==stableUrl){stableUrl=url;stableSince=Date.now();}
  else if(Date.now()-stableSince>=700)return origin;
  await new Promise(r=>setTimeout(r,150));
 }
 throw Error('快麦页面尚未准备好，请完成登录后重试');
}
async function requestInErpPage(win,route,body){
 const form=route==='/report/sale/dimensions/list';
 const afterSale=/^\/kmrp\/statistics\/history\/aftersale\/(page|summary)$/.test(route);
 if(!form&&!afterSale&&!/^\/kmrp\/statistics\/history\/sale\/finance\/(sniff|page|summary)$/.test(route))throw Error('不支持的报表接口');
 await waitForPage(win);
 // Use the ERP page's own fetch and session, matching the original desktop script.
 // Remote content never receives a preload, Node access, or desktop IPC.
 const input=JSON.stringify({route,form,afterSale,body:form?new URLSearchParams(body).toString():JSON.stringify(body)});
 const result=await win.webContents.executeJavaScript(`(async()=>{
  if(!${ERP_ORIGIN}.test(location.origin))throw Error('请先完成快麦 ERP 登录');
  const input=${input};
  const headers=input.form?{Accept:'application/json, text/plain, */*','Content-Type':'application/x-www-form-urlencoded',Companyid:'111873','Module-Path':'/report/sale_multidimension_next/',Trackid:'trackid'+Date.now()+'_toolkit'}:{'Content-Type':'application/json;charset=UTF-8'};
  if(input.afterSale){headers.CompanyId='111873';headers['Module-Path']='/report/dynamic/?reportId=67953';}
  const response=await fetch(input.route,{method:'POST',mode:'same-origin',redirect:'error',credentials:'include',headers,body:input.body,signal:AbortSignal.timeout(input.form?120000:45000)});
  let payload;try{payload=await response.json();}catch{throw Error('未返回有效数据，请先登录快麦 ERP');}
  return {ok:response.ok,status:response.status,retryAfterMs:Number(response.headers.get('Retry-After')||0)*1000,payload};
 })()`,true);
 require('./ops-trace.cjs').mark(route+' · HTTP '+result.status);
 if(!result.ok)throw Object.assign(Error(`接口 HTTP ${result.status}，请确认登录后重试`),{status:result.status,retryAfterMs:result.retryAfterMs});
 return validatePayload(result.payload,form);
}
module.exports={erpOrigin,validatePayload,waitForPage,requestInErpPage};
