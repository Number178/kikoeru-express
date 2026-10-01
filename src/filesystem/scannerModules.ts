import fs from 'fs';
import LimitPromise from 'limit-promise';
import { retryGet } from '../scraper/axios';
import { newScrapeWorkMetadataFromDLsite, getCoverUrlsFromDLsite, newDLSiteDynamicExtended, defaultNVA } from '../scraper/dlsite-new';
import type { CoverType } from '../scraper/dlsite-new';
import { scrapeWorkMetadataFromAsmrOne, getCoverUrlsFromAsmrOne } from '../scraper/asmrOne';
import * as db from '../database/db';
import { isContainLyric, getFolderList, deleteCoverImageFromDisk, saveCoverImageToDisk, scanFolderToLocation, ScanFolder } from './utils';
import { requestWorkScan, waitForWorkScanQueueIdle } from './workScanQueue';
import { allRootFoldersFromEnv, applyRootFolderFilter, describeScanScope, filterByScanScope, includeOrphanWorksFromEnv, scanRootFoldersFromEnv } from './scanScope';
import { initProviders, listProviders, resolveWork } from './backend/registry';
import type { FileSystemProvider, WorkLocation } from './backend/types';
import { nameToUUID } from '../scraper/utils';
import { config } from '../config';
import { updateLock } from '../upgrade';
import * as idConverter from './idConverter';
import { Knex } from 'knex';
import {
  uniqueFolderListSeparate,
  partitionScanFolders,
  resolveCleanupScope,
  buildCleanupQuery,
  findUnavailableSelectedProviders,
  UpdateMetadataOption,
  formatUpdateSummary,
  formatCoverScanSummary,
  formatCleanupSummary,
} from './scannerLogic';
import {
  scrapeMetadataWithFallback,
  persistScrapedMetadata,
  processFolderCore,
  cleanupOneWork,
  coverScanOneWork,
  runUpdateMetadata,
  runFixVADatabase,
  ensureCoverFolder,
  runScanPhases,
  handleScanMessage,
  insertCustomMetadataCore,
  getCoverImageCore,
  fetchCoverForWorkCore,
} from './scannerWorkflow';
import type { CoverScanWork, ScannerHooks } from './scannerWorkflow';
import { createScannerLogger } from './scannerLogger';
const isCustomCode = idConverter.isCustomCode;

// ===== 类型定义 =====

/** 抓取完成后的作品元数据（static + dynamic 合并） */
type WorkMetadata = Record<string, unknown>;

/** 封面下载结果 */
type CoverResult = 'added' | 'skipped' | 'failed';

// ====================

// 日志/IPC 状态容器；send 注入后主进程测试可用假 send 断言（见 scannerLogger）
const { LOG, state: scanState } = createScannerLogger(
  process.send ? (message) => { process.send?.(message as never); } : undefined,
);
/** 把模块内的 LOG / console 适配成注入式流程用的 hooks（生产路径；测试传入自己的 hooks） */
function scannerHooks(): ScannerHooks {
  return {
    consoleLog: (message) => console.log(message),
    consoleError: (message) => console.error(message),
    mainLog: (message) => LOG.main.log(message),
    mainInfo: (message) => LOG.main.info(message),
    mainWarn: (message) => LOG.main.warn(message),
    mainError: (message) => LOG.main.error(message),
    taskAdd: (rjcode) => LOG.task.add(rjcode),
    taskLog: (rjcode, message) => LOG.task.log(rjcode, message),
    taskInfo: (rjcode, message) => LOG.task.info(rjcode, message),
    taskWarn: (rjcode, message) => LOG.task.warn(rjcode, message),
    taskError: (rjcode, message) => LOG.task.error(rjcode, message),
    taskRemove: (rjcode, result) => LOG.task.remove(rjcode, result),
    resultAdd: (rjcode, result, count) => LOG.result.add(rjcode, result, count),
  };
}

process.on('message', (m: { emit: string, exit?: boolean }) => {
  handleScanMessage(m, {
    send: process.send ? (message) => { process.send?.(message as never); } : undefined,
    exit: (code) => process.exit(code),
    getState: () => scanState,
    hooks: scannerHooks(),
  });
});

/**
 * 等待 IPC 消息 flush 后再退出进程。
 * process.send 是异步的，海量 SCAN_TASKS/SCAN_MAIN_LOGS 消息积压时，
 * SCAN_FINISHED 可能排在 IPC 队列尾部未写入管道就被 process.exit 截断，
 * 导致前端永远停留在"扫描中"。这里发送一条哨兵消息，等其 send 回调
 * （回调触发即已写入管道，FIFO 保证 SCAN_FINISHED 在其之前）后再退出。
 */
async function waitIpcFlush(): Promise<void> {
  if (!process.send) return;
  await new Promise<void>((resolve) => {
    // 第 4 参为 send 回调：触发即消息已写入 IPC 管道（FIFO 保证 SCAN_FINISHED 已在其前）
    process.send({ event: 'SCAN_FLUSH_ACK' }, undefined, undefined, (_err: Error | null) => resolve());
  });
}


// 一次调用 newScrapeWorkMetadataFromDLsite（内部自带 DLsite + KikoeruMeta 多 URL 重试），失败回退 ASMR ONE
async function retryScrapeWorkMetadata(id: number): Promise<WorkMetadata | null> {
  return scrapeMetadataWithFallback(id, {
    scrapeDlsite: (workId) => newScrapeWorkMetadataFromDLsite(workId) as unknown as Promise<WorkMetadata>,
    scrapeAsmr: (workId) => scrapeWorkMetadataFromAsmrOne(workId),
    hooks: scannerHooks(),
  });
}

/**
 * 从 DLsite 抓取该音声的元数据，并保存到数据库，
 * 返回一个 Promise 对象，处理结果: 'added' or 'failed'
 * @param {number} id work id
 * @param {string} rootFolderName 根文件夹别名
 * @param {string} dir 音声文件夹相对路径
 * @param {string} tagLanguage 标签语言，'ja-jp', 'zh-tw' or 'zh-cn'，默认'zh-cn'
 * @param {boolean} hasLyric 当前作品是否拥有本地字幕
 */
async function getMetadata(id: number, rootFolderName: string, dir: string, hasLyric: boolean): Promise<'added' | 'failed'> {
  const rjcode = idConverter.idNumberToCode(id);

  LOG.task.info(rjcode, '从 DLSite 抓取元数据...');

  const metadata = await retryScrapeWorkMetadata(id);

  return persistScrapedMetadata(metadata, id, rootFolderName, dir, hasLyric, {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    insertWorkMetadata: async (m) => { await db.insertWorkMetadata(m as any); },
    hooks: scannerHooks(),
  });
};

// 插入一个自定义作品
// 如果插入成功，返回插入的meta信息，并且会自动分配一个自定义作品id，在meta.id中存储
// 如果插入失败，返回null
async function insertCustomMetadata(code: string, loc: WorkLocation, hasLyric: boolean): Promise<WorkMetadata | null> {
  return insertCustomMetadataCore(code, loc, hasLyric, {
    fillNewCustomMetaInfo: async (meta) => { await db.fillNewCustomMetaInfo(meta); },
    insertWorkMetadata: async (meta) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await db.insertWorkMetadata(meta as any);
    },
    defaultVA: defaultNVA,
    hooks: scannerHooks(),
  });
}


/**
 * 从 DLsite 下载封面图片，处理翻译作品本身没有封面的情况，并保存到 Images 文件夹，
 * 返回一个 Promise 对象，处理结果: 'added' 'failed' 'skipped' return skipped means work do not have cover in dlsite by default
 * @param {number} id work id
 * @param {Array} types img types: ['main', 'sam', 'sam@2x', 'sam@3x', '240x240', '360x360']
 */
async function getCoverImageForTranslated(code: string, types: CoverType[], skipFailed = false): Promise<CoverResult> {
  const rjcode = code;

  const result = await getCoverImage(rjcode, types);

  if (result === 'failed' && skipFailed) {
    LOG.main.warn(`${rjcode} 作品本身在DlSite上缺失部分图片，忽略这些问题`);
    return 'skipped';
  }

  return result;
}

async function getCoverImage(coverForCode: string, types: CoverType[]): Promise<'added' | 'failed'> {
  return getCoverImageCore(coverForCode, types, {
    getDlsiteCoverUrls: getCoverUrlsFromDLsite,
    getAsmrCoverUrls: getCoverUrlsFromAsmrOne,
    fetchImage: (url) => retryGet(url, { retry: {}, responseType: 'arraybuffer' }),
    saveImage: saveCoverImageToDisk,
    hooks: scannerHooks(),
  });
}

/**
 * 获取音声元数据，获取音声封面图片，
 * 返回一个 Promise 对象，处理结果: 'added', 'skipped' or 'failed'
 * @param {string} folder 音声文件夹对象 { relativePath: '相对路径', rootFolderName: '根文件夹别名', id: '音声ID' }
 */
async function processFolder(folder: ScanFolder): Promise<'added' | 'skipped' | 'failed'> {
  const loc = scanFolderToLocation(folder);
  return processFolderCore(folder, loc, {
    countWork: async (id) => {
      const res = await db.knex('t_work')
        .select('id')
        .where('id', '=', id)
        .count()
        .first();
      return res['count(*)'];
    },
    isCustomCode,
    hasLyric: isContainLyric,
    insertCustomMetadata: async (folderCode, location, hasLyric) => {
      const meta = await insertCustomMetadata(folderCode, location, hasLyric);
      return meta ? { id: meta.id as number, code: meta.code as string } : null;
    },
    getMetadata,
    requestWorkScan: (id) => requestWorkScan(id, 'import'),
    getCoverImageForTranslated,
    hooks: scannerHooks(),
  });
}

const MAX = config.maxParallelism; // 并发请求上限
const limitP = new LimitPromise(MAX); // 核心控制器
/**
 * 限制 processFolder 并发数量，
 * 使用控制器包装 processFolder 方法，实际上是将请求函数递交给控制器处理
 */
async function processFolderLimited(folder: ScanFolder): ReturnType<typeof processFolder> {
  return await limitP.call(processFolder, folder);
};

/**
 * 清理本地不再存在的音声: 将其元数据从数据库中移除，并删除其封面图片
 *
 * 注意：该操作已从全量扫描流程中**独立出来**（见 filesystem/cleanupScanner.ts），
 * 改为由用户在管理后台手动触发。原因是每次扫描都对全库作品做一次存在性检查，
 * 在远程媒体库接入后会变成「作品数 × 一次网络请求」的固定开销。
 * @param workId 可选，指定后只检查该作品
 */
export async function performCleanup(workId?: number) {
  // 每个 fork 子进程都会重新加载 config，需要重新建立 provider 注册表
  await initProviders();

  const trxProvider = db.knex.transactionProvider();
  const trx = await trxProvider();

  // 媒体库分三类：
  //   ① 已勾选且存在 ② 未勾选但存在 ③ 已不存在（root_folder 不在 config 里，勾选框里没有它们）
  // ①② 由勾选框决定；③ 由用户点按钮时的弹窗单独决定（是/否），不能靠勾选范围推断。
  // 范围解析与查询拼装抽到 scannerLogic，主进程测试可覆盖各分支。
  const scope = resolveCleanupScope({
    configuredRootFolders: (config.rootFolders || []).map((rf) => rf.name),
    selectedRootFolders: scanRootFoldersFromEnv(),
    allRootFolders: allRootFoldersFromEnv(),
    includeOrphanWorks: includeOrphanWorksFromEnv(),
  });
  const { scopedRootFolders, includeOrphanWorks } = scope;

  const baseQuery = buildCleanupQuery(trx, scope);
  const works = workId ? await trx('t_work').select('id', 'root_folder', 'dir').where('id', '=', workId) : await baseQuery;
  if (!workId) {
    const scopeText = scopedRootFolders.length ? describeScanScope(scopedRootFolders) : '无';
    LOG.main.info(`本次清理范围：已存在媒体库（${scopeText}）${includeOrphanWorks ? ' + 所属媒体库已不存在的作品' : ''}`);
  }

  LOG.main.info(workId
    ? `开始清理失效作品 (作品 ${idConverter.idNumberToCode(workId)})`
    : '开始清理失效作品');
  LOG.main.info(`共 ${works.length} 个作品，开始检查其文件夹是否仍然存在...`);

  const counts = {
    removed: 0, // 已从数据库中移除
    kept: 0,    // 文件夹仍然存在，保留
    failed: 0,  // 清理过程中出错
  };

  await Promise.all(works.map((work) => cleanupOneWork(work, counts, {
    resolveWork,
    providerExists: (loc) => loc.provider.exists(loc.workRelPath),
    removeWork: async (id) => { await db.removeWork(id, trxProvider); },
    deleteCover: deleteCoverImageFromDisk,
    hooks: scannerHooks(),
  })));

  await trx.commit();

  const message = formatCleanupSummary(counts);
  LOG.finish(message);
  await waitIpcFlush();
  db.knex.destroy();
  // 单个作品清理失败已在上面逐条记录，并在 finish 消息中汇总；
  // 与 performCoverScan 保持一致，不通过退出码再抛一次 SCAN_ERROR（会与 SCAN_FINISHED 竞争）
  process.exit(0);
}

// 修复以往的数据库问题，老逻辑了：t_va 声优同名 hash 冲突，扫库重建（かの仔 / こっこ）
// 成功返回 true，失败返回 false
async function fixVADatabase(): Promise<boolean> {
  return runFixVADatabase({
    lockPresent: updateLock.isLockFilePresent,
    fixVA: updateLock.lockFileConfig.fixVA,
    fixVoiceActorBug,
    removeLockFile: () => updateLock.removeLockFile(),
    hooks: scannerHooks(),
  });
}

// 尝试扫描（本次范围内的）媒体库的文件夹
// 返回扫描得到的work的文件夹
// 参数可注入，便于主进程测试（默认从环境/注册表读取）
export async function tryScanRootFolders(
  selectedRootFolders: string[] = scanRootFoldersFromEnv(),
  readyProviders: FileSystemProvider[] = listProviders(),
): Promise<Array<ScanFolder>> {
  let folderList: Array<ScanFolder> = [];
  try {
    // 勾选的媒体库如果没就绪（初始化失败），这里会缺失，单独提示一下，避免用户以为扫过了
    for (const name of findUnavailableSelectedProviders(selectedRootFolders, readyProviders)) {
      LOG.main.warn(`媒体库 "${name}" 当前不可用（未就绪），本次扫描跳过`);
    }

    for (const provider of filterByScanScope(readyProviders, selectedRootFolders)) {
      for await (const folder of getFolderList(provider, '', 0)) {
        folderList.push(folder);
      }
    }
    LOG.main.info(`扫描范围：${describeScanScope(selectedRootFolders)}，共找到 ${folderList.length} 个音声文件夹.`);
  } catch (err) {
    LOG.main.error(`在扫描根文件夹的过程中出错: ${err.message}`);
    process.exit(1);
  }

  return folderList;
}

// 并行处理这些文件夹
// 返回总的处理结果，表明处理的数量
// {
//   added: 0, // 添加的文件夹数量
//   failed: 0, // 失败
//   skipped: 0, // 跳过
//   updated: 0, // 更新
// };
// 参数 processFolderFn 可注入，便于主进程测试（默认走 processFolderLimited）
export async function tryProcessFolderListParallel(
  folderList: Array<ScanFolder>,
  processFolderFn: (folder: ScanFolder) => Promise<'added' | 'skipped' | 'failed'> = processFolderLimited,
) {
  const counts = {
    added: 0,
    failed: 0,
    skipped: 0,
    updated: 0
  };

  const { customCodeFolder, dlsiteCodeFolder } = partitionScanFolders(folderList, isCustomCode);

  try {

    // 去重，避免在之后的并行处理文件夹过程中，出现对数据库同时写入同一行的错误
    const { uniqueList: uniqueFolderList, duplicateSet} = uniqueFolderListSeparate(dlsiteCodeFolder);
    const duplicateNum = dlsiteCodeFolder.length - uniqueFolderList.length;

    if (duplicateNum) {
      LOG.main.info(`发现 ${duplicateNum} 个重复的音声文件夹.`);
      
      for (const key in duplicateSet) {
        // duplicateSet中并不包含存在于uniqueFolderList中的文件夹，
        // 将unique和duplicate重复的选项添加回duplicateSet，方便用户观察那些文件夹是重复的
        const addedFolder = uniqueFolderList.find(folder => folder.code === key);
        duplicateSet[key].push(addedFolder); // 最后一项为是被添加到数据库中的音声文件夹，将其一同展示给用户

        LOG.main.info(`[${key}] 存在多个文件夹:`);

        // 打印音声文件夹的绝对路径
        duplicateSet[key].forEach((folder) => {
          LOG.main.info(`--> [${folder.rootFolderName}] ${folder.relativePath}`);
        });
      }
    }

    counts.skipped += duplicateNum;

    const readyToBeProcessedFolderList = uniqueFolderList.concat(customCodeFolder);
    await Promise.all(readyToBeProcessedFolderList.map(async (folder) => {
      // 如果是新增自定义作品，processFolderFn，应当更新folder.code变成真正的插入后的code数据
      const result = await processFolderFn(folder);
      counts[result] += 1;

      switch (result) {
        case 'added': LOG.task.info(folder.code, `添加成功! Added: ${counts.added}`); break;
        case 'failed': LOG.task.error(folder.code, `添加失败! Failed: ${counts.failed}`); break;
        default: break;
      }
      LOG.task.remove(folder.code, result);
      if (result !== 'skipped') LOG.result.add(folder.code, result, counts[result]);
    }));

  } catch (err) {
    LOG.main.error(`在并行处理音声文件夹过程中出错: ${err.message}`);
    console.error(err.stack);
    process.exit(1);
  }

  return counts;
}

/**
 * 执行扫描
 * createCoverFolder => createSchema => fixVADatabase => getAllFolderList => processAllFolder
 * （不再包含 cleanup：清理已独立为手动操作，见 cleanupScanner.ts）
 *
 * 文件信息（清单/mtime/字幕/音频时长）不阻塞本流程：新入库作品交给后台扫描队列处理。
 */
async function performScan() {
  // 每个 fork 子进程都会重新加载 config，需要重新建立 provider 注册表
  await initProviders();

  // 流程编排抽到 scannerWorkflow.runScanPhases，这里只做接线
  return runScanPhases({
    ensureCoverFolder: () => ensureCoverFolder({
      coverFolderDir: config.coverFolderDir,
      exists: fs.existsSync,
      mkdir: (dirPath) => fs.mkdirSync(dirPath, { recursive: true }),
      hooks: scannerHooks(),
    }),
    fixVADatabase,
    describeScope: () => describeScanScope(scanRootFoldersFromEnv()),
    listFolders: tryScanRootFolders,
    processFolders: tryProcessFolderListParallel,
    onInfo: (message) => LOG.main.info(message),
    finish: (message) => LOG.finish(message),
    waitIpcFlush,
    // 独立运行时（无父进程托管队列）在本进程内把扫描跑完，避免进程退出丢任务；
    // fork 子进程的队列为空（请求已转交主进程），这里会立即返回
    waitQueueIdle: waitForWorkScanQueueIdle,
    destroyDb: () => db.knex.destroy(),
    exit: (code) => process.exit(code),
  });
};

/**
 * 更新音声的动态元数据
 * @param {number} id work id
 * @param {options = {}} options includeVA, includeTags
 */
async function updateMetadata(id: number, options: UpdateMetadataOption = {}): Promise<"failed" | "updated"> {
  // dynamic 模式的同步异常按旧行为吞掉并记日志；异步 rejection 交给 runUpdateMetadata 的外层 catch
  const scrape = (workId: number, mode: 'dynamic' | 'full') => {
    if (mode === 'full') return retryScrapeWorkMetadata(workId) as Promise<Record<string, unknown> | null | undefined>;
    try {
      return newDLSiteDynamicExtended(workId) as unknown as Promise<Record<string, unknown> | undefined>;
    } catch (error) {
      LOG.task.warn(idConverter.idNumberToCode(workId), `获取动态元数据失败: ${error.message}`);
      return Promise.resolve(undefined);
    }
  };

  return runUpdateMetadata(id, options, {
    getWork: (workId) => db.knex('t_work').select(["id", "is_custom_meta"]).where('id', '=', workId).first(),
    scrape,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateWorkMetadata: (metadata, opts) => db.updateWorkMetadata(metadata as any, opts),
    hooks: scannerHooks(),
  });
};

async function updateMetadataLimited(id: number, options: UpdateMetadataOption = {}): ReturnType<typeof updateMetadata> {
  return limitP.call(updateMetadata, id, options);
}
async function updateVoiceActorLimited(id: number): ReturnType<typeof updateMetadata> {
  return limitP.call(updateMetadata, id, { includeVA: true });
}
 
async function performUpdate(options: UpdateMetadataOption) {
  const selectedRootFolders = scanRootFoldersFromEnv();
  const baseQuery = applyRootFolderFilter(db.knex('t_work').select('id'), selectedRootFolders);
  const processor = (id: number) => updateMetadataLimited(id, options);
  LOG.main.info(`本次扫描范围：${describeScanScope(selectedRootFolders)}`);

  const counts = await refreshWorks(baseQuery, 'id', processor);

  const message = formatUpdateSummary(counts);
  LOG.finish(message);
  await waitIpcFlush();
  db.knex.destroy();
  if (counts.failed) process.exit(1);
};

async function fixVoiceActorBug() {
  const baseQuery = db.knex('r_va_work').select('va_id', 'work_id');
  const filter = (query: Knex.QueryBuilder) => query.where('va_id', nameToUUID('かの仔')).orWhere('va_id', nameToUUID('こっこ'));
  const processor = (id: number) => updateVoiceActorLimited(id);
  return await refreshWorks(filter(baseQuery), 'work_id', processor);
};

// 参数注入 query / processor，便于主进程测试（默认用于 performUpdate / fixVoiceActorBug）
export async function refreshWorks(query: Knex.QueryBuilder, idColumnName: string, processor: (id: number) => Promise<string>) {
  const works = await query;
  LOG.main.info(`共 ${works.length} 个作品. 开始刷新`);

  const counts = {
    updated: 0,
    failed: 0,
  }; 

  await Promise.all(works.map(async (work: Record<string, unknown>) => {
    const workid = work[idColumnName] as number;
    const rjcode = idConverter.idNumberToCode(workid);
    
    const result = (await processor(workid)) === 'failed'
    ? 'failed'
    : 'updated';

    counts[result]++;
    LOG.task.remove(rjcode, result);
    LOG.result.add(rjcode, result, counts[result]);
  }));

  LOG.main.log(`完成元数据更新 ${counts.updated} 个，失败 ${counts.failed} 个.`);
  return counts;
};

/**
 * 抓取单个作品的缺失封面（供作品详情页「抓取封面」按钮使用，在主进程内调用）。
 * @param id work id
 * @returns 'added' 封面补齐 'skipped' 无缺失封面 'failed' 下载失败
 */
export async function fetchCoverForWork(id: number): Promise<CoverResult> {
  return fetchCoverForWorkCore(id, {
    getWork: (workId) => db.knex('t_work').select('is_custom_meta').where('id', '=', workId).first(),
    coverFolderDir: config.coverFolderDir,
    getCoverImage,
    hooks: scannerHooks(),
  });
}

/**
 * 扫描缺失封面：遍历数据库中所有作品（或指定单个作品），
 * 检查 main/sam/240x240 封面文件是否缺失，缺失则尝试通过 DLsite/ASMR ONE 下载补齐。
 * @param workId 可选，指定后只处理单个作品
 */
export async function performCoverScan(workId?: number) {
  const selectedRootFolders = scanRootFoldersFromEnv();
  const baseQuery = applyRootFolderFilter(db.knex('t_work').select('id', 'is_custom_meta'), selectedRootFolders);
  const works = workId ? await baseQuery.where('id', '=', workId) : await baseQuery;
  if (!workId) LOG.main.info(`本次扫描范围：${describeScanScope(selectedRootFolders)}`);

  LOG.main.info(workId
    ? `开始扫描缺失封面 (作品 ${idConverter.idNumberToCode(workId)})`
    : '开始扫描缺失封面');
  LOG.main.info(`共 ${works.length} 个作品. 开始检查缺失封面`);

  const counts = {
    added: 0,
    skipped: 0,
    failed: 0,
  };

  // 低并发处理，避免对 DLsite/ASMR ONE 造成过大并发压力触发 429 限流
  const coverScanLimit = new LimitPromise(2);
  const processOneWork = (work: Record<string, unknown>) => coverScanOneWork(work as unknown as CoverScanWork, counts, {
    coverFolderDir: config.coverFolderDir,
    downloadCover: (rjcode, types) => getCoverImage(rjcode, types),
    hooks: scannerHooks(),
  });

  await Promise.all(works.map((work) => coverScanLimit.call(processOneWork, work)));

  const message = formatCoverScanSummary(counts);
  LOG.finish(message);
  await waitIpcFlush();
  db.knex.destroy();
  // 封面补齐失败（DLsite/ASMR ONE 无可用封面）属于预期结果，不视为扫描错误
  process.exit(0);
}

export { performScan, performUpdate, processFolder };
