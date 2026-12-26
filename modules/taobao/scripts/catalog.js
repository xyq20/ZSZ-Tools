const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {style_aliases:styleAliases}=require('../source-rules.json');

// A trailing number is the clip sequence marker (for example `红海 2.mp4`),
// while numbers inside the product name are meaningful (`xx1xx.mp4`). Keep
// this rule in one place so matching and final verification cannot diverge.
function productNameFromFile(file){
 const stem=path.basename(String(file)).replace(/\.[^.]+$/,'').trim();
 const numberedRemark=stem.match(/^(.+?)\s+\d+\s+\S.*$/u);
 if(numberedRemark)return numberedRemark[1].trim();
 if(/\d+\.\d+$/.test(stem))return stem;
 return stem.replace(/(?:\s+|[_-])?\d+$/,'').trim() || stem;
}
function productQuery(file){return productNameFromFile(file);}
function productSearchQueries(file){
 return styleSearchQueries(productQuery(file));
}
function styleSearchQueries(query){
 const withoutCategory=query.replace(/(?:夹克|皮带)$/u,'');
 // Qianniu can return no candidates for a literal middle dot in a product name.
 const variants=[query,withoutCategory].flatMap(value=>[
  value,
  value.replace(/\s*[·•‧・]+\s*/gu,' ').trim(),
 ]);
 return [...new Set(variants.filter(Boolean))];
}
function matchProducts(candidates,query){
 const exact=matchStyle(candidates,query);
 // Store-specific shorthand is used only if the original style isn't listed.
 if(exact.length||!Object.hasOwn(styleAliases,query))return exact;
 return matchStyle(candidates,styleAliases[query]);
}
function matchStyle(candidates,query){
 // A middle dot in a shop alias can be a space in the video filename.
 const normalize=value=>String(value||'').normalize('NFKC').replace(/[\s·•‧・]+/gu,'');
 const expected=normalize(query);
 if(!expected)return [];
 const unique=new Map();
 for(const candidate of candidates){
  if(!/^\d+$/.test(String(candidate.id||'')))continue;
  const title=normalize(candidate.title);
  const aliases=[...title.matchAll(/[【\[]([^【】\[\]]+)[】\]]/gu)].map(match=>match[1]);
  const exact=title===expected||aliases.includes(expected);
  const withCategory=aliases.some(alias=>{
   if(!expected.startsWith(alias))return false;
   const category=expected.slice(alias.length);
   return ['夹克','皮带'].includes(category)&&title.includes(category);
  });
  if(exact||withCategory)unique.set(String(candidate.id),candidate);
 }
 return [...unique.values()];
}

async function resolveProducts(file,search){
 const name=productQuery(file);
 const attempts=[];
 async function lookup(style){
  for(const query of styleSearchQueries(style)){
   const candidates=await search(query);
   const matches=matchProducts(candidates,style);
   attempts.push(`“${query}”返回 ${candidates.length} 个候选`);
   if(matches.length>6)throw Error('同名商品超过淘宝单视频 6 个上限');
   if(matches.length)return matches.map(product=>({...product,query}));
  }
  return [];
 }

 // A space may belong to one alias (e.g. 战术裤 升级版). Try that alias first.
 let styles=name.split(/\s*[,，、+＋]\s*/u);
 if(styles.length!==2||styles.some(style=>!style)){
  const single=await lookup(name);
  if(single.length)return single;
  styles=name.split(/\s+/u);
  if(styles.length!==2)throw Error('商品匹配失败；'+attempts.join('；'));
 }
 const selected=new Map();
 for(const style of styles){
  const matches=await lookup(style);
  if(!matches.length)throw Error(`双款视频中“${style}”未匹配到商品，请核对款名`);
  for(const product of matches){
   const id=String(product.id);
   if(!selected.has(id))selected.set(id,product);
  }
 }
 if(selected.size<2)throw Error('两款未匹配到不同商品，请核对款名');
 if(selected.size>6)throw Error('两款合计超过淘宝单视频 6 个商品的上限');
 return [...selected.values()];
}
async function scanFolder(folder,history={}){
 const rows=[];let skipped=0;
 for(const e of (await fs.readdir(folder,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))){
  if(!e.isFile()||! /\.mp4$/i.test(e.name))continue;
  if(/已传|已发布/.test(e.name)){skipped++;continue;}
  const file=path.join(folder,e.name),h=crypto.createHash('sha256');
  for await(const chunk of require('node:fs').createReadStream(file))h.update(chunk);
  const fingerprint=h.digest('hex'),previous=history[fingerprint];
  if(previous?.status==='published'){skipped++;continue;}
  rows.push({file:e.name,path:file,query:productQuery(e.name),fingerprint,status:previous?.status||'pending'});
 }
 if(!rows.length)throw Error('所选目录没有未标记为已传的 MP4 视频；请选择具体月份/周次目录');
 if(rows.length>100)throw Error('单批最多 100 条，请选择更小的目录');
 if(new Set(rows.map(x=>x.fingerprint)).size!==rows.length)throw Error('目录包含内容相同的视频，请先去重');
 return {folder,rows,skipped};
}
module.exports={scanFolder,productQuery,productNameFromFile,productSearchQueries,matchProducts,resolveProducts};
