/**
 * scannerModules 的注入式流程层。
 *
 * 与 scannerLogic 的区别：scannerLogic 只做无副作用的纯计算；这里承载「逐作品处理」
 * 这类带分支和少量副作用的编排，但 DB / provider / 网络 / 日志全部通过参数注入，
 * 从而能在主进程测试里替换成假实现、逐分支覆盖（原先只在 fork 子进程里跑，拿不到覆盖率）。
 */
import { codeToIdNumber, idNumberToCode } from './idConverter';
import type { CoverType } from '../scraper/dlsite-new';
import type { WorkLocation } from './backend/types';
import type { ScanFolder } from './utils';
import {
  COVER_TYPES,
  buildCustomInitMeta,
  computeRenamedCustomPath,
  formatScanSummary,
  getLostCoverTypes,
  resolveCoverResult,
  resolveCoverScanDecision,
  resolveProcessFolderResult,
  resolveUpdateScrapeMode,
  shouldRunFixVA,
  type CleanupCounts,
  type CoverScanCounts,
  type CleanupWorkRow,
  type ScanCounts,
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

// ===== 扫描单个作品 =====

export interface ProcessFolderDeps {
  /** 查询 t_work 是否已存在该作品（返回 count 原始值，沿用旧的真值判断） */
  countWork: (id: number) => Promise<unknown>;
  isCustomCode: (code: string) => boolean;
  hasLyric: (loc: WorkLocation) => Promise<boolean>;
  insertCustomMetadata: (code: string, loc: WorkLocation, hasLyric: boolean) => Promise<{ id: number; code: string } | null>;
  getMetadata: (id: number, rootFolderName: string, dir: string, hasLyric: boolean) => Promise<'added' | 'failed'>;
  requestWorkScan: (id: number, mode: 'import') => void;
  getCoverImageForTranslated: (code: string, types: CoverType[], skipFailed: boolean) => Promise<'added' | 'skipped' | 'failed'>;
  hooks?: ScannerHooks;
}

/**
 * 处理单个扫描到的文件夹：自定义作品走 insertCustomMetadata，新作品抓元数据再抓封面。
 * 返回 'added' | 'skipped' | 'failed'（新自定义作品的 folder.code 会被原地改成实际分配的番号）。
 */
export async function processFolderCore(
  folder: ScanFolder,
  loc: WorkLocation,
  deps: ProcessFolderDeps,
): Promise<'added' | 'skipped' | 'failed'> {
  const count = await deps.countWork(codeToIdNumber(folder.code));
  const rjcode = folder.code; // zero-pad to 6 digits
  const coverTypes = COVER_TYPES;

  let coverResult: string;

  if (deps.isCustomCode(rjcode)) {
    if (count) {
      // 已有的自定义作品，跳过处理
      coverResult = 'skipped';
    } else {
      // 新增的自定义编码作品
      const hasLyric = await deps.hasLyric(loc);
      deps.hooks?.taskInfo?.(rjcode, `作品中是否有字幕：${hasLyric}`);

      const insertedMetaOrNull = await deps.insertCustomMetadata(folder.code, loc, hasLyric);
      if (!insertedMetaOrNull) {
        return 'failed';
      }
      folder.code = insertedMetaOrNull.code;
      // 文件清单/mtime/字幕状态/音频时长都由后台扫描队列一次性处理，不阻塞入库（见 workScanQueue）
      deps.requestWorkScan(insertedMetaOrNull.id, 'import');

      coverResult = 'skipped'; // 自定义作品的封面需要用户手动设置，这里跳过封面设置
    }
  } else if (count) { // 查询数据库，检查是否已经写入该音声的元数据
    // 已经成功写入元数据，跳过处理（封面补齐由「扫描缺失封面」或详情页「抓取封面」完成）
    coverResult = 'skipped';
  } else {
    deps.hooks?.taskAdd?.(rjcode);
    deps.hooks?.taskInfo?.(rjcode, `发现新文件夹: [${loc.rootFolderName}] ${loc.workRelPath}`);

    // 检查本地字幕
    const hasLyric = await deps.hasLyric(loc);
    deps.hooks?.taskInfo?.(rjcode, `作品中是否有字幕：${hasLyric}`);

    const work_id = codeToIdNumber(folder.code);
    const result = await deps.getMetadata(work_id, folder.rootFolderName, folder.relativePath, hasLyric); // 获取元数据

    // 如果获取元数据失败，跳过封面图片下载
    if (result === 'failed') {
      return 'failed';
    }

    // 文件清单/mtime/字幕状态/音频时长都由后台扫描队列一次性处理，不阻塞入库（见 workScanQueue）
    deps.requestWorkScan(work_id, 'import');

    // 不要在乎图片是否下载成功，dlsite上一些老作品已经没有图片了，会下载失败
    // 只要元数据插入成功就行
    coverResult = await deps.getCoverImageForTranslated(folder.code, coverTypes, true /*skip failed*/);
  }

  // 到这一步其实都已经插入了元数据，最后根据 coverResult 判断任务结果
  return resolveProcessFolderResult(coverResult, !!count);
}

// ===== 自定义作品入库 =====

export interface InsertCustomMetadataDeps {
  fillNewCustomMetaInfo: (meta: Record<string, unknown>) => Promise<void>;
  insertWorkMetadata: (meta: Record<string, unknown>) => Promise<void>;
  /** 默认声优占位对象（来自 dlsite-new） */
  defaultVA: unknown;
  hooks?: ScannerHooks;
}

/**
 * 新增自定义作品：分配自定义 id、强制改名、写 t_work。
 * 改名失败必须放弃入库（返回 null），此时尚未写 t_work，不做回滚。
 */
export async function insertCustomMetadataCore(
  code: string,
  loc: WorkLocation,
  hasLyric: boolean,
  deps: InsertCustomMetadataDeps,
): Promise<Record<string, unknown> | null> {
  const initMeta: Record<string, unknown> = buildCustomInitMeta({
    workRelPath: loc.workRelPath,
    rootFolderName: loc.rootFolderName,
    hasLyric,
    id: codeToIdNumber(code),
    defaultVA: deps.defaultVA,
  });
  await deps.fillNewCustomMetaInfo(initMeta);
  // fillNewCustomMetaInfo 可能重新分配 id，必须在这之后把「原始作品」指向自身。
  // 省略这一步（或沿用旧值 0）会让所有 CC 作品共享 original_work_id = 0：
  // staticMetadata 的多语言关联会把它们互相列出，advanceSearch 也会把它们一起返回。
  initMeta.original_work_id = initMeta.id;
  deps.hooks?.consoleLog?.(`insert custom metadata: ${JSON.stringify(initMeta)}`);

  const rjcode = idNumberToCode(initMeta.id as number);
  initMeta.code = rjcode;
  deps.hooks?.taskAdd?.(rjcode);
  deps.hooks?.taskInfo?.(rjcode, `新增自定义作品，配置code为：${rjcode}`);

  const { basename, newBasename, newWorkRelPath } = computeRenamedCustomPath(loc.workRelPath, rjcode);

  // 改名是 CC 作品的**强制前置步骤**：不改名的话所有 CC 作品都叫 CC000000 会互相冲突。
  // 但文件夹名已经等于分配到的番号时（用户直接按番号建好了目录）没有可改的东西：跳过调用，
  // 否则 Windows 上 rename(a, a) 在目录被占用时会报 EPERM，把一个本来能入库的作品判成失败。
  if (newWorkRelPath !== loc.workRelPath) {
    try {
      await loc.provider.rename(loc.workRelPath, newWorkRelPath);
    } catch (err) {
      deps.hooks?.taskError?.(rjcode, `重命名作品文件夹失败，放弃该作品入库：${err.message}`);
      return null;
    }
    deps.hooks?.taskInfo?.(rjcode, `修改原文件夹名称，从'${basename}'变成'${newBasename}'`);
  } else {
    deps.hooks?.taskInfo?.(rjcode, `文件夹名已是 ${newBasename}，无需修改`);
  }

  initMeta.dir = newWorkRelPath;

  try {
    await deps.insertWorkMetadata(initMeta);
  } catch (error) {
    deps.hooks?.taskError?.(rjcode, `元数据添加失败: ${error.message}`);
    return null;
  }

  return initMeta;
}

// ===== 封面抓取 =====

export interface CoverImageDeps {
  getDlsiteCoverUrls: (id: number) => Promise<Partial<Record<CoverType, string>> | null | undefined>;
  getAsmrCoverUrls: (id: number) => Promise<Partial<Record<CoverType, string>> | null | undefined>;
  /** 拉取图片内容（生产为 retryGet responseType=arraybuffer） */
  fetchImage: (url: string) => Promise<{ data: Buffer }>;
  /** 保存到封面目录 */
  saveImage: (data: Buffer, code: string, type: CoverType) => Promise<void>;
  hooks?: ScannerHooks;
}

/**
 * 从 DLsite 下载封面，类型缺失时回退 ASMR ONE 补 URL 再试。
 * 主图(main/240x240)决定新增作品是否成功；只补非主图时任一成功即可。
 */
export async function getCoverImageCore(
  coverForCode: string,
  types: CoverType[],
  deps: CoverImageDeps,
  skipFailed = false,
): Promise<'added' | 'skipped' | 'failed'> {
  deps.hooks?.taskInfo?.(coverForCode, '从 DLsite 下载封面...');

  const id = codeToIdNumber(coverForCode);
  const coverUrls = await deps.getDlsiteCoverUrls(id);

  // 从给定 URL 下载某类型封面，成功返回 true（实际网络结果才是判断封面是否缺失的依据）
  const download = async (type: CoverType, url: string): Promise<boolean> => {
    try {
      const imageRes = await deps.fetchImage(url);
      deps.hooks?.taskInfo?.(coverForCode, `封面 ${coverForCode}_img_${type}.jpg network response got`);
      await deps.saveImage(imageRes.data, coverForCode, type);
      deps.hooks?.taskInfo?.(coverForCode, `封面 ${coverForCode}_img_${type}.jpg 下载成功.`);
      return true;
    } catch (err) {
      const msg = type === 'main' ? '主图失败' : '非主图或缩略图下载失败请忽略';
      deps.hooks?.taskWarn?.(coverForCode, `在下载封面 ${coverForCode}_img_${type}.jpg 过程中出错: ${err.message}, url = ${url}, msg = ${msg}`);
      deps.hooks?.mainWarn?.(`[${coverForCode}] 在下载封面 ${coverForCode}_img_${type}.jpg 过程中出错: ${err.message}, url = ${url}, msg = ${msg}`);
      return false;
    }
  };

  // 先请求 DLsite 网络数据下载封面，无 URL 或下载失败的类型才是真正缺失的
  const failedTypes: CoverType[] = [];
  const results: (CoverType | null)[] = await Promise.all(types.map(async (type): Promise<CoverType | null> => {
    const url = coverUrls?.[type];
    if (!url) {
      deps.hooks?.taskWarn?.(coverForCode, `封面 ${type} 无 URL，跳过`);
      failedTypes.push(type);
      return null;
    }

    deps.hooks?.taskInfo?.(coverForCode, `从 DLsite 下载封面 ${type}, url: ${url}`);
    const ok = await download(type, url);
    if (!ok) failedTypes.push(type);
    return ok ? type : null;
  }));

  // 缺失的封面类型，再请求 ASMR ONE 网络数据补充 URL，继续尝试下载
  if (failedTypes.length) {
    deps.hooks?.taskInfo?.(coverForCode, `封面类型 [${failedTypes.join(', ')}] 缺失，尝试从 ASMR ONE 获取...`);
    const asmrOneCoverUrls = await deps.getAsmrCoverUrls(id);
    if (asmrOneCoverUrls) {
      const retried: (CoverType | null)[] = await Promise.all(failedTypes.map(async (type): Promise<CoverType | null> => {
        const url = asmrOneCoverUrls[type];
        if (!url) {
          deps.hooks?.taskWarn?.(coverForCode, `ASMR ONE 没有封面 ${type} 的 URL，跳过`);
          return null;
        }

        deps.hooks?.taskInfo?.(coverForCode, `从 ASMR ONE 下载封面 ${type}, url: ${url}`);
        return (await download(type, url)) ? type : null;
      }));
      results.push(...retried);
    } else {
      // getCoverUrlsFromAsmrOne 返回 null：workInfo 请求失败（404/429/超时）或该作品无封面 URL 字段
      deps.hooks?.taskWarn?.(coverForCode, 'ASMR ONE 获取封面 URL 失败（作品未收录、请求出错或无封面数据），无法补齐');
      deps.hooks?.mainWarn?.(`[${coverForCode}] ASMR ONE 获取封面 URL 失败，详见服务器 main log`);
    }
  }

  const success = results.filter(Boolean) as CoverType[];
  // 请求类型中包含主图(main/240x240)时，按主图是否成功判定（新增作品必须有大图）；
  // 只请求非主图类型（如仅缺 sam）时，任一类型下载成功即视为补齐成功
  const result = resolveCoverResult(types, success);
  // 翻译/新增作品允许缺图：失败时按 skipped 处理（与旧行为一致）
  if (result === 'failed' && skipFailed) {
    deps.hooks?.mainWarn?.(`${coverForCode} 作品本身在DlSite上缺失部分图片，忽略这些问题`);
    return 'skipped';
  }
  return result;
}

// ===== 详情页「抓取封面」 =====

export interface FetchCoverForWorkDeps {
  getWork: (id: number) => Promise<{ is_custom_meta?: number } | undefined>;
  coverFolderDir: string;
  exists?: (filePath: string) => boolean;
  getCoverImage: (rjcode: string, types: CoverType[]) => Promise<'added' | 'failed'>;
  hooks?: ScannerHooks;
}

/** 抓取单个作品的缺失封面（作品详情页「抓取封面」按钮，主进程调用） */
export async function fetchCoverForWorkCore(
  id: number,
  deps: FetchCoverForWorkDeps,
): Promise<'added' | 'skipped' | 'failed'> {
  const rjcode = idNumberToCode(id);

  const work = await deps.getWork(id);
  if (!work) return 'failed';

  const lostCoverTypes = getLostCoverTypes(rjcode, deps.coverFolderDir, deps.exists);
  const decision = resolveCoverScanDecision(Number(work.is_custom_meta) >= 1, lostCoverTypes);
  if (decision === 'skip-custom') {
    deps.hooks?.taskWarn?.(rjcode, '自定义作品没有 DLsite/ASMR ONE 封面，跳过');
    return 'skipped';
  }
  if (decision === 'skip-complete') {
    deps.hooks?.taskInfo?.(rjcode, '封面图片完整，无需下载');
    return 'skipped';
  }

  deps.hooks?.taskAdd?.(rjcode);
  deps.hooks?.taskInfo?.(rjcode, `封面图片缺失 [${lostCoverTypes.join(', ')}]，尝试下载补齐...`);
  const result = await deps.getCoverImage(rjcode, lostCoverTypes);
  deps.hooks?.taskRemove?.(rjcode, result);
  return result;
}

// ===== 封面目录 / 全量扫描流程 / IPC =====

export interface EnsureCoverFolderDeps {
  coverFolderDir: string;
  exists: (filePath: string) => boolean;
  mkdir: (dirPath: string) => void;
  hooks?: ScannerHooks;
}

/** 确保封面存放目录存在；创建失败返回 false（调用方据此退出） */
export function ensureCoverFolder(deps: EnsureCoverFolderDeps): boolean {
  if (deps.exists(deps.coverFolderDir)) return true;
  try {
    deps.mkdir(deps.coverFolderDir);
    return true;
  } catch (err) {
    deps.hooks?.mainError?.(`在创建存放音声封面图片的文件夹时出错: ${err.message}`);
    return false;
  }
}

export interface ScanPhasesDeps {
  ensureCoverFolder: () => boolean;
  fixVADatabase: () => Promise<boolean>;
  describeScope: () => string;
  listFolders: () => Promise<ScanFolder[]>;
  processFolders: (folders: ScanFolder[]) => Promise<ScanCounts>;
  onInfo: (message: string) => void;
  finish: (message: string) => void;
  waitIpcFlush: () => Promise<void>;
  waitQueueIdle: () => Promise<void>;
  destroyDb: () => void;
  exit: (code: number) => void;
}

/**
 * 全量扫描流程：建封面目录 → 修声优（可选）→ 列文件夹 → 逐作品处理 → 汇总。
 * 退出码：封面目录创建失败或声优修复失败 → 1；否则 → 0。
 */
export async function runScanPhases(deps: ScanPhasesDeps): Promise<void> {
  if (!deps.ensureCoverFolder()) {
    deps.exit(1);
    return;
  }

  const fixVADatabaseSuccess = await deps.fixVADatabase();
  deps.onInfo(`本次扫描范围：${deps.describeScope()}`);
  const folderList = await deps.listFolders();
  const folderResult = await deps.processFolders(folderList);

  const message = formatScanSummary(folderResult);
  deps.onInfo('作品文件信息（含音频时长）由后台扫描队列继续处理，不影响本次扫描结果');
  deps.finish(message);
  await deps.waitIpcFlush();
  await deps.waitQueueIdle();

  deps.destroyDb();
  if (!fixVADatabaseSuccess) {
    deps.exit(1);
    return;
  }
  deps.exit(0);
}

export interface ScanMessageDeps {
  send: ((message: unknown) => void) | undefined;
  exit: (code: number) => void;
  getState: () => unknown;
  hooks?: ScannerHooks;
}

/** 处理 fork 子进程收到的 IPC 消息：请求初始状态 / 终止扫描 */
export function handleScanMessage(m: { emit: string; exit?: boolean }, deps: ScanMessageDeps): void {
  if (m.emit === 'SCAN_INIT_STATE') {
    deps.send?.({ event: 'SCAN_INIT_STATE', payload: deps.getState() });
  } else if (m.exit) {
    deps.hooks?.mainError?.(' ! 终止扫描进程.');
    deps.exit(1);
  }
}

// ===== 更新元数据的抓取函数 =====

export interface UpdateScrapeFnDeps {
  scrapeDynamic: (id: number) => Promise<Record<string, unknown> | undefined>;
  scrapeFull: (id: number) => Promise<Record<string, unknown> | null>;
  hooks?: ScannerHooks;
}

/**
 * 构造 updateMetadata 用的抓取函数：
 * - mode='full' 走 static + dynamic（scrapeFull）；
 * - 否则走 dynamic（scrapeDynamic），其**同步异常**按旧行为吞掉并记日志（异步 rejection 交由外层 catch）。
 */
export function makeUpdateScrapeFn(
  deps: UpdateScrapeFnDeps,
): (id: number, mode: 'dynamic' | 'full') => Promise<Record<string, unknown> | null | undefined> {
  return (workId, mode) => {
    if (mode === 'full') return deps.scrapeFull(workId);
    try {
      return deps.scrapeDynamic(workId);
    } catch (error) {
      deps.hooks?.taskWarn?.(idNumberToCode(workId), `获取动态元数据失败: ${error.message}`);
      return Promise.resolve(undefined);
    }
  };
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
