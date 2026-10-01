/**
 * scannerModules 的注入式流程层。
 *
 * 与 scannerLogic 的区别：scannerLogic 只做无副作用的纯计算；这里承载「逐作品处理」
 * 这类带分支和少量副作用的编排，但 DB / provider / 网络 / 日志全部通过参数注入，
 * 从而能在主进程测试里替换成假实现、逐分支覆盖（原先只在 fork 子进程里跑，拿不到覆盖率）。
 */
import { idNumberToCode } from './idConverter';
import type { CoverType } from '../scraper/dlsite-new';
import type { WorkLocation } from './backend/types';
import {
  getLostCoverTypes,
  resolveCoverScanDecision,
  resolveUpdateScrapeMode,
  shouldRunFixVA,
  type CleanupCounts,
  type CoverScanCounts,
  type CleanupWorkRow,
  type UpdateMetadataOption,
} from './scannerLogic';

/**
 * 日志回调。全部可选，缺省即静默，方便单测。
 * 命名对应原实现里的具体输出通道（console.* 或 LOG.*），以保证生产行为不变。
 */
export interface ScannerHooks {
  /** 原实现里直接 console.log 的进度提示 */
  consoleLog?: (message: string) => void;
  /** 原实现里直接 console.error(err.stack) 的错误输出 */
  consoleError?: (message: string) => void;
  /** LOG.main.log */
  mainLog?: (message: string) => void;
  /** LOG.main.info */
  mainInfo?: (message: string) => void;
  /** LOG.main.warn */
  mainWarn?: (message: string) => void;
  /** LOG.main.error */
  mainError?: (message: string) => void;
  /** LOG.task.add */
  taskAdd?: (rjcode: string) => void;
  /** LOG.task.log */
  taskLog?: (rjcode: string, message: string) => void;
  /** LOG.task.info */
  taskInfo?: (rjcode: string, message: string) => void;
  /** LOG.task.warn */
  taskWarn?: (rjcode: string, message: string) => void;
  /** LOG.task.error */
  taskError?: (rjcode: string, message: string) => void;
  /** LOG.task.remove */
  taskRemove?: (rjcode: string, result: string) => void;
  /** LOG.result.add */
  resultAdd?: (rjcode: string, result: string, count: number) => void;
}

// ===== 抓取元数据（DLsite → ASMR ONE 回退） =====

export interface ScrapeMetadataDeps {
  scrapeDlsite: (id: number) => Promise<Record<string, unknown>>;
  scrapeAsmr: (id: number) => Promise<Record<string, unknown>>;
  hooks?: ScannerHooks;
}

/** 依次尝试 DLsite / ASMR ONE，全部失败返回 null（不抛异常） */
export async function scrapeMetadataWithFallback(
  id: number,
  deps: ScrapeMetadataDeps,
): Promise<Record<string, unknown> | null> {
  const rjcode = idNumberToCode(id);

  try {
    deps.hooks?.consoleLog?.(`[${rjcode}] 从 DLsite 数据源抓取元数据...`);
    const data = await deps.scrapeDlsite(id);
    deps.hooks?.consoleLog?.(`[${rjcode}] 从 DLsite 数据源抓取元数据成功`);
    return data;
  } catch (error) {
    deps.hooks?.taskWarn?.(rjcode, `DLSite 获取元数据失败: ${error.message}`);
  }

  try {
    deps.hooks?.consoleLog?.(`[${rjcode}] 从 ASMR ONE 数据源抓取元数据...`);
    const data = await deps.scrapeAsmr(id);
    deps.hooks?.consoleLog?.(`[${rjcode}] 从 ASMR ONE 数据源抓取元数据成功`);
    return data;
  } catch (error) {
    deps.hooks?.taskWarn?.(rjcode, `ASMR ONE获取元数据失败: ${error.message}`);
  }

  deps.hooks?.taskWarn?.(rjcode, `所有尝试获取元数据的方法均失败，无法添加该作品`);
  return null;
}

// ===== 元数据入库 =====

export interface PersistMetadataDeps {
  insertWorkMetadata: (metadata: Record<string, unknown>) => Promise<void>;
  hooks?: ScannerHooks;
}

/** 把抓取到的元数据补上根目录/相对路径/字幕状态后入库 */
export async function persistScrapedMetadata(
  metadata: Record<string, unknown> | null,
  id: number,
  rootFolderName: string,
  dir: string,
  hasLyric: boolean,
  deps: PersistMetadataDeps,
): Promise<'added' | 'failed'> {
  const rjcode = idNumberToCode(id);

  if (metadata === null) {
    deps.hooks?.taskError?.(rjcode, `元数据获取失败`);
    return 'failed';
  }

  deps.hooks?.taskInfo?.(rjcode, '元数据抓取成功，准备添加到数据库...');
  metadata.rootFolderName = rootFolderName;
  metadata.dir = dir;
  metadata.lyric_status = hasLyric ? 'local' : '';

  try {
    await deps.insertWorkMetadata(metadata);
  } catch (error) {
    deps.hooks?.taskError?.(rjcode, `元数据添加失败: ${error.message}`);
    return 'failed';
  }

  deps.hooks?.taskInfo?.(rjcode, '元数据成功添加到数据库.');
  return 'added';
}

// ===== 失效作品清理：单个作品 =====

export interface CleanupOneWorkDeps {
  /** 解析作品位置；配置里找不到媒体库时抛异常（本函数视为「不存在」继续清理） */
  resolveWork: (work: CleanupWorkRow) => WorkLocation;
  /** 查询作品文件夹是否仍存在 */
  providerExists: (loc: WorkLocation) => Promise<boolean>;
  removeWork: (id: number) => Promise<void>;
  deleteCover: (rjcode: string) => void;
  hooks?: ScannerHooks;
}

/**
 * 清理单个失效作品。
 * 严格区分「明确不存在」与「查询失败」：后者计入 failed 且不删除数据，避免批量误删。
 */
export async function cleanupOneWork(
  work: CleanupWorkRow,
  counts: CleanupCounts,
  deps: CleanupOneWorkDeps,
): Promise<void> {
  const rjcode = idNumberToCode(work.id);

  let loc: WorkLocation | null;
  try {
    loc = deps.resolveWork(work);
  } catch {
    // 配置里已找不到该媒体库：与改造前一致，视为不存在，继续走清理
    loc = null;
  }

  if (loc) {
    let exists: boolean;
    try {
      exists = await deps.providerExists(loc);
    } catch (err) {
      counts.failed++;
      deps.hooks?.mainError?.(`[${rjcode}] 检查作品文件夹时出错，已跳过（不视为已删除）：${err.message}`);
      return;
    }
    if (exists) {
      // 仍然存在，则不做清理
      counts.kept++;
      return;
    }
  }

  try {
    await deps.removeWork(work.id); // 将其数据项从数据库中移除
    counts.removed++;
    deps.hooks?.mainLog?.(`[${rjcode}] 作品文件夹已不存在，已移除其数据`);
  } catch (err) {
    counts.failed++;
    deps.hooks?.mainError?.(`[${rjcode}] 在清理数据过程中出错: ${err.message}`);
    return;
  }

  try {
    // 然后删除其封面图片
    deps.deleteCover(rjcode);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      deps.hooks?.mainError?.(`[${rjcode}] 在删除封面过程中出错: ${err.message}`);
    }
  }
}

// ===== 缺失封面扫描：单个作品 =====

export interface CoverScanWork {
  id: number;
  is_custom_meta?: number;
}

export interface CoverScanOneWorkDeps {
  coverFolderDir: string;
  /** 判断封面文件是否存在，默认 fs.existsSync */
  exists?: (filePath: string) => boolean;
  downloadCover: (rjcode: string, types: CoverType[]) => Promise<'added' | 'failed'>;
  hooks?: ScannerHooks;
}

/** 扫描单个作品的缺失封面并尝试补齐 */
export async function coverScanOneWork(
  work: CoverScanWork,
  counts: CoverScanCounts,
  deps: CoverScanOneWorkDeps,
): Promise<void> {
  const rjcode = idNumberToCode(work.id);
  const lostCoverTypes = getLostCoverTypes(rjcode, deps.coverFolderDir, deps.exists);
  const decision = resolveCoverScanDecision(Number(work.is_custom_meta) >= 1, lostCoverTypes);

  if (decision === 'skip-custom') {
    deps.hooks?.mainLog?.(`[${rjcode}] 自定义作品，跳过封面扫描`);
    counts.skipped++;
    return;
  }
  if (decision === 'skip-complete') {
    counts.skipped++;
    return;
  }

  deps.hooks?.taskAdd?.(rjcode);
  deps.hooks?.taskInfo?.(rjcode, `封面图片缺失 [${lostCoverTypes.join(', ')}]，尝试下载补齐...`);
  const result = await deps.downloadCover(rjcode, lostCoverTypes); // 'added' | 'failed'
  counts[result] += 1;
  deps.hooks?.taskRemove?.(rjcode, result);
  deps.hooks?.resultAdd?.(rjcode, result, counts[result]);
}

// ===== 动态元数据更新：单个作品 =====

export interface UpdateMetadataDeps {
  getWork: (id: number) => Promise<{ is_custom_meta?: number } | undefined>;
  /**
   * 抓取元数据。dynamic/full 由调用方选择数据源，并按旧行为自行吞掉同步异常；
   * 返回 null/undefined 表示抓取失败。
   */
  scrape: (id: number, mode: 'dynamic' | 'full') => Promise<Record<string, unknown> | null | undefined>;
  updateWorkMetadata: (metadata: Record<string, unknown>, options: UpdateMetadataOption) => Promise<void>;
  hooks?: ScannerHooks;
}

/** 更新单个作品的元数据；自定义元数据作品跳过，抓取/写入失败返回 failed */
export async function runUpdateMetadata(
  id: number,
  options: UpdateMetadataOption,
  deps: UpdateMetadataDeps,
): Promise<'failed' | 'updated'> {
  const mode = resolveUpdateScrapeMode(options);
  const rjcode = idNumberToCode(id);
  deps.hooks?.taskAdd?.(rjcode);

  try {
    const work = await deps.getWork(id);
    if (work && Number(work.is_custom_meta) >= 1) {
      deps.hooks?.taskLog?.(rjcode, `存在自定义元数据，为避免覆盖掉自定义内容，跳过当前作品的更新流程`);
      return 'failed';
    }

    const metadata = await deps.scrape(id, mode) as Record<string, unknown> | null | undefined;
    if (!metadata) {
      deps.hooks?.taskWarn?.(rjcode, `获取元数据失败，跳过更新`);
      return 'failed';
    }

    deps.hooks?.taskLog?.(rjcode, `元数据抓取成功，准备更新元数据...`);
    metadata.id = id;
    await deps.updateWorkMetadata(metadata, options);
    deps.hooks?.taskLog?.(rjcode, `元数据更新成功`);
    return 'updated';
  } catch (err) {
    deps.hooks?.taskError?.(rjcode, `在抓取元数据过程中出错: ${err}`);
    deps.hooks?.consoleError?.(String(err && err.stack ? err.stack : err));
    return 'failed';
  }
}

// ===== 声优元数据修复 =====

export interface FixVADatabaseDeps {
  lockPresent: boolean;
  fixVA: boolean | undefined;
  fixVoiceActorBug: () => Promise<{ updated: number }>;
  removeLockFile: () => void;
  hooks?: ScannerHooks;
}

/** 根据升级锁与开关决定是否执行声优修复；修复失败返回 false */
export async function runFixVADatabase(deps: FixVADatabaseDeps): Promise<boolean> {
  if (!shouldRunFixVA(deps.lockPresent, deps.fixVA)) return true;

  deps.hooks?.mainLog?.('开始进行声优元数据修复，需要联网');
  try {
    await deps.fixVoiceActorBug();
    deps.removeLockFile();
    deps.hooks?.mainLog?.('完成元数据修复');
    return true;
  } catch (err) {
    deps.hooks?.mainError?.(String(err));
    return false;
  }
}
