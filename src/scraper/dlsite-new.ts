/**
 * dlsite-new.ts — 重写 DLsite 元数据抓取
 *
 * 相比原始 dlsite.ts 的改进：
 * 1. 返回强类型接口 (DLSiteStaticResponse / DLSiteDynamicResponse)
 * 2. 多 URL 重试：每个请求先在多个 URL 模板间依次尝试，单 URL 内部也有重试
 * 3. URL 模板可扩展，默认从 config.kikoeruMetaServerUrl 构建
 *
 * 四个导出函数：
 *   newDLSiteStatic         — 原始 static API 请求
 *   newDLSiteDynamic        — 原始 dynamic API 请求
 *   newDLSiteStaticExtended — static + 后处理 (HVDB vas 回退等)
 *   newDLSiteDynamicExtended — dynamic + 后处理 (parent/original 查找等)
 */

import { retryGet } from './axios';
import { decryptDataIfNeed, getKeyAndIV, nameToUUID } from './utils';
import { scrapeWorkMetadataFromHVDB } from './hvdb';
import { idNumberToCode, getIDTypeString, codeToIdNumber, circleCodeToId } from '../filesystem/idConverter';
import { config } from '../config';
import type {
  DLSiteStaticResponse,
  DLSiteDynamicResponse,
  DLSiteStaticWorkData,
  DLSiteDynamicWorkData,
  DLSiteRateCountDetail,
  DLSiteRankItem,
} from './dlsite-interface';

// ============================================================
// 处理后的元数据类型
// ============================================================

/** Static API 经处理后提取的作品元数据 */
export interface DLSiteStaticWorkMetadata {
  id: number;
  title: string;
  tags: { id: number; name: string }[];
  vas: { id: string; name: string }[];
  circle: { id: number; name: string };
  nsfw: boolean;
  release: string;
  series?: { id: number; name: string };
  translation_info?: {
    is_translation_agree?: boolean;
    is_volunteer?: boolean;
    is_original?: boolean;
    is_parent?: boolean;
    is_child?: boolean;
    original_workno?: string;
    parent_workno?: string | null;
    child_worknos?: string[];
    lang?: string;
    translation_bonus_langs?: string[];
  };
}

/** Dynamic API 经处理后提取的作品动态元数据 */
export interface DLSiteDynamicWorkMetadata {
  dl_count: string;
  rate_average_2dp: number;
  rate_count: number;
  rate_count_detail: DLSiteRateCountDetail[];
  review_count: number;
  price: number;
  rank?: DLSiteRankItem[];
  translation_lang: string | null;
  original_work_id: number | null;
}

// ============================================================
// 常量
// ============================================================

const globalKeyAndIv = getKeyAndIV(config.metaCryptoKey);
const defaultNVA = { id: nameToUUID('N/A'), name: 'N/A' };
const TITLE_PATTERN = / \[.+\] \| DLsite$/;
const RELEASE_PATTERN = /\d{4}-\d{2}-\d{2}/;

// ============================================================
// URL 模板构建（可扩展）
// ============================================================

/** 构建默认 static URL 模板列表 */
function getDefaultStaticUrlTemplates(): string[] {
  return [
    `https://www.dlsite.com/maniax/api/=/product.json?workno={code}`,
    `${config.kikoeruMetaServerUrl}/api/static/{code}`,
  ];
}

/** 构建默认 dynamic URL 模板列表 */
function getDefaultDynamicUrlTemplates(): string[] {
  return [
    `https://www.dlsite.com/maniax-touch/product/info/ajax?product_id={code}`,
    `${config.kikoeruMetaServerUrl}/api/dynamic/{code}`,
  ];
}

// ============================================================
// 多 URL 重试核心
// ============================================================

/**
 * 依次尝试多个 URL 模板，每个 URL 内部由 retryGet 处理单 URL 重试。
 * 所有模板均失败时抛出聚合错误。
 *
 * @param code      作品番号 (如 "RJ128949")
 * @param urlTemplates  URL 模板列表，使用 {code} 占位
 * @param requestConfig  额外 axios 配置（headers 等）
 * @param skipEmptyCheck  dynamic API 返回 []/{} 属于正常（无数据），不应跳 URL；static 才需要
 */
async function fetchWithMultiUrlRetry<T>(
  code: string,
  urlTemplates: string[],
  requestConfig?: Record<string, unknown>,
  skipEmptyCheck?: boolean,
): Promise<T> {
  if (urlTemplates.length === 0) {
    throw new Error(`[${code}] 未提供任何 URL 模板`);
  }

  const errors: Array<{ template: string; message: string }> = [];

  for (const template of urlTemplates) {
    const url = template.replace('{code}', code);
    try {
      console.log(`[${code}] 请求 URL: ${url}`);
      const response = await retryGet(url, {
        retry: {},
        ...(requestConfig || {}),
      });
      const data = decryptDataIfNeed(response.data, globalKeyAndIv) as T;

      // dynamic API 返回 [] / {} 属于正常（无数据由调用方 parent 回退处理），static 才跳
      if (!skipEmptyCheck) {
        if (data === null || data === undefined) {
          throw new Error(`响应内容为空 (null/undefined)`);
        }
        if (Array.isArray(data) && (data as unknown[]).length === 0) {
          throw new Error(`响应内容为空数组 []`);
        }
        if (typeof data === 'object' && !Array.isArray(data) && Object.keys(data as object).length === 0) {
          throw new Error(`响应内容为空对象 {}`);
        }
      }

      console.log(`[${code}] URL 请求成功: ${url}`);
      return data;
    } catch (error: unknown) {
      const err = error as { response?: { status?: number }; message?: string };
      const msg = err.response?.status
        ? `HTTP ${err.response.status}`
        : (err.message || String(error));
      console.log(`[${code}] URL 请求失败 (${url}): ${msg}`);
      errors.push({ template, message: msg });
    }
  }

  throw new Error(
    `[${code}] 所有 ${urlTemplates.length} 个 URL 模板请求均失败:\n` +
    errors.map((e, i) => `  ${i + 1}. ${e.template} → ${e.message}`).join('\n'),
  );
}

// ============================================================
// newDLSiteStatic — 原始 static API 请求
// ============================================================

/**
 * 获取作品的 static 元数据（原始 API 响应）。
 *
 * @param code              作品番号，如 "RJ128949"
 * @param extraUrlTemplates  额外的 URL 模板（追加在默认模板之后）
 * @param requestConfig      额外 axios 请求配置
 */
export async function newDLSiteStatic(
  code: string,
  extraUrlTemplates?: string[],
  requestConfig?: Record<string, unknown>,
): Promise<DLSiteStaticResponse> {
  const templates = [
    ...getDefaultStaticUrlTemplates(),
    ...(extraUrlTemplates || []),
  ];
  return fetchWithMultiUrlRetry<DLSiteStaticResponse>(code, templates, requestConfig);
}

// ============================================================
// newDLSiteDynamic — 原始 dynamic API 请求
// ============================================================

/**
 * 获取作品的 dynamic 元数据（原始 API 响应）。
 *
 * @param code              作品番号，如 "RJ128949"
 * @param extraUrlTemplates  额外的 URL 模板（追加在默认模板之后）
 * @param requestConfig      额外 axios 请求配置
 */
export async function newDLSiteDynamic(
  code: string,
  extraUrlTemplates?: string[],
  requestConfig?: Record<string, unknown>,
): Promise<DLSiteDynamicResponse> {
  const templates = [
    ...getDefaultDynamicUrlTemplates(),
    ...(extraUrlTemplates || []),
  ];
  return fetchWithMultiUrlRetry<DLSiteDynamicResponse>(code, templates, requestConfig, true /* skipEmptyCheck */);
}

// ============================================================
// 后处理辅助函数
// ============================================================

/**
 * 从 Static API 原始响应中提取作品元数据。
 * 对应原始 scrapeDlsiteJsonObject 的逻辑。
 */
function extractStaticWorkMetadata(
  id: number,
  rjcode: string,
  response: DLSiteStaticResponse,
): DLSiteStaticWorkMetadata {
  const arr = getStaticWorkDataArray(response);
  const data = arr[0];

  const work: DLSiteStaticWorkMetadata = {
    id,
    title: (data.product_name || '').replace(TITLE_PATTERN, ''),
    tags: (data.genres || []).map((v) => ({ id: v.id, name: v.name })),
    vas: [],
    circle: {
      id: circleCodeToId(data.maker_id),
      name: data.maker_name || '',
    },
    nsfw: data.age_category === 3,
    release: (RELEASE_PATTERN.exec(data.regist_date || data.update_date || '1970-01-01') || [''])[0],
    series: undefined,
    translation_info: (data as unknown as Record<string, unknown>).translation_info as DLSiteStaticWorkMetadata['translation_info'],
  };

  // 从 creaters 提取声优
  if (data.creaters && !Array.isArray(data.creaters) && data.creaters.voice_by) {
    work.vas = data.creaters.voice_by.map((v) => ({
      id: nameToUUID(v.name),
      name: v.name,
    }));
  }

  return work;
}

/**
 * 获取作品的翻译关联信息（original_work_id, translation_lang）。
 * 对应原始 scrapeTranslationInfoFromDLsite 的逻辑。
 */
async function getTranslationInfo(
  id: number,
  extraStaticUrlTemplates?: string[],
): Promise<{ original_work_id: number; translation_lang: string | null }> {
  const rjcode = idNumberToCode(id);
  const result = { original_work_id: id, translation_lang: null as string | null };

  try {
    const response = await newDLSiteStatic(rjcode, extraStaticUrlTemplates);
    const arr = getStaticWorkDataArray(response);
    const info = arr[0];
    if (!info) return result;

    if (info.translation_info?.is_original) {
      return result;
    }

    const originalWorkno = info.translation_info?.original_workno;
    if (originalWorkno) {
      result.original_work_id = codeToIdNumber(originalWorkno);
      result.translation_lang = info.translation_info.lang ?? null;
    }
  } catch (err) {
    console.error(`[${rjcode}] 获取翻译信息失败:`, err);
  }

  return result;
}

// ============================================================
// 响应格式规范化
// DLsite 原始 API 和 KikoeruMeta API 返回格式不同：
//   DLsite raw:    dynamic → {"RJxxxxx": {...}}, static → [{...}]
//   KikoeruMeta:   dynamic → {"data": {"RJxxxxx": {...}}, "debug": {...}}, static → {"data": [{...}], "debug": {...}}
// 以下 helper 统一处理两种格式
// ============================================================

/** 从 dynamic API 响应中提取作品数据，兼容 DLsite raw 和 KikoeruMeta 两种格式 */
function getDynamicWorkData(
  response: DLSiteDynamicResponse,
  code: string,
): DLSiteDynamicWorkData | undefined {
  const raw = response as unknown as Record<string, unknown>;
  // KikoeruMeta 格式: response.data[code]
  return (raw.data as Record<string, unknown>)?.[code] as DLSiteDynamicWorkData | undefined
    // DLsite raw 格式: response[code]
    ?? raw?.[code] as DLSiteDynamicWorkData | undefined;
}

/** 从 static API 响应中提取作品数据数组，兼容 DLsite raw 和 KikoeruMeta 两种格式 */
function getStaticWorkDataArray(
  response: DLSiteStaticResponse,
): DLSiteStaticWorkData[] {
  const raw = response as unknown as Record<string, unknown>;
  const rawData = raw.data;
  if (Array.isArray(rawData) && rawData.length > 0) {
    return rawData as DLSiteStaticWorkData[];
  }
  // DLsite raw 格式: response 本身就是数组
  if (Array.isArray(raw) && raw.length > 0) {
    return raw as unknown as DLSiteStaticWorkData[];
  }
  throw new Error('Static API 返回数据为空或格式无法识别');
}

// ============================================================
// parent 作品 static 数据回退（内部辅助函数）
// ============================================================

/**
 * 当作品自身 static 数据获取失败时，尝试通过 parent 作品（id-1）回退。
 * 必须通过 child_worknos 确认父子关系后才使用。
 *
 * @returns parent 的 static 数据（id 已修正为孩子 id），失败返回 null
 */
async function tryParentStaticFallback(id: number): Promise<DLSiteStaticWorkMetadata | null> {
  const rjcode = idNumberToCode(id);
  const parentId = id - 1;
  const parentRjcode = idNumberToCode(parentId);

  console.log(`[${rjcode}] 尝试通过 parent 作品 ${parentRjcode} (id=${parentId}) 获取 static 数据...`);

  try {
    const response = await newDLSiteStatic(parentRjcode);
    const parentStaticData = extractStaticWorkMetadata(parentId, parentRjcode, response);

    const childWorknos: string[] = parentStaticData.translation_info?.child_worknos ?? [];
    if (!childWorknos.includes(rjcode)) {
      console.log(`[${rjcode}] parent ${parentRjcode} 的 child_worknos 不包含 ${rjcode}，放弃回退`);
      return null;
    }

    console.log(`[${rjcode}] ✅ 确认是 ${parentRjcode} 的 child 作品，使用 parent static 数据`);
    parentStaticData.id = id;
    return parentStaticData;
  } catch (err) {
    console.log(`[${rjcode}] parent ${parentRjcode} static 数据获取也失败:`, err);
    return null;
  }
}

// ============================================================
// newDLSiteStaticExtended — static + 后处理（含回退）
// ============================================================

/**
 * 获取作品 static 元数据，并进行后处理：
 * 1. 从原始 API 响应提取结构化元数据
 * 2. vas 缺失时（仅 RJ 作品）从 HVDB 回退抓取
 * 3. 仍然无 vas 时填充默认 N/A
 *
 * @param id                  作品内部 id（数字）
 * @param extraUrlTemplates   额外的 static URL 模板
 */
export async function newDLSiteStaticExtended(
  id: number,
  extraUrlTemplates?: string[],
): Promise<DLSiteStaticWorkMetadata> {
  const rjcode = idNumberToCode(id);

  // 1. 直接请求
  try {
    const response = await newDLSiteStatic(rjcode, extraUrlTemplates);
    const work = extractStaticWorkMetadata(id, rjcode, response);

    // vas 回退逻辑：先从 HVDB 补足，再不行用默认 N/A
    if (work.vas.length === 0) {
      const idTypeString = getIDTypeString(rjcode);
      // HVDB 仅有 RJ 作品的声优数据
      if (idTypeString === 'RJ') {
        try {
          const hvdbMetadata = await scrapeWorkMetadataFromHVDB(id);
          work.vas = hvdbMetadata.vas;
        } catch (e) {
          console.log(`[${rjcode}] HVDB 声优抓取失败，假定无 VA，error:`, e);
        }
      }
      if (work.vas.length === 0) {
        work.vas.push(defaultNVA);
      }
    }

    console.log(`[${rjcode}] Static 元数据提取完成`);
    return work;
  } catch (directErr) {
    // 2. 直接请求失败，通过 parent 作品 (id-1) 回退
    console.log(`[${rjcode}] Static 元数据获取失败，尝试 parent 作品 (id-1) 回退...`);
    const parentData = await tryParentStaticFallback(id);
    if (parentData) return parentData;

    throw directErr;
  }
}

// ============================================================
// newDLSiteDynamicExtended — dynamic + 后处理
// ============================================================

/**
 * 获取作品 dynamic 元数据，并进行后处理：
 * 1. 从 dynamic API 响应中查找对应番号的数据
 * 2. 找不到时通过 static API 查找 parent 作品，再用 parent 番号查 dynamic
 * 3. 翻译作品缺失 rate_average_2dp 时从 parent 作品补足
 * 4. 获取翻译关联信息 (original_work_id, translation_lang)
 *
 * @param id                       作品内部 id（数字）
 * @param extraDynamicUrlTemplates 额外的 dynamic URL 模板
 * @param extraStaticUrlTemplates  额外的 static URL 模板（用于 parent/original 查找）
 */
export async function newDLSiteDynamicExtended(
  id: number,
  extraDynamicUrlTemplates?: string[],
  extraStaticUrlTemplates?: string[],
): Promise<DLSiteDynamicWorkMetadata> {
  const rjcode = idNumberToCode(id);

  // 1. 获取 dynamic 数据
  const response = await newDLSiteDynamic(rjcode, extraDynamicUrlTemplates);
  let data = getDynamicWorkData(response, rjcode);

  // 2. 找不到本作品数据时，尝试通过 static API 查找 parent 作品
  if (data === undefined) {
    console.log(`[${rjcode}] 无法获取到动态元数据，尝试读取 parent 作品数据`);
    try {
      const staticResponse = await newDLSiteStatic(rjcode, extraStaticUrlTemplates);
      const staticArr = getStaticWorkDataArray(staticResponse);
      const parentWorkno = staticArr[0]?.translation_info?.parent_workno;
      if (parentWorkno) {
        console.log(`[${rjcode}] parent 作品为 ${parentWorkno}，尝试获取动态元数据`);
        const parentResponse = await newDLSiteDynamic(parentWorkno, extraDynamicUrlTemplates);
        data = getDynamicWorkData(parentResponse, parentWorkno);
        if (data === undefined) {
          console.log(`[${rjcode}] 读取 parent 作品动态元数据失败`);
        }
      }
    } catch (err) {
      console.error(`[${rjcode}] 尝试通过 parent 作品获取动态元数据失败:`, err);
    }
  }

  // 3. 修复翻译作品 rate_average_2dp 缺失的问题
  if (data && !data.rate_average_2dp && data.translation_info?.parent_workno) {
    const parentWorkno = data.translation_info.parent_workno;
    try {
      console.log(`[${rjcode}] 翻译作品缺少评分，从 parent ${parentWorkno} 获取`);
      const parentResponse = await newDLSiteDynamic(parentWorkno, extraDynamicUrlTemplates);
      data.rate_average_2dp = getDynamicWorkData(parentResponse, parentWorkno)?.rate_average_2dp || 0.0;
    } catch (err) {
      console.error(`[${rjcode}] 从 parent 获取 rate_average_2dp 失败:`, err);
      data.rate_average_2dp = 0.0;
    }
  }

  // 4. dynamic 数据缺失时返回默认值（对应旧 HTML scraper 对空页面的默认处理）
  if (!data) {
    console.log(`[${rjcode}] 无法获取动态元数据，使用默认值`);
    return {
      dl_count: '0',
      rate_average_2dp: 0.0,
      rate_count: 0,
      rate_count_detail: [],
      review_count: 0,
      price: 0,
      rank: undefined,
      translation_lang: null,
      original_work_id: id,
    };
  }

  // 5. 获取翻译关联信息
  const translationInfo = await getTranslationInfo(id, extraStaticUrlTemplates);

  // 6. 构建结果
  const work: DLSiteDynamicWorkMetadata = {
    dl_count: data.dl_count ? String(data.dl_count) : '0',
    rate_average_2dp: data.rate_average_2dp ?? 0.0,
    rate_count: data.rate_count ?? 0,
    rate_count_detail: data.rate_count_detail ?? [],
    review_count: data.review_count ?? 0,
    price: data.price ?? 0,
    rank: data.rank?.length ? data.rank : undefined,
    translation_lang: translationInfo.translation_lang,
    original_work_id: translationInfo.original_work_id,
  };

  console.log(`[${rjcode}] Dynamic 元数据提取完成`);
  return work;
}

// ============================================================
// newScrapeWorkMetadataFromDLsite — 合并 static + dynamic 元数据
// ============================================================

/**
 * 抓取作品完整元数据（static + dynamic），对等替换旧的 scrapeWorkMetadataFromDLsite。
 *
 * 相比旧版改进：
 * 1. 底层使用 newDLSiteStaticExtended / newDLSiteDynamicExtended，自带多 URL 重试
 * 2. 内部已处理 DLsite + KikoeruMeta 数据源回退，无需外部多次调用
 * 3. 翻译作品自动修正社团信息（使用原始作品的 circle）
 *
 * @param id  作品内部 id（数字）
 */
export async function newScrapeWorkMetadataFromDLsite(
  id: number,
): Promise<DLSiteStaticWorkMetadata & DLSiteDynamicWorkMetadata> {
  const rjcode = idNumberToCode(id);

  // 1. 获取 dynamic 元数据
  const dynamicData = await newDLSiteDynamicExtended(id);

  // 2. 获取 static 元数据
  const staticData = await newDLSiteStaticExtended(id);

  // 3. 翻译作品修正社团信息
  //    翻译作品的 circle 是翻译者，需要替换成原始作品的社团
  if (staticData.id !== dynamicData.original_work_id) {
    console.log(
      `[${rjcode}] 作品为翻译版 (original=${idNumberToCode(dynamicData.original_work_id!)})，用原始作品社团信息替换`,
    );
    try {
      const originalStaticData = await newDLSiteStaticExtended(dynamicData.original_work_id!);
      staticData.circle = originalStaticData.circle;
    } catch (err) {
      console.error(`[${rjcode}] 获取原始作品社团信息失败:`, err);
    }
  }

  // 4. 合并 static + dynamic（dynamic 属性覆盖同名 static 属性）
  const work = Object.assign({}, staticData, dynamicData);
  console.log(`[${rjcode}] 完整元数据抓取完成`);
  return work;
}