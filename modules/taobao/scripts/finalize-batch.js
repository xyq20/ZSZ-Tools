const { validateChoices } = require('./validate-choices');
const { productNameFromFile } = require('./catalog');
const { removeVideoFromBatch,selectVideo,assertAiOptimizationOff,errorMessage } = require('./platform');

async function matchesConfirmedBatch(frame, choices) {
  const expected = choices.map(item => item.file.trim()).sort();
  const rows = await frame.locator('.batchItemWrap').evaluateAll(elements => elements.map(row => ({
    file: row.querySelector('.batchItemTitle')?.textContent.trim(),
    uploaded: row.querySelector('.batchItemStatus')?.textContent.trim() === '已上传',
  })));
  return rows.length === expected.length && rows.every(row => row.file && row.uploaded) &&
    rows.map(row => row.file).sort().every((file, index) => file === expected[index]);
}

/** Verify the entire visible batch. Publishing is opt-in and never retried here. */
async function finalizeBatch(page, choices, { publish = false, beforeClick } = {}) {
 validateChoices(choices);
  if (!choices.length || new Set(choices.map(x => x.file)).size !== choices.length)
    throw new Error('批次为空或包含重复视频');
  const f = page.frames().find(x => x.url().includes('qianniu-batch-video'));
  if (!f) throw new Error('未找到批量编辑页面');
  const verified = [],failed=[];
  for (const item of choices) {
    try {
      await selectVideo(f,item.file);
      const title = f.getByPlaceholder('加个标题让内容更吸引人');
      // Wait for the selected video's saved fields, rather than reading stale state.
      await f.waitForFunction(expected =>
        document.querySelector('input[placeholder="加个标题让内容更吸引人"]')?.value === expected,
        item.caption, { timeout: 5000 });
      const caption = await title.inputValue();
      const tags = (await f.locator('.rich-text-content').innerText()).replace(/\uFEFF/g, '');
      const chipCount = await f.locator('.rich-text-content [data-cangjie-void=true]').count();
      const body = await f.locator('#root').innerText();
      const productName = item.product_name || productNameFromFile(item.file);
      const products=item.products||[{id:item.product_id,title:productName}];
      // The editor renders thumbnails without titles when several products are linked.
      const savedProductIds=await f.locator('[class*="publish-content__item-v2--list-item"][data-id]').evaluateAll(elements=>elements.map(element=>element.getAttribute('data-id')));
      const problems=[];
      if(caption!==item.caption||[...caption].length>30)problems.push('描述不一致');
      if(chipCount!==4||tags!=='好物讲解精选好物商品展示时尚穿搭')problems.push('内容标签不完整');
      if(!await f.getByRole('radio',{name:'内容无需标注',exact:true}).isChecked())problems.push('声明未选中');
      if(!body.includes(item.topic_title))problems.push('话题未回读到');
      if(!body.replace(/\s/g,'').includes(products.length+'/6'))problems.push('商品数量未回读到 '+products.length+'/6');
      const expectedIds=products.map(product=>String(product.id)).sort();
      if(JSON.stringify([...savedProductIds].sort())!==JSON.stringify(expectedIds))problems.push('关联商品 ID 不一致，预期 '+expectedIds.join('、')+'，实际 '+savedProductIds.join('、'));
      if(problems.length)throw Error('视频填写核验失败：'+item.file+'；'+problems.join('；'));
      await assertAiOptimizationOff(f);
      verified.push(item.file);
    } catch (error) {
      const removed=!publish && await removeVideoFromBatch(f,item.file);
      failed.push({file:item.file,stage:'发布前核验',error:errorMessage(error),removed});
    }
  }
  const verifiedChoices=choices.filter(item=>verified.includes(item.file));
  const blocked = () => ({status:'blocked',clicked:false,verified,choices:verifiedChoices,failed});
  const remainingText=await f.locator('#root').innerText();
  const remainingCount=Number(remainingText.match(/批量发布\s*[（(](\d+)\/100/)?.[1]);
  if(failed.some(item=>!item.removed)||remainingCount!==verifiedChoices.length||
     await f.locator('.batchItemWrap').getByText('已上传',{exact:true}).count()!==remainingCount)
    return blocked();
  if(!verifiedChoices.length)return {status:'no_success',clicked:false,verified,choices:[],failed};
  const button = f.getByRole('button', { name: '批量发布', exact: true });
  const buttonReady = async () => await button.count() === 1 && await button.isEnabled();
  if (!await buttonReady()) return blocked();
  if (!publish) return { status: 'ready_for_publish', clicked: false, verified, choices:verifiedChoices, failed };
  if (!await matchesConfirmedBatch(f, choices)) return blocked();
  if (beforeClick) {
    await beforeClick();
    // The page can change while the caller writes the pending record.
    try {
      if (!await matchesConfirmedBatch(f, choices) || !await buttonReady()) return blocked();
    } catch {
      return blocked();
    }
  }
  await button.click();
  // A click is not proof of publication. The caller must inspect the platform result.
  return { status: 'publish_clicked_requires_result_verification', clicked: true, verified, choices:verifiedChoices, failed };
}
module.exports = { finalizeBatch };
