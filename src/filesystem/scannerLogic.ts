/**
 * scannerModules 的纯逻辑层。
 *
 * scannerModules 里的编排函数（performScan / performCleanup / performCoverScan /
 * updateMetadata / tryProcessFolderListParallel ...）依赖 DB、provider、process.exit，
 * 只在 fork 子进程里运行，主进程测试拿不到它们的覆盖率。这里把其中「决策 / 计算 / 拼装」
 * 的部分抽成不依赖 I/O 的纯函数，scannerModules 只负责把它们与副作用组合起来；
 * 主进程测试 import 本模块即可逐分支覆盖。
 */
import { join, posix } from 'path';
import { existsSync } from 'fs';
import type { Knex } from 'knex';
import type { CoverType } from '../scraper/dlsite-new';
import type { ScanFolder } from './utils';

// ===== 文件夹去重 / 分类 =====

export interface FolderDedupResult {
  /** 去重后的数组 */
  uniqueList: ScanFolder[];
  /** 键为 code，值为多余的重复项数组（不含 uniqueList 中保留的那一个） */
  duplicateSet: Record<string, ScanFolder[]>;
}

/**
 * 通过数组 arr 中每个对象的 code 属性来对数组去重。
 * 保留同 code 分组中的**最后一个**，其余放进 duplicateSet —— 与改造前逐字节一致。
 */
export function uniqueFolderListSeparate(arr: Array<ScanFolder>): FolderDedupResult {
  const uniqueList: Array<ScanFolder> = [];
  const duplicateSet: Record<string, Array<ScanFolder>> = {};

  for (let i = 0; i < arr.length; i++) {
    for (let j = i + 1; j < arr.length; j++) {
      if (arr[i].code === arr[j].code) {
        duplicateSet[arr[i].code] = duplicateSet[arr[i].code] || [];
        duplicateSet[arr[i].code].push(arr[i]);
        ++i;
      }
    }
    uniqueList.push(arr[i]);
  }

  return {
    uniqueList, // 去重后的数组
    duplicateSet, // 对象，键为code，值为多余的重复项数组
  };
}

/** 按 code 是否为自定义番号，把文件夹分成自定义 / DLsite 两组 */
export function partitionScanFolders(
  folderList: Array<ScanFolder>,
  isCustom: (code: string) => boolean,
): { customCodeFolder: Array<ScanFolder>; dlsiteCodeFolder: Array<ScanFolder> } {
  const customCodeFolder: Array<ScanFolder> = [];
  const dlsiteCodeFolder: Array<ScanFolder> = [];
  for (const folder of folderList) {
    if (isCustom(folder.code)) customCodeFolder.push(folder);
    else dlsiteCodeFolder.push(folder);
  }
  return { customCodeFolder, dlsiteCodeFolder };
}

// ===== 清理失效作品的查询范围 =====

export interface CleanupScopeInput {
  /** config 里已配置的全部媒体库别名 */
  configuredRootFolders: string[];
  /** 勾选框里被选中的媒体库别名 */
  selectedRootFolders: string[];
  /** 勾选框是否「全选」（true 时忽略 selected，按全部已配置媒体库处理） */
  allRootFolders: boolean;
  /** 是否连带清理「所属媒体库已不存在」的孤儿作品 */
  includeOrphanWorks: boolean;
}

export interface CleanupScope {
  /** 实际参与清理的已存在媒体库（全选时 = 全部已配置） */
  scopedRootFolders: string[];
  /** 已配置媒体库名单（识别孤儿作品用） */
  configuredRootFolders: string[];
  includeOrphanWorks: boolean;
  /** none: 没有可清理对象；orphans: 只清理孤儿作品；scoped: 清理指定媒体库(±孤儿) */
  mode: 'none' | 'orphans' | 'scoped';
}

/**
 * 解析清理范围。媒体库分三类：
 *   ① 已勾选且存在 ② 未勾选但存在 ③ 已不存在（root_folder 不在 config 里）
 * ①② 由勾选框决定；③ 由用户单独选择（includeOrphanWorks）决定。
 */
export function resolveCleanupScope(input: CleanupScopeInput): CleanupScope {
  const scopedRootFolders = input.allRootFolders
    ? input.configuredRootFolders
    : input.selectedRootFolders;

  let mode: CleanupScope['mode'];
  if (!scopedRootFolders.length && !input.includeOrphanWorks) {
    mode = 'none'; // 一个媒体库都没配置且不清理孤儿作品：没有可清理的对象
  } else if (!scopedRootFolders.length) {
    mode = 'orphans'; // 一个已配置的媒体库都没勾、但用户选择清理孤儿作品：只清理孤儿作品
  } else {
    mode = 'scoped';
  }

  return {
    scopedRootFolders,
    configuredRootFolders: input.configuredRootFolders,
    includeOrphanWorks: input.includeOrphanWorks,
    mode,
  };
}

/** 清理查询需要的 t_work 行 */
export interface CleanupWorkRow {
  id: number;
  root_folder: string;
  dir: string;
}

/** 按解析出的清理范围构造 t_work 查询（抽出来便于主进程测试生成的 SQL） */
export function buildCleanupQuery(trx: Knex, scope: CleanupScope): Knex.QueryBuilder<CleanupWorkRow, CleanupWorkRow[]> {
  const query = trx('t_work').select('id', 'root_folder', 'dir') as unknown as Knex.QueryBuilder<CleanupWorkRow, CleanupWorkRow[]>;
  if (scope.mode === 'none') {
    // 没有可清理的对象
    return query.whereRaw('1 = 0');
  }
  if (scope.mode === 'orphans') {
    // 只清理孤儿作品
    return query.whereNotIn('root_folder', scope.configuredRootFolders);
  }
  return query.where((builder) => {
    builder.whereIn('root_folder', scope.scopedRootFolders);
    if (scope.includeOrphanWorks) {
      // 孤儿作品：root_folder 不属于任何已配置的媒体库（configuredRootFolders 为空时即全部作品）
      builder.orWhereNotIn('root_folder', scope.configuredRootFolders);
    }
  });
}

// ===== 封面 =====

/** 新增作品时需要抓取的封面类型 */
export const COVER_TYPES: CoverType[] = ['main', 'sam', '240x240'];

/** 本地不存在的封面类型（本地文件不存在即视为缺失） */
export function getLostCoverTypes(
  rjcode: string,
  coverFolderDir: string,
  exists: (filePath: string) => boolean = existsSync,
): CoverType[] {
  return COVER_TYPES.filter((type) => !exists(join(coverFolderDir, `${rjcode}_img_${type}.jpg`)));
}

/**
 * 根据实际下载成功的类型判断封面补齐结果：
 * 请求类型包含主图(main/240x240)时按主图是否成功判定（新增作品必须有大图）；
 * 只请求非主图类型（如仅缺 sam）时，任一类型下载成功即视为补齐成功。
 */
export function resolveCoverResult(
  types: CoverType[],
  successTypes: CoverType[],
): 'added' | 'failed' {
  const hasPrimaryType = types.includes('main') || types.includes('240x240');
  return hasPrimaryType
    ? (successTypes.includes('main') || successTypes.includes('240x240') ? 'added' : 'failed')
    : (successTypes.length > 0 ? 'added' : 'failed');
}

// ===== 入库结果 =====

/**
 * 到这一步元数据其实都已经插入成功，最后根据 coverResult 判断任务结果。
 * coverResult：'added' 成功添加封面，'skipped' 作品在 dlsite 无封面，'failed' 下载封面失败。
 */
export function resolveProcessFolderResult(
  coverResult: string,
  existed: boolean,
): 'added' | 'skipped' | 'failed' {
  switch (coverResult) {
    case 'skipped':
      return existed ? 'skipped' : 'added'; // 无封面：新作品算成功，重新扫描的算跳过
    case 'added':
      return 'added';
    case 'failed':
    default:
      return 'failed';
  }
}

// ===== 自定义作品元数据 =====

/** 把文件夹名里的自定义番号（CC + 6 位以上数字）替换掉 */
function replaceCustomCode(name: string, replacement: string): string {
  return name.replace(/CC\d{6,}/g, replacement);
}

export interface CustomInitMetaInput {
  /** 作品在媒体库内的相对路径（文件夹名） */
  workRelPath: string;
  rootFolderName: string;
  hasLyric: boolean;
  /** 分配给该自定义作品的 id（由 code 换算） */
  id: number;
  /** 默认声优占位对象 */
  defaultVA: unknown;
}

/** 拼装新增自定义作品的初始元数据（title 取文件夹名去掉 CC 番号） */
export function buildCustomInitMeta(input: CustomInitMetaInput): Record<string, unknown> {
  const { workRelPath, rootFolderName, hasLyric, id, defaultVA } = input;
  return {
    "tags": [] as unknown[],
    "vas": [
      defaultVA,
    ] as unknown[],
    "title": replaceCustomCode(posix.basename(workRelPath), ''), // 用文件夹名作为初始名字
    "circle": {
      "id": 0,
      "name": "自定义社团",
    },
    rootFolderName,
    dir: workRelPath,
    lyric_status: hasLyric ? "local" : "",
    "nsfw": true,
    "release": "2025-01-01",
    "id": id,
    "dl_count": 0,
    "rate_average_2dp": 0,
    "rate_count": 0,
    "rate_count_detail": [] as unknown[],
    "review_count": 0,
    "price": 100,
    // 自定义作品没有「原始作品」，按 schema 约定 original_work_id 指向自身。
    // 写 0 会让所有 CC 作品落进同一个关联分组（多语言关联 + 聚合搜索会串味）。
    "original_work_id": id,
    "translation_lang": null,
    "rank": [] as unknown[],
    code: "",
  };
}

/**
 * 自定义作品入库前必须改名：把文件夹名里的 CC 番号替换成实际分配的番号。
 * 不改名的话所有 CC 作品都叫 CC000000 会互相冲突。
 */
export function computeRenamedCustomPath(
  workRelPath: string,
  rjcode: string,
): { basename: string; newBasename: string; newWorkRelPath: string } {
  const basename = posix.basename(workRelPath);
  const newBasename = replaceCustomCode(basename, rjcode);
  const newWorkRelPath = posix.join(posix.dirname(workRelPath), newBasename);
  return { basename, newBasename, newWorkRelPath };
}

// ===== 元数据更新 =====

export interface UpdateMetadataOption {
  includeVA?: boolean;
  includeTags?: boolean;
  includeNSFW?: boolean;
  refreshAll?: boolean;
}

/** 更新动态元数据时的抓取模式：默认只抓 dynamic；带任一扩展选项时抓 static + dynamic */
export function resolveUpdateScrapeMode(options: UpdateMetadataOption = {}): 'dynamic' | 'full' {
  return (options.includeVA || options.includeTags || options.includeNSFW || options.refreshAll)
    ? 'full'
    : 'dynamic';
}

// ===== 扫描范围提示 =====

/** 勾选范围内、但当前未就绪（初始化失败）的媒体库别名，按勾选顺序返回 */
export function findUnavailableSelectedProviders(
  selectedRootFolders: string[],
  readyProviders: Array<{ name: string }>,
): string[] {
  const ready = new Set(readyProviders.map((provider) => provider.name));
  return selectedRootFolders.filter((name) => !ready.has(name));
}

// ===== 封面扫描 =====

export type CoverScanDecision = 'skip-custom' | 'skip-complete' | 'process';

/** 封面扫描时单个作品的处置：自定义作品跳过、封面完整跳过，否则尝试补齐 */
export function resolveCoverScanDecision(
  isCustomMeta: boolean,
  lostCoverTypes: CoverType[],
): CoverScanDecision {
  if (isCustomMeta) return 'skip-custom';
  if (!lostCoverTypes.length) return 'skip-complete';
  return 'process';
}

// ===== 声优修复 =====

/** 是否需要在本次扫描里执行声优元数据修复 */
export function shouldRunFixVA(lockPresent: boolean, fixVA: boolean | undefined): boolean {
  return lockPresent && !!fixVA;
}

// ===== 汇总文案 =====

export interface ScanCounts {
  added: number;
  failed: number;
  skipped: number;
  updated: number;
}

/** 元数据更新统计 */
export interface UpdateCounts {
  updated: number;
  failed: number;
}

/** 封面扫描统计 */
export interface CoverScanCounts {
  added: number;
  skipped: number;
  failed: number;
}

/** 失效作品清理统计 */
export interface CleanupCounts {
  removed: number;
  kept: number;
  failed: number;
}

/** 扫描结束文案（有更新时多一段「更新 N 个」） */
export function formatScanSummary(counts: ScanCounts): string {
  return counts.updated
    ? `扫描完成: 更新 ${counts.updated} 个，新增 ${counts.added} 个，跳过 ${counts.skipped} 个，失败 ${counts.failed} 个.`
    : `扫描完成: 新增 ${counts.added} 个，跳过 ${counts.skipped} 个，失败 ${counts.failed} 个.`;
}

/** 元数据更新结束文案 */
export function formatUpdateSummary(counts: UpdateCounts): string {
  return `扫描完成: 更新 ${counts.updated} 个，失败 ${counts.failed} 个.`;
}

/** 封面扫描结束文案 */
export function formatCoverScanSummary(counts: CoverScanCounts): string {
  return `扫描完成: 补齐 ${counts.added} 个，跳过 ${counts.skipped} 个，失败 ${counts.failed} 个.`;
}

/** 清理结束文案 */
export function formatCleanupSummary(counts: CleanupCounts): string {
  return `清理完成: 移除 ${counts.removed} 个，保留 ${counts.kept} 个，失败 ${counts.failed} 个.`;
}
