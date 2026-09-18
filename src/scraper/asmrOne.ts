import { retryGet } from './axios';
import { nameToUUID } from './utils';
import { idNumberToCode, getIdDigitFromString } from '../filesystem/idConverter';
import type { CoverUrls } from './dlsite-new';

// ===== ASMR ONE 多 URL 轮换 =====

/** 候选 API 地址列表 */
const CANDIDATE_URLS = [
  'https://api.asmr.one',
  'https://api.asmr-200.com',
  'https://api.asmr-100.com',
  'https://api.asmr-300.com',
];

/** URL 缓存有效期（毫秒） */
const URL_CACHE_TTL = 20 * 60 * 1000; // 20 分钟

let cachedUrl: string | null = null;
let cachedUrlExpiry = 0;

/**
 * 从候选列表中选取一个可用的 ASMR ONE API 地址。
 * 会依次尝试每个候选地址（HEAD 请求），选取第一个响应的，缓存 20 分钟。
 */
async function selectWorkingUrl(): Promise<string> {
  const now = Date.now();

  // 缓存命中且未过期
  if (cachedUrl && now < cachedUrlExpiry) {
    return cachedUrl;
  }

  console.log('[ASMR ONE] 开始 URL 可用性测试...');
  for (const candidate of CANDIDATE_URLS) {
    try {
      const response = await retryGet(`${candidate}/api/workInfo/1`, {
        retry: { limit: 0 }, // 不做重试，快速失败
        timeout: 5000,
        headers: { cookie: 'locale=zh-cn' },
      });
      if (response.data) {
        cachedUrl = candidate;
        cachedUrlExpiry = now + URL_CACHE_TTL;
        console.log(`[ASMR ONE] ✅ 选定 ${candidate}，有效期至 ${new Date(cachedUrlExpiry).toISOString()}`);
        return cachedUrl;
      }
    } catch {
      console.log(`[ASMR ONE] ❌ ${candidate} 不可用`);
    }
  }

  // 全部不可用，回退到第一个
  console.warn('[ASMR ONE] 所有候选 URL 均不可用，使用默认地址');
  cachedUrl = CANDIDATE_URLS[0];
  cachedUrlExpiry = now + URL_CACHE_TTL;
  return cachedUrl;
}

// ===== 抓取逻辑 =====

/** 获取 workInfo 原始数据（自动在候选镜像中挑选可用地址） */
async function fetchWorkInfo(id: number): Promise<Record<string, unknown>> {
  const baseUrl = await selectWorkingUrl();

  const rjcode = idNumberToCode(id);
  const digits = getIdDigitFromString(rjcode);
  const url = `${baseUrl}/api/workInfo/${digits}`;
  const response = await retryGet(url, {
    retry: {},
    headers: { cookie: 'locale=zh-cn' },
  });
  return response.data as Record<string, unknown>;
}

async function scrapeWorkMetadataFromAsmrOne(id: number): Promise<Record<string, unknown>> {
  const data = await fetchWorkInfo(id);

  // va的UUID可能和asmrOne不同，这里做一次强制转换
  (data.vas as Array<{ id: string; name: string }>).forEach((va) => {
    va.id = nameToUUID(va.name);
  });

  data.original_work_id = id;

  return data;
}

/**
 * 从 ASMR ONE workInfo 接口获取封面 URL（DLsite 封面缺失时的补充来源）。
 * 返回结构与 DLsite 的 getCoverUrlsFromDLsite 一致：{ main, sam, '240x240' }。
 * @param {number} id work id
 */
async function getCoverUrlsFromAsmrOne(id: number): Promise<CoverUrls | null> {
  const rjcode = idNumberToCode(id);
  try {
    const data = await fetchWorkInfo(id);

    const result: Partial<CoverUrls> = {};
    if (typeof data.mainCoverUrl === 'string' && data.mainCoverUrl) result.main = data.mainCoverUrl;
    if (typeof data.samCoverUrl === 'string' && data.samCoverUrl) result.sam = data.samCoverUrl;
    if (typeof data.thumbnailCoverUrl === 'string' && data.thumbnailCoverUrl) result['240x240'] = data.thumbnailCoverUrl;

    if (Object.keys(result).length > 0) {
      console.log(`[${rjcode}] ASMR ONE 封面 URL 提取完成:`, result);
      return result as CoverUrls;
    }
    console.log(`[${rjcode}] ASMR ONE workInfo 无封面 URL 字段（作品无封面数据）`);
    return null;
  } catch (err) {
    console.log(`[${rjcode}] 从 ASMR ONE 获取封面 URL 失败:`, err);
    return null;
  }
}

export { scrapeWorkMetadataFromAsmrOne, getCoverUrlsFromAsmrOne };