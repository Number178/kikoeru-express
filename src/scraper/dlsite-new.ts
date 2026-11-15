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
  DLSiteStaticWorkData,
  DLSiteDynamicWorkData,
  DLSiteRateCountDetail,
  DLSiteRankItem,
} from './dlsite-interface';

// ============================================================
// 封面类型
// ============================================================

export type CoverType = 'main' | 'sam' | '240x240';
export type CoverUrls = Record<CoverType, string>;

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
export { defaultNVA };
const TITLE_PATTERN = / \[.+\] \| DLsite$/;
const RELEASE_PATTERN = /\d{4}-\d{2}-\d{2}/;

/**
 * DLsite translation_info.lang → DLsite locale。
 * 翻译作品只有在 locale 与译文语言一致时才会返回译文标题；
 * 否则返回的是日文原名（如 RJ01513234 的 CHI_HANT 作品在 ja-jp/zh-cn 下仍是日文标题）。
 */
const translationLangToLocaleLangMap = new Map([
  [`CHI_HANS`, `zh-cn`],
  [`CHI_HANT`, `zh-tw`],
]);

/**
 * 将 translation_info.lang 转换成抓取 static 时该用的 locale。
 * 无法映射时回退 defaultLang（通常是 config.tagLanguage）。
 */
export function translationLangToLocaleLang(transLang: string | null | undefined, defaultLang: string): string {
  return (transLang && translationLangToLocaleLangMap.get(transLang)) || defaultLang;
}

// ============================================================
// URL 模板构建（可扩展）
// ============================================================

/** 构建默认 static URL 模板列表；locale 决定标题/标签的显示语言 */
function getDefaultStaticUrlTemplates(locale: string = config.tagLanguage): string[] {
  return [
    `https://www.dlsite.com/maniax/api/=/product.json?workno={code}&locale=${locale}`,
    `${config.kikoeruMetaServerUrl}/api/static/{code}?locale=${locale}`,
  ];
}

/** 构建默认 dynamic URL 模板列表 */
function getDefaultDynamicUrlTemplates(): string[] {
  return [
    `https://www.dlsite.com/maniax-touch/product/info/ajax?product_id={code}&locale=${config.tagLanguage}`,
    `${config.kikoeruMetaServerUrl}/api/dynamic/{code}?locale=${config.tagLanguage}`,
  ];
}

/**
 * 给请求配置补上 locale cookie。
 * DLsite 认 URL 上的 ?locale=；自建 KikoeruMeta 镜像只从 Cookie 读取 locale（见 kikoeru-meta
 * `parseCookie(cookieStr, "locale")`）。两者都带上才能保证直连和镜像回退拿到同一语言的标题。
 */
function withLocaleCookie(
  requestConfig: Record<string, unknown> | undefined,
  locale: string,
): Record<string, unknown> {
  const headers = (requestConfig?.headers as Record<string, string> | undefined) ?? {};
  return {
    ...(requestConfig ?? {}),
    headers: {
      ...headers,
      cookie: `locale=${locale}`,
    },
  };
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
  const errors: Array<{ template: string; message: string }> = [];

  for (const template of urlTemplates) {
    const url = template.replace('{code}', code);
    try {
      console.log(`[${code}] 请求 URL: ${url}`);
      const response = await retryGet(url, {
        retry: {},
        ...(requestConfig || {}),
      });
      const raw = decryptDataIfNeed(response.data, globalKeyAndIv) as Record<string, unknown>;

      // KikoeruMeta 格式 { "data": ..., "debug": ... } → 剥离 data 包装，统一为 DLsite raw 格式
      const data: unknown = (typeof raw === 'object' && !Array.isArray(raw) && 'data' in raw)
        ? raw.data
        : raw;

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
      return data as T;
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
    errors.map((e, i) => `  ${i + 1} → ${e.message}`).join('\n'),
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
 * @param locale            请求 locale，默认 config.tagLanguage；
 *                          翻译作品应传译文语言对应的 locale（见 translationLangToLocaleLang）
 */
export async function newDLSiteStatic(
  code: string,
  extraUrlTemplates?: string[],
  requestConfig?: Record<string, unknown>,
  locale?: string,
): Promise<DLSiteStaticWorkData> {
  const staticLocale = locale || config.tagLanguage;
  const templates = [
    ...getDefaultStaticUrlTemplates(staticLocale),
    ...(extraUrlTemplates || []),
  ];
  const arr = await fetchWithMultiUrlRetry<DLSiteStaticWorkData[]>(
    code,
    templates,
    withLocaleCookie(requestConfig, staticLocale),
  );
  return arr[0];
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
): Promise<DLSiteDynamicWorkData> {
  const templates = [
    ...getDefaultDynamicUrlTemplates(),
    ...(extraUrlTemplates || []),
  ];
  const dict = await fetchWithMultiUrlRetry<Record<string, DLSiteDynamicWorkData>>(code, templates, requestConfig, true);
  return dict[code];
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
  data: DLSiteStaticWorkData,
): DLSiteStaticWorkMetadata {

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
    const info = await newDLSiteStatic(rjcode, extraStaticUrlTemplates);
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
// parent 作品 static 数据回退（内部辅助函数）
// ============================================================

/**
 * 当作品自身 static 数据获取失败时，尝试通过 parent 作品（id-1）回退。
 * 必须通过 child_worknos 确认父子关系后才使用。
 *
 * @returns parent 的原始 static 响应，失败返回 null
 */
async function tryParentStaticFallback(
  id: number,
  extraUrlTemplates?: string[],
  locale?: string,
): Promise<DLSiteStaticWorkData | null> {
  const rjcode = idNumberToCode(id);
  const parentId = id - 1;
  const parentRjcode = idNumberToCode(parentId);

  console.log(`[${rjcode}] 尝试通过 parent 作品 ${parentRjcode} (id=${parentId}) 获取 static 数据...`);

  try {
    const data = await newDLSiteStatic(parentRjcode, extraUrlTemplates, undefined, locale);
    const childWorknos: string[] = data.translation_info?.child_worknos ?? [];
    if (!childWorknos.includes(rjcode)) {
      console.log(`[${rjcode}] parent ${parentRjcode} 的 child_worknos 不包含 ${rjcode}，放弃回退`);
      return null;
    }

    console.log(`[${rjcode}] ✅ 确认是 ${parentRjcode} 的 child 作品，使用 parent static 数据`);
    return data;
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
 * @param locale              static 请求 locale，默认 config.tagLanguage；翻译作品传译文语言对应的 locale
 */
export async function newDLSiteStaticExtended(
  id: number,
  extraUrlTemplates?: string[],
  locale?: string,
): Promise<DLSiteStaticWorkData> {
  const rjcode = idNumberToCode(id);

  try {
    return await newDLSiteStatic(rjcode, extraUrlTemplates, undefined, locale);
  } catch (directErr) {
    console.log(`[${rjcode}] Static 元数据获取失败，尝试 parent 作品 (id-1) 回退...`);
    const parentData = await tryParentStaticFallback(id, extraUrlTemplates, locale);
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
): Promise<DLSiteDynamicWorkData> {
  const rjcode = idNumberToCode(id);

  // 1. 获取 dynamic 数据
  let data = await newDLSiteDynamic(rjcode, extraDynamicUrlTemplates).catch(() => undefined as DLSiteDynamicWorkData | undefined);

  // 2. 找不到本作品数据时，通过 newDLSiteStaticExtended 获取 static（自带 parent 回退），
  //    然后依次尝试 workno → original_workno → parent_workno → child_worknos 回退查 dynamic
  if (data === undefined) {
    console.log(`[${rjcode}] 无法获取到动态元数据，尝试通过 static Extended 回退`);
    try {
      const staticData = await newDLSiteStaticExtended(id);
      const ti = staticData.translation_info;
      const candidates: string[] = [
        staticData.workno,
        ti?.original_workno,
        ti?.parent_workno,
        ...(ti?.child_worknos ?? []),
      ].filter((c): c is string => !!c && c !== rjcode);

      for (const candidate of candidates) {
        try {
          console.log(`[${rjcode}] 尝试用 workno ${candidate} 查询 dynamic`);
          data = await newDLSiteDynamic(candidate, extraDynamicUrlTemplates);
          if (data) {
            console.log(`[${rjcode}] ✅ 通过 workno ${candidate} 获取 dynamic 成功`);
            break;
          }
        } catch { /* 继续下一个 */ }
      }
    } catch (err) {
      console.error(`[${rjcode}] static Extended 回退失败:`, err);
    }
  }

  // 3. 修复翻译作品 rate_average_2dp 缺失的问题
  if (data && !data.rate_average_2dp && data.translation_info?.parent_workno) {
    const parentWorkno = data.translation_info.parent_workno;
    try {
      console.log(`[${rjcode}] 翻译作品缺少评分，从 parent ${parentWorkno} 获取`);
      const parentData = await newDLSiteDynamic(parentWorkno, extraDynamicUrlTemplates);
      data.rate_average_2dp = parentData?.rate_average_2dp || 0.0;
    } catch (err) {
      console.error(`[${rjcode}] 从 parent 获取 rate_average_2dp 失败:`, err);
      data.rate_average_2dp = 0.0;
    }
  }

  // 4. 数据完全缺失时返回空数据（由 newScrapeWorkMetadataFromDLsite 补默认值）
  if (!data) {
    console.log(`[${rjcode}] 无法获取动态元数据，返回空数据`);
    return {} as DLSiteDynamicWorkData;
  }

  console.log(`[${rjcode}] Dynamic 元数据提取完成`);
  return data;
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
  const rawDynamic = await newDLSiteDynamicExtended(id);
  const translationInfo = await getTranslationInfo(id);

  // 翻译作品的标题只在 locale 与译文语言一致时才是译文，否则 DLsite 返回日文原名。
  // 这会导致一个问题，比如本地kikoeru设置标签语言locale为zh-cn，那么所有请求都会以 locale=zh-cn 请求，当这样去请求一个繁体翻译作品的meta时，dlsite会因为locale和作品实际locale不一致，返回日文原名。
  // 因此必须要用目标作品的译文信息（dlsite提供）匹配的locale去抓取作品才能抓到译文的标题。
  // 例如 RJ01513234（CHI_HANT）在 zh-cn 下拿到的是日文标题，必须改用 zh-tw 抓 static。
  // 见 https://github.com/Number178/kikoeru-express/pull/26
  const titleLocale = translationLangToLocaleLang(translationInfo.translation_lang, config.tagLanguage);
  if (titleLocale !== config.tagLanguage) {
    console.log(
      `[${rjcode}] 翻译语言 ${translationInfo.translation_lang}，改用 locale=${titleLocale} 抓取 static 标题（配置 locale=${config.tagLanguage}）`,
    );
  }

  // newDLSiteDynamicExtended 无数据时返回 {}（不会是 falsy），所以这里不需要默认分支
  const dynamicMeta: DLSiteDynamicWorkMetadata = {
    dl_count: rawDynamic.dl_count ? String(rawDynamic.dl_count) : '0',
    rate_average_2dp: rawDynamic.rate_average_2dp ?? 0.0,
    rate_count: rawDynamic.rate_count ?? 0,
    rate_count_detail: rawDynamic.rate_count_detail ?? [],
    review_count: rawDynamic.review_count ?? 0,
    price: rawDynamic.price ?? 0,
    rank: rawDynamic.rank?.length ? rawDynamic.rank : undefined,
    translation_lang: translationInfo.translation_lang,
    original_work_id: translationInfo.original_work_id,
  };

  // 2. 获取 static 元数据（标题使用译文语言对应的 locale）
  const staticData = await newDLSiteStaticExtended(id, undefined, titleLocale);
  const staticMeta = extractStaticWorkMetadata(id, rjcode, staticData);

  // 3. vas 回退：HVDB 补足 → N/A 默认
  if (staticMeta.vas.length === 0) {
    if (getIDTypeString(rjcode) === 'RJ') {
      try {
        const hvdbMetadata = await scrapeWorkMetadataFromHVDB(id);
        staticMeta.vas = hvdbMetadata.vas;
      } catch (e) {
        console.log(`[${rjcode}] HVDB 声优抓取失败，假定无 VA，error:`, e);
      }
    }
    if (staticMeta.vas.length === 0) {
      staticMeta.vas.push(defaultNVA);
    }
  }

  console.log(`[${rjcode}] Static 元数据提取完成`);

  // 4. 翻译作品修正社团信息
  if (staticMeta.id !== dynamicMeta.original_work_id && dynamicMeta.original_work_id) {
    console.log(
      `[${rjcode}] 作品为翻译版 (original=${idNumberToCode(dynamicMeta.original_work_id)})，用原始作品社团信息替换`,
    );
    try {
      const originalStaticResp = await newDLSiteStaticExtended(dynamicMeta.original_work_id, undefined, titleLocale);
      const originalStaticData = extractStaticWorkMetadata(dynamicMeta.original_work_id, idNumberToCode(dynamicMeta.original_work_id), originalStaticResp);
      staticMeta.circle = originalStaticData.circle;
    } catch (err) {
      console.error(`[${rjcode}] 获取原始作品社团信息失败:`, err);
    }
  }

  // 5. 合并 static + dynamic
  const work = Object.assign({}, staticMeta, dynamicMeta);
  console.log(`[${rjcode}] 完整元数据抓取完成`);
  return work;
}

// ============================================================
// 封面 URL 提取
// ============================================================

/** 从 raw static API 数据中提取封面 URL */
function extractCoverUrls(rawItem: Record<string, unknown>): CoverUrls | undefined {
  const imageMain = rawItem.image_main as Record<string, string> | undefined;
  const imageThum = rawItem.image_thum as Record<string, string> | undefined;

  const result: Partial<CoverUrls> = {};
  if (imageMain?.url) result.main = `https:${imageMain.url}`;
  if (imageThum?.url) result.sam = `https:${imageThum.url}`;
  if (imageMain?.resize_url) result['240x240'] = `https://img.dlsite.jp/${imageMain.resize_url}_240x240.jpg`;

  return Object.keys(result).length > 0 ? (result as CoverUrls) : undefined;
}

/** 从 static API 获取封面 URL，自带 parent 回退 */
export async function getCoverUrlsFromDLsite(id: number): Promise<CoverUrls | null> {
  const rjcode = idNumberToCode(id);
  try {
    const staticData = await newDLSiteStaticExtended(id);
    const urls = extractCoverUrls(staticData as unknown as Record<string, unknown>);
    if (urls) console.log(`[${rjcode}] 封面 URL 提取完成:`, urls);
    return urls ?? null;
  } catch (err) {
    console.log(`[${rjcode}] 获取封面 URL 失败:`, err);
    return null;
  }
}