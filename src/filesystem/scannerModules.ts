import fs from 'fs';
import path from 'path';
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
import type { WorkLocation } from './backend/types';
import { nameToUUID } from '../scraper/utils';
import { config } from '../config';
import { updateLock } from '../upgrade';
import * as idConverter from './idConverter';
import { Knex } from 'knex';
const isCustomCode = idConverter.isCustomCode;

// ===== 类型定义 =====

/** console 日志级别 */
type LogLevel = 'log' | 'info' | 'debug' | 'warn' | 'error';

/** 抓取完成后的作品元数据（static + dynamic 合并） */
type WorkMetadata = Record<string, unknown>;

/** 封面下载结果 */
type CoverResult = 'added' | 'skipped' | 'failed';

// ====================

const tasks: { rjcode: string; logs: Array<{ level: string; message: string }>; result?: string | null }[] = [];
const failedTasks: unknown[] = [];
const mainLogs: unknown[] = [];
const results: unknown[] = [];

const LOG = {
  finish(message: string) {
    console.log(` * ${message}`);
    process.send?.({
      event: 'SCAN_FINISHED',
      payload: { message }
    }); 
  },
  main: {
    __internal__(level: LogLevel, message: string) {
      console[level]("main log", message);

      mainLogs.push({level, message });
      process.send?.({ event: 'SCAN_MAIN_LOGS', payload: { mainLogs } });
    },
    log(msg: string) { // default log at level info
      this.__internal__("info", msg);
    },
    debug(msg: string) {
      this.__internal__("debug", msg);
    },
    info(msg: string) {
      this.__internal__("info", msg);
    },
    error(msg: string) {
      this.__internal__("error", msg);
    },
    warn(msg: string) {
      this.__internal__("warn", msg);
    }
  },
  result: {
    add(rjcode: string, result: string | null, count: number) {
      results.push({
        rjcode,
        result,
        count
      });
      process.send?.({
        event: 'SCAN_RESULTS',
        payload: { results }
      });
    }
  },
  task: {
    // 添加作品专门的log记录
    add(taskId: string) { // taskId == rjcode, e.g. "443322" or "01134321"
      console.log(`LOG.task.add '${taskId}'`);
      console.assert(typeof(taskId) === "string" && (taskId.length === 8 || taskId.length === 10));
      tasks.push({
        rjcode: taskId,
        result: null,
        logs: []
      });
    },

    // 移除作品的专属log，如果该作品的对应任务失败，则发送相应的失败消息
    remove(taskId: string, result: string) {
      console.log(`LOG.task.remove '${taskId}'`);
      const index = tasks.findIndex(task => task.rjcode === taskId);
      if (index == -1) {
        // 当前任务并没有被添加，则跳过remove操作
        return;
      }

      const removedTask = tasks[index];
      removedTask.result = result;
      tasks.splice(index, 1);
      process.send?.({ event: 'SCAN_TASKS', payload: { tasks } });

      if (removedTask.result === 'failed') {
        failedTasks.push(removedTask);
        process.send?.({ event: 'SCAN_FAILED_TASKS', payload: { failedTasks } });
      }
    },
    __internal_task__(taskId: string, level: LogLevel, msg: string) {
      console.assert(typeof(taskId) === "string" && (taskId.length === 8 || taskId.length === 10));
      console[level](`task[${taskId}] log`, msg);

      const task = tasks.find(task => task.rjcode === taskId);
      if (task) {
        task.logs.push({ level, message: msg, });
        process.send?.({ event: 'SCAN_TASKS', payload: { tasks } });
      }
    },
    log(taskId: string, msg: string) { // default log at level info
      this.__internal_task__(taskId, "info", msg);
    },
    debug(taskId: string, msg: string) {
      this.__internal_task__(taskId, "debug", msg);
    },
    info(taskId: string, msg: string) {
      this.__internal_task__(taskId, "info", msg);
    },
    error(taskId: string, msg: string) {
      this.__internal_task__(taskId, "error", msg);
    },
    warn(taskId: string, msg: string) {
      this.__internal_task__(taskId, "warn", msg);
    }

  },
};

process.on('message', (m: { emit: string, exit?: boolean }) => {
  if (m.emit === 'SCAN_INIT_STATE') {
    process.send?.({
      event: 'SCAN_INIT_STATE',
      payload: {
        tasks,
        failedTasks,
        mainLogs,
        results
      }
    });
  } else if (m.exit) {
    LOG.main.error(' ! 终止扫描进程.');
    process.exit(1);
  }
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


/**
 * 通过数组 arr 中每个对象的 code 属性来对数组去重
 * @param {Array} arr 
 */
function uniqueFolderListSeparate(arr: Array<ScanFolder>): { uniqueList: Array<ScanFolder>, duplicateSet: Record<string, Array<ScanFolder>> } {
  const uniqueList: Array<ScanFolder> = [];
  const duplicateSet: Record<string, Array<ScanFolder>> = {};

  for (let i=0; i<arr.length; i++) {
    for (let j=i+1; j<arr.length; j++) {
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
};

async function retryScrapeWorkMetadata(id: number): Promise<WorkMetadata | null> {
  const rjcode = idConverter.idNumberToCode(id);

  // ===== 新版：一次调用 newScrapeWorkMetadataFromDLsite，内部自带 DLsite + KikoeruMeta 多 URL 重试 =====
  try {
    console.log(`[${rjcode}] 从 DLsite 数据源抓取元数据...`);
    const data = await newScrapeWorkMetadataFromDLsite(id) as unknown as WorkMetadata;
    console.log(`[${rjcode}] 从 DLsite 数据源抓取元数据成功`);
    return data;
  } catch(error) {
    LOG.task.warn(rjcode, `DLSite 获取元数据失败: ${error.message}`);
  }
  // ===== 新版结束 =====

  try {
    // asmr one 抓取
    console.log(`[${rjcode}] 从 ASMR ONE 数据源抓取元数据...`);
    const data = await scrapeWorkMetadataFromAsmrOne(id);
    console.log(`[${rjcode}] 从 ASMR ONE 数据源抓取元数据成功`);
    return data;
  } catch(error) {
    LOG.task.warn(rjcode, `ASMR ONE获取元数据失败: ${error.message}`);
  }

  LOG.task.warn(rjcode, `所有尝试获取元数据的方法均失败，无法添加该作品`);
  return null;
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

  if (metadata === null) {
    LOG.task.error(rjcode, `元数据获取失败`);
    return 'failed';
  }

  // 将抓取到的元数据插入到数据库
  LOG.task.info(rjcode, '元数据抓取成功，准备添加到数据库...');
  
  metadata.rootFolderName = rootFolderName;
  metadata.dir = dir;
  metadata.lyric_status = hasLyric ? "local" : "";

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await db.insertWorkMetadata(metadata as any);
  } catch(error) {
    LOG.task.error(rjcode, `元数据添加失败: ${error.message}`);
    return 'failed';
  }

  LOG.task.info(rjcode, '元数据成功添加到数据库.');
  return 'added';
};

// 插入一个自定义作品
// 如果插入成功，返回插入的meta信息，并且会自动分配一个自定义作品id，在meta.id中存储
// 如果插入失败，返回null
async function insertCustomMetadata(code: string, loc: WorkLocation, hasLyric: boolean): Promise<WorkMetadata | null> {
  const initCustomCodeRegex = /CC\d{6,}/g;
  const initMeta: Record<string, unknown> = {
    "tags": [] as unknown[],
    "vas": [
      defaultNVA,
    ] as unknown[],
    "title": path.posix.basename(loc.workRelPath).replace(initCustomCodeRegex, ""), // 用文件夹名作为初始名字
    "circle": {
        "id": 0,
        "name": "自定义社团"
    },
    rootFolderName: loc.rootFolderName,
    dir: loc.workRelPath,
    lyric_status: hasLyric ? "local" : "",
    "nsfw": true,
    "release": "2025-01-01",
    "id": idConverter.codeToIdNumber(code),
    "dl_count": 0,
    "rate_average_2dp": 0,
    "rate_count": 0,
    "rate_count_detail": [] as unknown[],
    "review_count": 0,
    "price": 100,
    "original_work_id": 0,
    "translation_lang": null,
    "rank": [] as unknown[],
    code: "",
  };
  await db.fillNewCustomMetaInfo(initMeta);
  console.log("insert custom metadata: ", initMeta);

  const rjcode = idConverter.idNumberToCode(initMeta.id as number);
  initMeta.code = rjcode;
  LOG.task.add(rjcode);
  LOG.task.info(rjcode, `新增自定义作品，配置code为：${rjcode}`);

  const basename = path.posix.basename(loc.workRelPath);
  const newBasename = basename.replace(initCustomCodeRegex, rjcode);
  const newWorkRelPath = path.posix.join(path.posix.dirname(loc.workRelPath), newBasename);

  // 改名是 CC 作品的**强制前置步骤**（S11/D11）：不改名的话所有 CC 作品都叫 CC000000 会互相冲突。
  // 因此改名失败必须放弃入库 —— 此时尚未写入任何 t_work 记录，直接返回 null 即可，不做回滚删除。
  try {
    await loc.provider.rename(loc.workRelPath, newWorkRelPath);
  } catch (err) {
    LOG.task.error(rjcode, `重命名作品文件夹失败，放弃该作品入库：${err.message}`);
    return null;
  }

  initMeta.dir = newWorkRelPath;
  LOG.task.info(rjcode, `修改原文件夹名称，从'${basename}'变成'${newBasename}'`);

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await db.insertWorkMetadata(initMeta as any);
  } catch(error) {
    LOG.task.error(rjcode, `元数据添加失败: ${error.message}`);
    return null;
  }

  return initMeta;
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
  LOG.task.info(coverForCode, '从 DLsite 下载封面...');

  const id = idConverter.codeToIdNumber(coverForCode);
  const coverUrls = await getCoverUrlsFromDLsite(id);

  // 从给定 URL 下载某类型封面，成功返回 true（实际的网络请求结果才是判断封面是否缺失的依据）
  const download = async (type: CoverType, url: string): Promise<boolean> => {
    try {
      const imageRes = await retryGet(url, { retry: {}, responseType: 'arraybuffer' });
      LOG.task.info(coverForCode, `封面 ${coverForCode}_img_${type}.jpg network response got`);
      await saveCoverImageToDisk(imageRes.data, coverForCode, type);
      LOG.task.info(coverForCode, `封面 ${coverForCode}_img_${type}.jpg 下载成功.`);
      return true;
    } catch (err) {
      const msg = type === "main" ? "主图失败" : "非主图或缩略图下载失败请忽略";
      LOG.task.warn(coverForCode, `在下载封面 ${coverForCode}_img_${type}.jpg 过程中出错: ${err.message}, url = ${url}, msg = ${msg}`);
      LOG.main.warn(`[${coverForCode}] 在下载封面 ${coverForCode}_img_${type}.jpg 过程中出错: ${err.message}, url = ${url}, msg = ${msg}`);
      return false;
    }
  };

  // 先请求 DLsite 网络数据下载封面，无 URL 或下载失败的类型才是真正缺失的
  const failedTypes: CoverType[] = [];
  const results:(CoverType|null)[] = await Promise.all(types.map(async (type): Promise<CoverType | null> => {
    const url = coverUrls?.[type];
    if (!url) {
      LOG.task.warn(coverForCode, `封面 ${type} 无 URL，跳过`);
      failedTypes.push(type);
      return null;
    }

    LOG.task.info(coverForCode, `从 DLsite 下载封面 ${type}, url: ${url}`);
    const ok = await download(type, url);
    if (!ok) failedTypes.push(type);
    return ok ? type : null;
  }));

  // 缺失的封面类型，再请求 ASMR ONE 网络数据补充 URL，继续尝试下载
  if (failedTypes.length) {
    LOG.task.info(coverForCode, `封面类型 [${failedTypes.join(', ')}] 缺失，尝试从 ASMR ONE 获取...`);
    const asmrOneCoverUrls = await getCoverUrlsFromAsmrOne(id);
    if (asmrOneCoverUrls) {
      const retried:(CoverType|null)[] = await Promise.all(failedTypes.map(async (type): Promise<CoverType | null> => {
        const url = asmrOneCoverUrls[type];
        if (!url) {
          LOG.task.warn(coverForCode, `ASMR ONE 没有封面 ${type} 的 URL，跳过`);
          return null;
        }

        LOG.task.info(coverForCode, `从 ASMR ONE 下载封面 ${type}, url: ${url}`);
        return (await download(type, url)) ? type : null;
      }));
      results.push(...retried);
    } else {
      // getCoverUrlsFromAsmrOne 返回 null：workInfo 请求失败（404/429/超时）或该作品无封面 URL 字段
      LOG.task.warn(coverForCode, 'ASMR ONE 获取封面 URL 失败（作品未收录、请求出错或无封面数据），无法补齐');
      LOG.main.warn(`[${coverForCode}] ASMR ONE 获取封面 URL 失败，详见服务器 main log`);
    }
  }

  const success = results.filter(Boolean);
  // 请求类型中包含主图(main/240x240)时，按主图是否成功判定（新增作品必须有大图）；
  // 只请求非主图类型（如仅缺 sam）时，任一类型下载成功即视为补齐成功
  const hasPrimaryType = types.includes('main') || types.includes('240x240');
  return hasPrimaryType
    ? (success.includes('main') || success.includes('240x240') ? 'added' : 'failed')
    : (success.length > 0 ? 'added' : 'failed');
}

/**
 * 获取音声元数据，获取音声封面图片，
 * 返回一个 Promise 对象，处理结果: 'added', 'skipped' or 'failed'
 * @param {string} folder 音声文件夹对象 { relativePath: '相对路径', rootFolderName: '根文件夹别名', id: '音声ID' }
 */
async function processFolder(folder: ScanFolder): Promise<'added' | 'skipped' | 'failed'> {
  const loc = scanFolderToLocation(folder);

  const res = await db.knex('t_work')
    .select('id')
    .where('id', '=', idConverter.codeToIdNumber(folder.code))
    .count()
    .first();

  const rjcode = folder.code; // zero-pad to 6 digits
  const coverTypes: CoverType[] = ['main', 'sam', '240x240'];
  const count = res['count(*)'];

  let coverResult: string;

  if (isCustomCode(rjcode)) {
    if (count) {
      // 已有的自定义作品，跳过处理
      coverResult = "skipped";
    } else {
      // 新增的自定义编码作品
      const hasLyric = await isContainLyric(loc);
      LOG.task.info(rjcode, `作品中是否有字幕：${hasLyric}`);

      const insertedMetaOrNull = await insertCustomMetadata(folder.code, loc, hasLyric);
      if (!insertedMetaOrNull) {
        return 'failed';
      }
      folder.code = insertedMetaOrNull.code as string;
      // 文件清单/mtime/字幕状态/音频时长都由后台扫描队列一次性处理，不阻塞入库（见 workScanQueue）
      requestWorkScan(insertedMetaOrNull.id as number, 'import');

      coverResult = "skipped"; // 自定义作品的封面需要用户手动设置，这里跳过封面设置
    }
  } else if (count) { // 查询数据库，检查是否已经写入该音声的元数据
    // 已经成功写入元数据，跳过处理（封面补齐由「扫描缺失封面」或详情页「抓取封面」完成）
    coverResult = 'skipped';
  } else {
    LOG.task.add(rjcode);
    LOG.task.info(rjcode, `发现新文件夹: [${loc.rootFolderName}] ${loc.workRelPath}`);

    // 检查本地字幕
    const hasLyric = await isContainLyric(loc);
    LOG.task.info(rjcode, `作品中是否有字幕：${hasLyric}`);

    const work_id = idConverter.codeToIdNumber(folder.code);
    const result = await getMetadata(work_id, folder.rootFolderName, folder.relativePath, hasLyric); // 获取元数据

    // 如果获取元数据失败，跳过封面图片下载
    if (result === 'failed') {
      return 'failed';
    }

    // 文件清单/mtime/字幕状态/音频时长都由后台扫描队列一次性处理，不阻塞入库（见 workScanQueue）
    requestWorkScan(work_id, 'import');
    
    // 不要在乎图片是否下载成功，dlsite上一些老作品已经没有图片了，会下载失败
    // 只要元数据插入成功就行
    coverResult = await getCoverImageForTranslated(folder.code, coverTypes, true /*skip failed*/);
  }

  // 到这一步其实都已经插入了元数据
  // 最后根据coverResult，判断任务是否成功，
  // coverResult： “added" 成功添加封面，"skipped" 作品在dlsite无封面（但是元数据插入成功），"failed" dlsite有封面但还是下载封面失败
  switch(coverResult) {
    case 'skipped':
      return count ? 'skipped' : 'added';// dlsite没封面，也没办法了，如果是新添加的作品，则认为成功，如果是重新扫描的作品，则认为跳过
    case 'added':
      return 'added';

    case 'failed': 
    default:
      return 'failed';
  }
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
  const configuredRootFolders = (config.rootFolders || []).map((rf) => rf.name);
  const selectedRootFolders = scanRootFoldersFromEnv();
  const includeOrphanWorks = includeOrphanWorksFromEnv();
  // 勾选框全选时前端传空数组（另用 allRootFolders 标记区分「全选」与「一个都没勾」）：
  // 全选 = 全部已配置媒体库；一个都没勾且要清理孤儿作品 = 只清理孤儿作品；两者都没有 = 没有可清理对象
  const scopedRootFolders = allRootFoldersFromEnv()
    ? configuredRootFolders
    : selectedRootFolders;

  const buildCleanupQuery = () => {
    const query = trx('t_work').select('id', 'root_folder', 'dir');
    if (!scopedRootFolders.length && !includeOrphanWorks) {
      // 一个媒体库都没配置且不清理孤儿作品：没有可清理的对象
      return query.whereRaw('1 = 0');
    }
    if (!scopedRootFolders.length) {
      // 一个已配置的媒体库都没勾、但用户选择清理孤儿作品：只清理孤儿作品
      return query.whereNotIn('root_folder', configuredRootFolders);
    }
    return query.where((builder) => {
      builder.whereIn('root_folder', scopedRootFolders);
      if (includeOrphanWorks) {
        // 孤儿作品：root_folder 不属于任何已配置的媒体库（configuredRootFolders 为空时即全部作品）
        builder.orWhereNotIn('root_folder', configuredRootFolders);
      }
    });
  };

  const baseQuery = buildCleanupQuery();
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

  await Promise.all(works.map(async (work) => {
    const rjcode = idConverter.idNumberToCode(work.id); // zero-pad to 6 digits

    // 检查作品所属的媒体库与路径是否仍然存在。
    // 注意：必须严格区分「明确不存在」与「查询失败（网络/鉴权等）」——
    // 后者若被误判为已删除，会造成批量误删用户数据（见方案 §8.1）。
    let loc: WorkLocation | null;
    try {
      loc = resolveWork(work);
    } catch {
      // 配置里已找不到该媒体库：与改造前一致，视为不存在，继续走清理
      loc = null;
    }

    if (loc) {
      let exists: boolean;
      try {
        exists = await loc.provider.exists(loc.workRelPath);
      } catch (err) {
        counts.failed++;
        LOG.main.error(`[${rjcode}] 检查作品文件夹时出错，已跳过（不视为已删除）：${err.message}`);
        return;
      }
      if (exists) {
        // 仍然存在，则不做清理
        counts.kept++;
        return;
      }
    }

    try {
      await db.removeWork(work.id, trxProvider); // 将其数据项从数据库中移除
      counts.removed++;
      LOG.main.log(`[${rjcode}] 作品文件夹已不存在，已移除其数据`);
    } catch (err) {
      counts.failed++;
      LOG.main.error(`[${rjcode}] 在清理数据过程中出错: ${err.message}`);
      return;
    }

    try {
      // 然后删除其封面图片
      deleteCoverImageFromDisk(rjcode);
    } catch(err) {
      if (err && err.code !== 'ENOENT') {
        LOG.main.error(`[${rjcode}] 在删除封面过程中出错: ${err.message}`);
      }
    }
  }));

  await trx.commit();

  const message = `清理完成: 移除 ${counts.removed} 个，保留 ${counts.kept} 个，失败 ${counts.failed} 个.`;
  LOG.finish(message);
  await waitIpcFlush();
  db.knex.destroy();
  // 单个作品清理失败已在上面逐条记录，并在 finish 消息中汇总；
  // 与 performCoverScan 保持一致，不通过退出码再抛一次 SCAN_ERROR（会与 SCAN_FINISHED 竞争）
  process.exit(0);
}

// 修复以往的数据库问题，老逻辑了，不太清楚具体修复的问题是什么，先放在这里
// 成功返回true，失败返回false
async function fixVADatabase() {
  // Fix hash collision bug in t_va
  // Scan to repopulate the Voice Actor data for those problematic works
  // かの仔 and こっこ
  let success = true;
  let counts = { updated: 0 };
  if (updateLock.isLockFilePresent && updateLock.lockFileConfig.fixVA) {
    LOG.main.log('开始进行声优元数据修复，需要联网');
    try {
      const updateResult = await fixVoiceActorBug();
      counts.updated += updateResult.updated;
      updateLock.removeLockFile();
      LOG.main.log('完成元数据修复');
    } catch (err) {
      LOG.main.error(err.toString());
      success = false;
    }
  }
  return success;
}

// 尝试扫描（本次范围内的）媒体库的文件夹
// 返回扫描得到的work的文件夹
async function tryScanRootFolders(): Promise<Array<ScanFolder>> {
  const selectedRootFolders = scanRootFoldersFromEnv();
  let folderList: Array<ScanFolder> = [];
  try {
    // 勾选的媒体库如果没就绪（初始化失败），这里会缺失，单独提示一下，避免用户以为扫过了
    const readyProviders = listProviders();
    for (const name of selectedRootFolders) {
      if (!readyProviders.some((provider) => provider.name === name)) {
        LOG.main.warn(`媒体库 "${name}" 当前不可用（未就绪），本次扫描跳过`);
      }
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
async function tryProcessFolderListParallel(folderList: Array<ScanFolder>) {
  const counts = {
    added: 0,
    failed: 0,
    skipped: 0,
    updated: 0
  };

  const customCodeFolder = folderList.filter((x) => isCustomCode(x.code));
  const dlsitCodeFolder = folderList.filter((x) => !isCustomCode(x.code));

  try {

    // 去重，避免在之后的并行处理文件夹过程中，出现对数据库同时写入同一条记录的错误
    const { uniqueList: uniqueFolderList, duplicateSet} = uniqueFolderListSeparate(dlsitCodeFolder);
    const duplicateNum = dlsitCodeFolder.length - uniqueFolderList.length;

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
      // 如果是新增自定义作品，processFolderLimited，应当更新folder.code变成真正的插入后的code数据
      const result = await processFolderLimited(folder);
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

  if (!fs.existsSync(config.coverFolderDir)) {
    try {
      fs.mkdirSync(config.coverFolderDir, { recursive: true });
    } catch(err) {
      LOG.main.error(`在创建存放音声封面图片的文件夹时出错: ${err.message}`);
      process.exit(1);
    }
  }

  const fixVADatabaseSuccess = await fixVADatabase();
  LOG.main.info(`本次扫描范围：${describeScanScope(scanRootFoldersFromEnv())}`);
  const folderList = await tryScanRootFolders();
  const folderResult = await tryProcessFolderListParallel(folderList);

  const message = folderResult.updated ?  `扫描完成: 更新 ${folderResult.updated} 个，新增 ${folderResult.added} 个，跳过 ${folderResult.skipped} 个，失败 ${folderResult.failed} 个.` : `扫描完成: 新增 ${folderResult.added} 个，跳过 ${folderResult.skipped} 个，失败 ${folderResult.failed} 个.`;
  LOG.main.info('作品文件信息（含音频时长）由后台扫描队列继续处理，不影响本次扫描结果');
  LOG.finish(message);
  await waitIpcFlush();
  // 独立运行时（无父进程托管队列）在本进程内把扫描跑完，避免进程退出丢任务；
  // fork 子进程的队列为空（请求已转交主进程），这里会立即返回
  await waitForWorkScanQueueIdle();

  db.knex.destroy();
  if (!fixVADatabaseSuccess) {
    process.exit(1);
  }
  process.exit(0);
};

interface UpdateMetadataOption {
  includeVA?: boolean;
  includeTags?: boolean;
  includeNSFW?: boolean;
  refreshAll?: boolean;
}

/**
 * 更新音声的动态元数据
 * @param {number} id work id
 * @param {options = {}} options includeVA, includeTags
 */
async function updateMetadata(id: number, options: UpdateMetadataOption = {}): Promise<"failed" | "updated"> {
  let scrapeProcessor: () => Promise<Record<string, unknown> | undefined> = () => {
    try {
      return newDLSiteDynamicExtended(id) as unknown as Promise<Record<string, unknown> | undefined>;
    } catch (error) {
      LOG.task.warn(rjcode, `获取动态元数据失败: ${error.message}`);
    }
  };
  if (options.includeVA || options.includeTags || options.includeNSFW || options.refreshAll) {
    // static + dynamic
    scrapeProcessor = () => retryScrapeWorkMetadata(id);
  }

  const rjcode = idConverter.idNumberToCode(id); // zero-pad to 6 or 8 digits
  LOG.task.add(rjcode); // LOG.task.add only accepts a string

  try {
    const work = await db.knex('t_work').select(["id", "is_custom_meta"]).where('id', '=', id).first();
    if (work && work.is_custom_meta >= 1) {
      LOG.task.log(rjcode, `存在自定义元数据，为避免覆盖掉自定义内容，跳过当前作品的更新流程`);
      return 'failed';
    }

    const metadata = await scrapeProcessor() as Record<string, unknown> | null | undefined; // 抓取该音声的元数据
    if (!metadata) {
      LOG.task.warn(rjcode, `获取元数据失败，跳过更新`);
      return 'failed';
    }
    // 将抓取到的元数据插入到数据库
    LOG.task.log(rjcode, `元数据抓取成功，准备更新元数据...`);
    metadata.id = id;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await db.updateWorkMetadata(metadata as any, options);
    LOG.task.log(rjcode, `元数据更新成功`);
    return 'updated';
  } catch(err) {
    LOG.task.error(rjcode, `在抓取元数据过程中出错: ${err}`);
    console.error(err.stack);
    return 'failed';
  }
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

  const message = `扫描完成: 更新 ${counts.updated} 个，失败 ${counts.failed} 个.`;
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

async function refreshWorks(query: Knex.QueryBuilder, idColumnName: string, processor: (id: number) => Promise<string>) {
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

// 检查作品缺失的封面类型（本地文件不存在即视为缺失）
function getLostCoverTypes(rjcode: string): CoverType[] {
  const coverTypes: CoverType[] = ['main', 'sam', '240x240'];
  const lostCoverTypes: CoverType[] = [];
  coverTypes.forEach(type => {
    const coverPath = path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`);
    if (!fs.existsSync(coverPath)) {
      lostCoverTypes.push(type);
    }
  });
  return lostCoverTypes;
}

/**
 * 抓取单个作品的缺失封面（供作品详情页「抓取封面」按钮使用，在主进程内调用）。
 * @param id work id
 * @returns 'added' 封面补齐 'skipped' 无缺失封面 'failed' 下载失败
 */
export async function fetchCoverForWork(id: number): Promise<CoverResult> {
  const rjcode = idConverter.idNumberToCode(id);

  const work = await db.knex('t_work').select('is_custom_meta').where('id', '=', id).first();
  if (!work) return 'failed';
  if (work.is_custom_meta >= 1) {
    LOG.task.warn(rjcode, '自定义作品没有 DLsite/ASMR ONE 封面，跳过');
    return 'skipped';
  }

  const lostCoverTypes = getLostCoverTypes(rjcode);
  if (!lostCoverTypes.length) {
    LOG.task.info(rjcode, '封面图片完整，无需下载');
    return 'skipped';
  }

  LOG.task.add(rjcode);
  LOG.task.info(rjcode, `封面图片缺失 [${lostCoverTypes.join(', ')}]，尝试下载补齐...`);
  const result = await getCoverImage(rjcode, lostCoverTypes);
  LOG.task.remove(rjcode, result);
  return result;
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
  const processOneWork = async (work: Record<string, unknown>) => {
    const id = work.id as number;
    const rjcode = idConverter.idNumberToCode(id);

    // 自定义元数据作品没有 DLsite/ASMR ONE 封面，跳过
    if ((work.is_custom_meta as number) >= 1) {
      LOG.main.log(`[${rjcode}] 自定义作品，跳过封面扫描`);
      counts.skipped++;
      return;
    }

    const lostCoverTypes = getLostCoverTypes(rjcode);
    if (!lostCoverTypes.length) {
      counts.skipped++;
      return;
    }

    LOG.task.add(rjcode);
    LOG.task.info(rjcode, `封面图片缺失 [${lostCoverTypes.join(', ')}]，尝试下载补齐...`);
    const result = await getCoverImage(rjcode, lostCoverTypes); // 'added' | 'failed'
    counts[result] += 1;
    LOG.task.remove(rjcode, result);
    LOG.result.add(rjcode, result, counts[result]);
  };

  await Promise.all(works.map((work) => coverScanLimit.call(processOneWork, work)));

  const message = `扫描完成: 补齐 ${counts.added} 个，跳过 ${counts.skipped} 个，失败 ${counts.failed} 个.`;
  LOG.finish(message);
  await waitIpcFlush();
  db.knex.destroy();
  // 封面补齐失败（DLsite/ASMR ONE 无可用封面）属于预期结果，不视为扫描错误
  process.exit(0);
}

export { performScan, performUpdate, processFolder };