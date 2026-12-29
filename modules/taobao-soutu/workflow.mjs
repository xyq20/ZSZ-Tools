import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { COMPLETED_DIRECTORY, prepareImages, productKey, scanMaterials, selectProductId } from './materials.mjs';
import { matchWithDeepSeek } from './deepseek-match.mjs';
import { saveState } from './state.mjs';

export const seconds = milliseconds => `${(milliseconds / 1000).toFixed(1)} 秒`;

function textMatch(group, products) {
  try {
    return { itemId: selectProductId(group, products) };
  } catch (error) {
    return { error };
  }
}

export async function lockPublishSource(source) {
  const lockPath = join(source, '.soutu-publish.lock');
  let handle;
  try {
    handle = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('该目录已有搜推发布任务。若上次异常中断，先核对已提交的素材，再处理 .soutu-publish.lock。');
    throw error;
  }
  return async () => {
    await handle.close();
    await unlink(lockPath);
  };
}

export async function resolveJobs(material, jobs, {
  verifyMapped = false, onStage, getModelKey, fetchImpl, onUnmatched,
} = {}) {
  const resolved = [];
  const byKeyword = Map.groupBy(jobs, ({ group }) => group.keyword);
  for (const [keyword, related] of byKeyword) {
    const needsSearch = verifyMapped || related.some(job => !job.itemId);
    const products = needsSearch
      ? await material.retry(() => material.productCandidates(keyword), onStage)
      : [];
    let portraits;
    for (const { group, itemId } of related) {
      try {
        if (verifyMapped && itemId && !products.some(product => product.id === itemId)) {
          throw new Error(`「${group.key}」配置的 ${itemId} 未在商品搜索结果中找到`);
        }
        let resolvedId = itemId;
        let modelMatch;
        if (!resolvedId) {
          const match = textMatch(group, products);
          resolvedId = match.itemId;
          if (!resolvedId && products.length > 1) {
            const apiKey = (await getModelKey?.())?.trim();
            if (!apiKey) throw new Error(`请先配置 DeepSeek API 密钥。 ${match.error.message}`);
            onStage?.('正在读取千牛候选主图');
            if (!portraits) {
              portraits = await material.productPortraits(products);
              const missing = products.filter(({ id }) => !portraits.has(id));
              if (missing.length) {
                onStage?.('千牛部分候选主图暂未读到，正在重试', 'retry');
                await delay(650);
                onStage?.('正在重读缺失的千牛主图', 'active');
                for (const [id, image] of await material.productPortraits(missing)) portraits.set(id, image);
              }
            }
            modelMatch = await matchWithDeepSeek({ group, products, portraits, apiKey, fetchImpl, onStage });
            await material.checkAccess();
            resolvedId = modelMatch.itemId;
          }
          if (!resolvedId) throw match.error;
        }
        resolved.push({ group, itemId: resolvedId, title: products.find(product => product.id === resolvedId)?.title ?? '',
          ...(modelMatch && { matchedBy: 'deepseek', matchReason: modelMatch.reason }) });
      } catch (error) {
        if (!onUnmatched) throw error;
        await material.checkAccess();
        onUnmatched({ group, error });
      }
    }
  }
  return resolved;
}

export async function archivesFor(config, groups, resolved) {
  const result = new Map();
  const selected = Map.groupBy(resolved, ({ group }) => group.keyword);
  const sourceDirs = await readdir(config.source, { withFileTypes: true });
  for (const [keyword, jobs] of selected) {
    if (jobs.length !== groups.filter(group => group.keyword === keyword).length) continue;
    const names = sourceDirs.filter(entry => entry.isDirectory() && entry.name.normalize('NFC') === keyword);
    if (names.length !== 1) throw new Error(`无法确定归档所需的原目录「${keyword}」`);
    const original = join(config.source, names[0].name);
    const destination = join(config.source, COMPLETED_DIRECTORY, names[0].name);
    await archiveDirectory(destination);
    result.set(keyword, { jobs, original, destination });
  }
  return result;
}

async function fileAt(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function archiveDirectory(path) {
  const existing = await fileAt(path);
  if (existing && !existing.isDirectory()) throw new Error(`归档位置不是实体目录：${path}`);
  return existing;
}

const groupOrder = new Intl.Collator('zh-CN', { numeric: true });
const groupNumber = /^\d+$/;
const folderMetadata = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i;

async function mergeArchive(original, destination) {
  const archived = await readdir(destination);
  const entries = await readdir(original, { withFileTypes: true });
  const groups = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => groupOrder.compare(a.name, b.name));
  let nextGroup = 3n;
  for (const name of archived) {
    if (groupNumber.test(name) && BigInt(name) >= nextGroup) nextGroup = BigInt(name) + 1n;
  }
  const moved = [];

  async function move(from, name) {
    let target;
    if (!name || groupNumber.test(name)) {
      do target = join(destination, String(nextGroup++));
      while (await fileAt(target));
    } else {
      target = join(destination, name);
      for (let index = 2; await fileAt(target); index++) {
        target = join(destination, `${name}（${index}）`);
      }
    }
    await rename(from, target);
    moved.push({ from, target });
  }

  try {
    for (const group of groups) await move(join(original, group.name), group.name);
    const remaining = await readdir(original, { withFileTypes: true });
    if (remaining.some(entry => !entry.isFile() || !folderMetadata.test(entry.name))) {
      await move(original);
      return;
    }
    for (const entry of remaining) await unlink(join(original, entry.name));
    await rmdir(original);
  } catch (error) {
    const rollbackErrors = [];
    for (const { from, target } of moved.reverse()) {
      try {
        if (await fileAt(from)) throw new Error(`原目录已被占用：${from}`);
        await rename(target, from);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      throw new Error('部分组已移入「已上」，请检查已上和待办目录后继续归档。', { cause: error });
    }
    throw error;
  }
}

async function archiveIfComplete(config, state, archives, keyword, onProgress) {
  const entry = archives.get(keyword);
  if (!entry || entry.jobs.some(({ group, itemId }) => state[productKey(group, itemId)]?.status !== 'published')) return;
  const current = await scanMaterials(config.source, { folders: new Set([keyword]) });
  if (current.length !== entry.jobs.length || entry.jobs.some(({ group }) =>
        !current.some(found => found.key === group.key && found.fingerprint === group.fingerprint))) {
    throw new Error(`「${keyword}」的素材有变化，保留原目录待核对`);
  }
  const folder = join(config.source, COMPLETED_DIRECTORY);
  await mkdir(folder, { recursive: true });
  if (!(await lstat(folder)).isDirectory()) throw new Error(`归档位置不是实体目录：${folder}`);
  if (await archiveDirectory(entry.destination)) {
    await mergeArchive(entry.original, entry.destination);
  } else {
    await rename(entry.original, entry.destination);
  }
  archives.delete(keyword);
  onProgress(`已移入「已上」 ${keyword}`);
  return keyword;
}

export async function runResolved({ material, config, runtime, resolved, archives = new Map(), state, publish = true, onProgress = console.log, onBatch }) {
  const unique = new Map();
  for (const { group, itemId } of resolved) {
    const key = productKey(group, itemId);
    // Recheck the journal under the publication lock before the first upload.
    if (publish && state[key]?.status === 'pending') {
      throw pendingError(`待确认记录：${state[key].group} / ${itemId}。请先在千牛核对。`);
    }
    if (publish && (state[key]?.status === 'published' || unique.has(key))) {
      onProgress(`跳过重复组 ${group.key} / ${itemId}`);
    } else {
      unique.set(key, { group, itemId });
    }
  }
  const previousVacancies = new Map();
  const remaining = new Map();
  for (const { itemId } of unique.values()) remaining.set(itemId, (remaining.get(itemId) ?? 0) + 1);
  let completed = 0;
  let lastSubmit = 0;
  const archived = [];
  const archive = async () => {
    for (const keyword of archives.keys()) {
      const name = await archiveIfComplete(config, state, archives, keyword, onProgress);
      if (name) archived.push(name);
    }
  };
  onBatch?.('检查已发布记录和归档条件');
  if (publish) await archive();
  for (const [key, { group, itemId }] of unique) {
    const stage = (message, kind) => onBatch?.(`${group.key} · ${message}`, kind);
    const remainingDelay = lastSubmit + config.jobDelayMs - Date.now();
    if (remainingDelay > 0) {
      stage('等待下一组');
      await delay(remainingDelay);
    }
    const prepareStart = performance.now();
    stage(`处理 ${group.images.length} 张图片`);
    onProgress(`正在准备 ${group.key} / ${itemId}，共 ${group.images.length} 张图`);
    const images = await prepareImages(group);
    const imageTime = performance.now() - prepareStart;
    const prepared = await material.prepare(itemId, images, {
      vacanciesBelow: previousVacancies.get(itemId),
      neededSlots: remaining.get(itemId),
      onStage: stage,
    });
    const timing = prepared.timings;
    onProgress(`图片处理 ${seconds(imageTime)}，定位 ${seconds(timing.locate)}，上传 ${seconds(timing.upload)}，AI 文案 ${seconds(timing.copy)}。标题 ${prepared.copy.title}`);
    if (!publish) {
      onProgress('图文预览已就绪。关闭独立浏览器可退出。');
      return { completed, archived, preview: true };
    }
    const entry = { group: group.key, itemId, title: prepared.copy.title, status: 'pending', time: new Date().toISOString(),
      ...(prepared.listing?.cover && { expectedCover: prepared.listing.cover }) };
    let hasPending = false;
    const submitStart = Date.now();
    try {
      stage('正在向千牛提交图文');
      const materialId = await material.submit(prepared, async () => {
        state[key] = entry;
        await saveState(runtime, state);
        hasPending = true;
        lastSubmit = Date.now();
      }, () => stage('正在回查千牛发布结果'));
      state[key] = { ...entry, status: 'published', time: new Date().toISOString(),
        ...(materialId && { id: materialId }) };
      onProgress(`提交与回查 ${seconds(Date.now() - submitStart)}${materialId ? '，素材 ID ' + materialId : ''}`);
      await saveState(runtime, state);
    } catch (error) {
      if (!hasPending) throw error;
      throw pendingError(`${group.key} / ${itemId} 的提交结果待核对。请检查素材列表后运行 resolve。`, error);
    }
    previousVacancies.set(itemId, prepared.vacancies);
    remaining.set(itemId, remaining.get(itemId) - 1);
    completed++;
    onProgress(`千牛已确认发布 ${group.key} / ${itemId}`);
    stage('千牛已确认发布');
    await archive();
  }
  onProgress(`本批千牛已确认 ${completed} 组`);
  return { completed, archived };
}

function pendingError(message, cause) {
  const error = new Error(message, { cause });
  error.code = 'SOUTU_PENDING';
  return error;
}
