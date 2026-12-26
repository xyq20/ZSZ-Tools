const {
 searchProduct,searchInDialog,productDialog,removeVideoFromBatch,closeHint,cancelEditorDialog,
 disableAiOptimization,errorMessage,
} = require('./platform');
const { validateChoices } = require('./validate-choices');

async function selectProducts(f,item,products){
 const dialog=productDialog(f);
 const groups=new Map();
 for(const product of products){
  const query=product.query||item.query;
  if(!groups.has(query))groups.set(query,[]);
  groups.get(query).push(product);
 }
 // Keep the same picker open so Qianniu retains selections from earlier searches.
 let first=true;
 for(const [query,group] of groups){
  const candidates=first?await searchProduct(f,{...item,query}):await searchInDialog(f,query);
  first=false;
  const candidateIds=new Set(candidates.map(product=>product.id));
  if(group.some(product=>!candidateIds.has(String(product.id))))throw Error('本次商品搜索结果已变化，请重新匹配');
  for(const product of group){
   const link=dialog.locator('a[href*="item.taobao.com"]').and(dialog.locator(
    'a[href$="?id='+product.id+'"], a[href*="?id='+product.id+'&"], a[href$="&id='+product.id+'"], a[href*="&id='+product.id+'&"]'
   )).first();
   await link.waitFor();
   const row=link.locator('xpath=ancestor::*[.//input[@type="checkbox"]][1]');
   const checkbox=row.locator('input[type=checkbox]');
   if(await checkbox.count()!==1)throw Error('无法定位商品勾选框：'+product.id);
   if(await checkbox.getAttribute('aria-checked')!=='true')await checkbox.click();
   await row.locator('input[type=checkbox][aria-checked=true]').waitFor();
  }
 }
 // Across searches only the last result set has visible checkboxes. The editor
 // stores every confirmed product on the video and exposes its ID on the card.
 if(groups.size===1&&await dialog.locator('input[type=checkbox][aria-checked=true]').count()!==products.length)
  throw Error('勾选商品数量不一致');
 const confirm=dialog.getByRole('button',{name:'确定',exact:true});
 if(!await confirm.isEnabled())throw Error('商品确认按钮不可用');
 await confirm.dispatchEvent('click');
 await confirm.waitFor({state:'hidden',timeout:5000});
 if(groups.size>1){
  try{
   await f.waitForFunction(expected=>{
    const cards=document.querySelectorAll('[class*="publish-content__item-v2--list-item"][data-id]');
    const ids=Array.from(cards,card=>card.getAttribute('data-id')).sort();
    return ids.length===expected.length&&ids.every((id,index)=>id===expected[index]);
   },products.map(product=>String(product.id)).sort(),{timeout:5000});
  }catch(cause){throw Error('两款商品未完整关联，请核对千牛商品列表',{cause});}
 }
}

async function fillBatch(page, choices) {
 validateChoices(choices);
 const f=page.frames().find(f=>f.url().includes('qianniu-batch-video'));
 if(!f)throw Error('未找到批量编辑页面');
 await closeHint(f);
 const results=[],successChoices=[],failures=[];
 for(const item of choices){
  try{
   const products=item.products||[{id:item.product_id,title:item.product_name}];
   await selectProducts(f,item,products);
   await f.getByPlaceholder('加个标题让内容更吸引人').fill(item.caption);
   await f.getByRole('radio',{name:'内容无需标注',exact:true}).click();
   await f.locator('.rich-text-content').click();await page.keyboard.press(process.platform==='darwin'?'Meta+A':'Control+A');await page.keyboard.press('Backspace');
   for(const tag of ['好物讲解','精选好物','商品展示','时尚穿搭']){
    await f.locator('.rich-text-content').click();await page.keyboard.press('End');
    await f.getByText('内容标签',{exact:true}).first().click();await page.keyboard.insertText(tag);await page.keyboard.press('Space');
    await f.getByPlaceholder('加个标题让内容更吸引人').click();
   }
   await f.getByText('点击添加话题',{exact:true}).click();
   await f.getByPlaceholder('输入关键词搜索').fill(item.topic_title);await f.getByRole('button',{name:'搜索',exact:true}).click();
   await f.getByText(item.topic_title,{exact:true}).click();await f.getByRole('button',{name:'确认提交',exact:true}).click();
   await f.getByPlaceholder('加个标题让内容更吸引人').click();
   await disableAiOptimization(f);
   results.push({file:item.file,caption:await f.getByPlaceholder('加个标题让内容更吸引人').inputValue(),tagCount:await f.locator('.rich-text-content [data-cangjie-void=true]').count(),decl:await f.getByRole('radio',{name:'内容无需标注',exact:true}).isChecked(),topic:await f.locator('#root').innerText().then(t=>t.includes(item.topic_title)),product:await f.locator('#root').innerText().then(t=>t.includes(products.length+'/6'))});
   successChoices.push(item);
  }catch(error){
   await cancelEditorDialog(f.getByRole('dialog')).catch(()=>{});
   const removed=await removeVideoFromBatch(f,item.file);
   failures.push({file:item.file,stage:'填写字段',error:errorMessage(error),removed});
  }
 }
 Object.defineProperty(results,'choices',{value:successChoices,enumerable:false});
 Object.defineProperty(results,'failures',{value:failures,enumerable:false});
 return results;
}
module.exports = { fillBatch };
