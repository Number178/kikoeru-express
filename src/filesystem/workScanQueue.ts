import { config } from '../config';
import { knex, updateWorkScanLyricStatus, setWorkMemo } from '../database/db';
import { getTrackRows } from '../database/trackStore';
import { idNumberToCode } from './idConverter';
import { resolveWork } from './backend/registry';
import {
  asleep,
  migrateDurationsFromMemo,
  parseWorkMemo,
  scanWorkDurations,
  scrapeWorkMemoLight,
  syncWorkTracks,
} from './utils';

/**
 * 作品文件扫描队列（主进程，唯一的一条扫描队列）。
 *
 * 一个作品 = 一个任务，任务内容固定是「把这个作品的文件信息扫一遍」：
 *   1. 轻量扫描判断是否含本地字幕（scrapeWorkMemoLight），memo 收敛为 { isContainLyric }；
 *   2. 同步 t_track（文件清单 / 属性增删）；
 *   3. 把历史 memo 的时长惰性迁移进 t_track（migrateDurationsFromMemo）；
 *   4. 对 t_track 里仍缺时长的音频跑 ffprobe 写回 t_track（scanWorkDurations）。
 *
 * 也就是说 **mtime/字幕/时长是同一次扫描的产物，不拆成两条队列**；队列一次只处理一个作品
 * （作品内并行 ffprobe 数量 = config.workScanConcurrency），避免一次性占用过多资源。
 *
 * 入队来源（reason）：
 *  - `import`        入库/增量入库的新作品（processFolder）
 *  - `library-scan`  「扫描作品内文件变化」：全部作品依次入队（批量）
 *  - `tracks-query`  查询 tracks 时发现还有文件没时长（插队优先）
 *  - `manual-rescan` 详情页「重新扫描」/ `gbk-fix` 修复乱码后
 *
 * 进程模型：
 *  - 主进程（HTTP 服务）：队列在这里，逐个作品执行；
 *  - fork 出来的扫描子进程（scanner.js）：通过 IPC（WORK_SCAN_NEEDED）把作品交给主进程队列，
 *    因为子进程扫描结束后会立即 exit，自己扫会丢任务；
 *  - 独立运行（无父进程，如直接 node dist/src/filesystem/scanner.js）：在本进程排队，
 *    退出前用 waitForWorkScanQueueIdle() 等扫完。
 *
 * 状态（当前作品/文件进度/排队/最近完成/批量进度）通过 getWorkScanQueueStatus() 提供给管理后台
 * （GET /api/scan/work-queue）；日志通过 setWorkScanListener() 注入的监听器转成管理后台的 SCAN_* 事件。
 */

/** 标记「本进程是 fork 出来的扫描子进程」的环境变量名，由 socket.ts 在 fork 时注入 */
export const SCAN_CHILD_ENV = 'KIKOERU_SCAN_CHILD';
/** 扫描子进程 → 主进程：请求把作品加入扫描队列 */
export const WORK_SCAN_NEEDED_EVENT = 'WORK_SCAN_NEEDED';

/** 等待队列的轮询间隔（毫秒） */
const IDLE_POLL_INTERVAL_MS = 200;
/** 最近完成记录保留条数 */
const MAX_RECENT_RECORDS = 10;
/** 管理后台日志保留条数 */
const MAX_LOGS = 300;

export type WorkScanReason = 'import' | 'library-scan' | 'tracks-query' | 'manual-rescan' | 'gbk-fix' | 'unknown';
const WORK_SCAN_REASONS: WorkScanReason[] = ['import', 'library-scan', 'tracks-query', 'manual-rescan', 'gbk-fix', 'unknown'];

export type WorkScanLogLevel = 'log' | 'info' | 'debug' | 'warn' | 'error';
export interface WorkScanLog {
  level: WorkScanLogLevel;
  message: string;
}

/** 当前作品的扫描阶段 */
export type WorkScanPhase = 'listing' | 'probing' | 'writing';

export interface WorkScanCurrentItem {
  id: number;
  code: string;
  title: string;
  reason: WorkScanReason;
  startedAt: number;
  phase: WorkScanPhase;
  /** 需要补扫时长的文件总数 / 已结束探测的文件数 */
  filesTotal: number;
  filesDone: number;
  succeeded: number;
  failed: number;
  /** 正在探测的文件（相对作品目录的路径），供管理后台展示 */
  currentFile: string | null;
}

export interface WorkScanPendingItem {
  id: number;
  code: string;
  reason: WorkScanReason;
  queuedAt: number;
}

export interface WorkScanRecentItem {
  id: number;
  code: string;
  title: string;
  reason: WorkScanReason;
  finishedAt: number;
  /** 本次实际探测时长的文件数；0 表示只更新了文件清单/mtime */
  scanned: number;
  succeeded: number;
  failed: number;
  durationMs: number;
  /** 跳过或出错时的说明 */
  note?: string;
}

/** 批量扫描（「扫描作品内文件变化」= 全部作品入队）的进度 */
export interface WorkScanBulkStatus {
  running: boolean;
  total: number;
  /** 已完成的批量作品数（被取消而未扫的不计入） */
  done: number;
  /** 队列中还没扫的批量作品数 */
  remaining: number;
  failed: number;
  cancelled: boolean;
  startedAt: number | null;
}

/** 上一次批量扫描的最终结果（空闲时也给管理后台一个交代） */
export interface WorkScanLastBulk {
  total: number;
  done: number;
  failed: number;
  cancelled: boolean;
  finishedAt: number;
}

export interface WorkScanQueueStatus {
  busy: boolean;
  queueLength: number;
  /** 自服务器启动以来完成扫描的作品数（>0 表示「跑过」，用于区分「从未扫描」与「扫描完成后的空闲」） */
  finishedWorks: number;
  /** 上一次批量扫描结果 */
  lastBulk: WorkScanLastBulk | null;
  current: WorkScanCurrentItem | null;
  pending: WorkScanPendingItem[];
  recent: WorkScanRecentItem[];
  /** 自服务器启动以来的累计值 */
  totals: { processed: number; succeeded: number; failed: number };
  /**
   * 「本次排队」进度：队列由空闲变为非空算一轮，把这一轮里入队的作品全算进去
   * （批量扫描、导入入库、打开作品触发的扫描都会计入）。中途又入队时 total 变大、done 不变。
   */
  round: { total: number; done: number; failed: number };
  /** 批量扫描进度（没有批量任务时为 running=false / total=0） */
  bulk: WorkScanBulkStatus;
  logs: WorkScanLog[];
  settings: { concurrency: number };
}

/** 管理后台事件监听器（由 socket.ts 注入，把日志/结束事件广播给前端） */
export interface WorkScanListener {
  /** 新增一条日志（增量；前端按 append 追加） */
  onLog?: (log: WorkScanLog) => void;
  onFinish?: (message: string) => void;
  onError?: (message: string) => void;
}

interface PendingEntry {
  id: number;
  reason: WorkScanReason;
  queuedAt: number;
}

const pending: PendingEntry[] = [];
const pendingSet = new Set<number>();
let running = false;
let current: WorkScanCurrentItem | null = null;
let recent: WorkScanRecentItem[] = [];
const totals = { processed: 0, succeeded: 0, failed: 0 };
let finishedWorks = 0;
let lastBulk: WorkScanLastBulk | null = null;
let logs: WorkScanLog[] = [];
let listener: WorkScanListener | null = null;

/**
 * 「本次排队」进度：队列由空闲变为非空 → 再次排空算一轮。
 * 与批量扫描无关：导入入库、打开作品、手动重扫产生的零散入队同样计入，
 * 这样进度条在任何入队来源下都会前进（见扫描页的「作品进度」）。
 */
let roundTotal = 0;
let roundDone = 0;
let roundFailed = 0;

/** 当前批量扫描里「还没扫完」的作品 id；空集合表示没有进行中的批量扫描 */
let bulkSet = new Set<number>();
let bulkTotal = 0;
let bulkDone = 0;
let bulkFailed = 0;
let bulkCancelled = false;
let bulkStartedAt: number | null = null;

function normalizeWorkIds(workIds: number | string | Array<number | string>): number[] {
  const list = Array.isArray(workIds) ? workIds : [workIds];
  const ids: number[] = [];
  for (const raw of list) {
    const id = typeof raw === 'string' ? parseInt(raw, 10) : raw;
    if (typeof id === 'number' && Number.isFinite(id) && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

/** 校验来自 IPC / 请求的入队来源，非法值一律记为 unknown */
export function normalizeWorkScanReason(reason: unknown): WorkScanReason {
  return WORK_SCAN_REASONS.includes(reason as WorkScanReason) ? reason as WorkScanReason : 'unknown';
}

function isScannerChildProcess(): boolean {
  return process.env[SCAN_CHILD_ENV] === '1' && typeof process.send === 'function';
}

function log(level: WorkScanLogLevel, message: string): void {
  console[level === 'debug' ? 'log' : level](`[WorkScan] ${message}`);
  const entry: WorkScanLog = { level, message };
  logs.push(entry);
  if (logs.length > MAX_LOGS) {
    logs = logs.slice(-MAX_LOGS);
  }
  // 只发新增的一条：整包快照在长时间扫描 / 慢客户端下会累积大量重复的 socket 数据
  listener?.onLog?.({ ...entry });
}

function pushRecent(record: WorkScanRecentItem): void {
  recent.unshift(record);
  if (recent.length > MAX_RECENT_RECORDS) {
    recent = recent.slice(0, MAX_RECENT_RECORDS);
  }
}

/** 管理后台的扫描日志（副本） */
export function getWorkScanLogs(): WorkScanLog[] {
  return logs.map((item) => ({ ...item }));
}

/** 由 socket.ts 注入：把扫描日志/结束事件转成管理后台的 SCAN_* 事件 */
export function setWorkScanListener(newListener: WorkScanListener | null): void {
  listener = newListener;
}

/**
 * 把作品加入扫描队列（幂等：已在排队或正在扫描的作品不会重复入队）。
 * @param options.priority 用户主动触发（打开作品、手动重扫）时置为 true：插到队首优先扫描
 * @param options.reason   入队来源，用于管理后台展示
 */
export function enqueueWorkScan(
  workIds: number | string | Array<number | string>,
  options: { priority?: boolean; reason?: WorkScanReason } = {},
): void {
  const ids = normalizeWorkIds(workIds);
  if (!ids.length) return;

  const reason = options.reason || 'unknown';
  const idle = !running && pending.length === 0;
  if (idle) {
    // 新一轮排队开始：重置「本次排队」进度
    roundTotal = 0;
    roundDone = 0;
    roundFailed = 0;
  }
  for (const id of ids) {
    if (pendingSet.has(id)) {
      if (options.priority) {
        // 已在排队中：提到队首（正在扫描的那个作品无法中断，只能等它扫完）
        const index = pending.findIndex((item) => item.id === id);
        if (index > 0) {
          const [entry] = pending.splice(index, 1);
          entry.reason = reason;
          pending.unshift(entry);
        }
      }
      continue;
    }
    pendingSet.add(id);
    roundTotal++;
    const entry: PendingEntry = { id, reason, queuedAt: Date.now() };
    if (options.priority) pending.unshift(entry);
    else pending.push(entry);
  }

  if (idle && pending.length > 0) {
    log('info', `扫描队列开始工作，本次共 ${pending.length} 个作品（一次只扫一个作品）`);
  }
  void runQueue();
}

/**
 * 请求扫描作品文件（进程无关的统一入口）：
 * 扫描子进程交给主进程的队列，其余情况直接在本进程排队。
 */
export function requestWorkScan(
  workIds: number | string | Array<number | string>,
  reason: WorkScanReason = 'unknown',
): void {
  const ids = normalizeWorkIds(workIds);
  if (!ids.length) return;

  if (isScannerChildProcess()) {
    process.send?.({ event: WORK_SCAN_NEEDED_EVENT, payload: { workIds: ids, reason } });
    return;
  }

  enqueueWorkScan(ids, { reason });
}

/**
 * 「扫描作品内文件变化」：把库里所有作品依次加入扫描队列（批量）。
 * 与单个作品的扫描是同一条队列、同一套逻辑，只是入队来源不同。
 */
export async function enqueueAllWorksForScan(rootFolders: string[] = []): Promise<{ started: boolean; total: number; message: string }> {
  if (bulkSet.size > 0) {
    return { started: false, total: bulkTotal, message: '作品文件扫描已在运行中，请等待当前扫描结束.' };
  }

  // 只扫描选中的媒体库（空数组 = 全部媒体库）
  const baseQuery = knex('t_work').select('id');
  const works = rootFolders.length ? await baseQuery.whereIn('root_folder', rootFolders) : await baseQuery;
  const ids = works.map((work) => work.id as number);
  const scopeText = rootFolders.length ? `媒体库 ${rootFolders.join('、')}` : '全部媒体库';
  if (!ids.length) {
    return { started: false, total: 0, message: `扫描范围（${scopeText}）内没有作品.` };
  }

  bulkSet = new Set(ids);
  bulkTotal = ids.length;
  bulkDone = 0;
  bulkFailed = 0;
  bulkCancelled = false;
  bulkStartedAt = Date.now();
  log('info', `开始扫描 ${ids.length} 个作品的文件变化（范围：${scopeText}；文件清单/mtime + 音频时长一起处理）`);
  enqueueWorkScan(ids, { reason: 'library-scan' });

  return { started: true, total: ids.length, message: `已开始扫描 ${ids.length} 个作品（后台逐个作品进行）` };
}

/** 队列排空中（含正在扫描的作品） */
export function isWorkScanQueueBusy(): boolean {
  return running || pending.length > 0;
}

/** 是否有进行中的批量扫描 */
export function isBulkWorkScanRunning(): boolean {
  return bulkSet.size > 0;
}

/**
 * 等待队列排空。
 * 供独立运行的扫描进程在退出前调用（fork 子进程的队列为空，会立即返回）。
 */
export async function waitForWorkScanQueueIdle(): Promise<void> {
  while (isWorkScanQueueBusy()) {
    await asleep(IDLE_POLL_INTERVAL_MS);
  }
}

/** 状态快照（管理后台展示用） */
export function getWorkScanQueueStatus(): WorkScanQueueStatus {
  return {
    busy: isWorkScanQueueBusy(),
    queueLength: pending.length,
    finishedWorks,
    lastBulk: lastBulk ? { ...lastBulk } : null,
    current: current ? { ...current } : null,
    pending: pending.map((item) => ({
      id: item.id,
      code: idNumberToCode(item.id),
      reason: item.reason,
      queuedAt: item.queuedAt,
    })),
    recent: recent.map((item) => ({ ...item })),
    totals: { ...totals },
    round: { total: roundTotal, done: roundDone, failed: roundFailed },
    bulk: {
      running: bulkSet.size > 0,
      total: bulkTotal,
      done: bulkDone,
      remaining: bulkSet.size,
      failed: bulkFailed,
      cancelled: bulkCancelled,
      startedAt: bulkStartedAt,
    },
    logs: getWorkScanLogs(),
    settings: { concurrency: Math.max(1, config.workScanConcurrency || 1) },
  };
}

/** 串行消费队列：同一时刻只会有一个作品在扫描 */
async function runQueue(): Promise<void> {
  if (running) return;
  running = true;

  try {
    while (pending.length > 0) {
      const entry = pending.shift() as PendingEntry;
      try {
        await scanOneWork(entry.id, entry.reason);
      } catch (err) {
        finishWorkBookkeeping(entry.id, entry.reason, { title: '', scanned: 0, succeeded: 0, failed: 0 }, `扫描出错：${err.message}`);
        log('error', `[${idNumberToCode(entry.id)}] 扫描作品文件失败：${err.message}`);
        console.error(err.stack);
      }
      // 扫描结束后才允许重新入队（扫描期间重复请求会被合并掉）
      pendingSet.delete(entry.id);
    }
  } finally {
    current = null;
    running = false;
  }
}

/** 扫描单个作品：文件清单 + mtime + 字幕状态 + 音频时长，一次性写回 memo */
async function scanOneWork(workId: number, reason: WorkScanReason): Promise<void> {
  const rjcode = idNumberToCode(workId);

  const work = await knex('t_work')
    .select('id', 'title', 'root_folder', 'dir', 'memo', 'lyric_status')
    .where('id', '=', workId)
    .first();

  if (!work) {
    // 作品在排队期间被删除 / 清理
    finishWorkBookkeeping(workId, reason, { title: '', scanned: 0, succeeded: 0, failed: 0 }, '作品已不存在，跳过');
    return;
  }

  let loc;
  try {
    loc = resolveWork(work);
  } catch (err) {
    log('warn', `[${rjcode}] 找不到媒体库 "${work.root_folder}"，跳过扫描：${err.message}`);
    finishWorkBookkeeping(workId, reason, { title: work.title || '', scanned: 0, succeeded: 0, failed: 0 }, `找不到媒体库 "${work.root_folder}"，跳过`);
    return;
  }

  const startedAt = Date.now();
  current = {
    id: workId,
    code: rjcode,
    title: work.title || '',
    reason,
    startedAt,
    phase: 'listing',
    filesTotal: 0,
    filesDone: 0,
    succeeded: 0,
    failed: 0,
    currentFile: null,
  };

  // 1) 轻量扫描：只判断作品内是否有本地字幕（D4 后 memo 不再存时长）
  const oldMemo = parseWorkMemo(work.memo);
  const { memo } = await scrapeWorkMemoLight(loc);

  // 2) 字幕状态（本地字幕 + 回传歌词文件夹）
  if (await updateWorkScanLyricStatus(workId, !!memo.isContainLyric, !!memo.isContainWritebackLyric)) {
    log('info', `[${rjcode}] 歌词状态发生改变：本地字幕 ${memo.isContainLyric ? '有' : '无'}，回传歌词 ${memo.isContainWritebackLyric ? '有' : '无'}`);
  }

  // 3) memo 收敛为 { isContainLyric, isContainWritebackLyric }（旧 memo 的时长在下一步迁移）
  await setWorkMemo(workId, memo);

  // 4) 同步 t_track：新增（seq = 高水位 +1）/ 删除 / 属性变更；已有 hash 稳定不变
  await syncWorkTracks(workId, loc);

  // 5) D4 迁移：把历史 memo 的时长惰性搬进 t_track（文件未变才采用）
  await migrateDurationsFromMemo(workId, oldMemo);

  // 6) 补齐 t_track 里仍缺时长的音频（新增 / 文件已变更 / 迁移未覆盖的）
  current.phase = 'probing';
  const rows = await getTrackRows(workId);
  const { scanned, succeeded, failed } = await scanWorkDurations(
    loc,
    rows,
    config.workScanConcurrency,
    (progress) => {
      if (!current || current.id !== workId) return;
      current.filesTotal = progress.total;
      current.filesDone = progress.done;
      current.succeeded = progress.succeeded;
      current.failed = progress.failed;
      current.currentFile = progress.currentFile;
    },
  );
  current.phase = 'writing';

  const durationMs = Date.now() - startedAt;
  if (scanned > 0) {
    totals.processed++;
    totals.succeeded += succeeded;
    totals.failed += failed;
    log('info', `[${rjcode}] 扫描完成：探测 ${scanned} 个文件时长，成功 ${succeeded} 个，失败 ${failed} 个，耗时 ${durationMs}ms`);
  } else {
    log('debug', `[${rjcode}] 扫描完成：文件信息已更新，无需补扫时长，耗时 ${durationMs}ms`);
  }

  finishWorkBookkeeping(workId, reason, {
    title: work.title || '',
    scanned,
    succeeded,
    failed,
    durationMs,
  });
}

/** 记录完成情况（最近完成列表 + 批量进度 + 批量结束判定） */
function finishWorkBookkeeping(
  workId: number,
  reason: WorkScanReason,
  result: { title: string; scanned: number; succeeded: number; failed: number; durationMs?: number },
  note?: string,
): void {
  pushRecent({
    id: workId,
    code: idNumberToCode(workId),
    title: result.title,
    reason,
    finishedAt: Date.now(),
    scanned: result.scanned,
    succeeded: result.succeeded,
    failed: result.failed,
    durationMs: result.durationMs || 0,
    note,
  });

  finishedWorks++;

  roundDone++;
  if (result.failed > 0 || note) roundFailed++;

  if (!bulkSet.delete(workId)) return;

  bulkDone++;
  if (result.failed > 0 || note) bulkFailed++;
  if (bulkSet.size === 0) {
    finishBulkScan();
  } else if (bulkDone % 10 === 0) {
    log('info', `批量扫描进度：${bulkDone}/${bulkTotal}（失败 ${bulkFailed} 个）`);
  }
}

/** 批量扫描结束（全部扫完，或被用户取消后最后一个作品扫完） */
function finishBulkScan(): void {
  const cancelled = bulkCancelled;
  const message = `${cancelled ? '扫描已取消' : '扫描完成'}: 共处理 ${bulkDone}/${bulkTotal} 个作品，失败 ${bulkFailed} 个.`;
  if (bulkTotal > 0) {
    lastBulk = {
      total: bulkTotal,
      done: bulkDone,
      failed: bulkFailed,
      cancelled,
      finishedAt: Date.now(),
    };
  }
  bulkSet = new Set<number>();
  bulkTotal = 0;
  bulkDone = 0;
  bulkFailed = 0;
  bulkCancelled = false;
  bulkStartedAt = null;

  // 汇总信息只通过 SCAN_FINISHED 下发一次（与子进程扫描的 LOG.finish 行为保持一致）：
  // 若同时写进日志缓冲，前端日志区会从 SCAN_MAIN_LOGS 和 SCAN_FINISHED 各拿到一条，显示两遍。
  // 服务端控制台仍打一行，方便看日志排查。
  console.log(`[WorkScan] ${message}`);
  listener?.onFinish?.(message);
}

/** 取消批量扫描：把「还没开始扫」的批量作品从队列里摘掉，正在扫的那个扫完即止 */
export function cancelBulkWorkScan(): { cancelled: boolean; removed: number; message: string } {
  if (bulkSet.size === 0) {
    return { cancelled: false, removed: 0, message: '当前没有正在进行的作品文件扫描.' };
  }

  let removed = 0;
  for (let i = pending.length - 1; i >= 0; i--) {
    const entry = pending[i];
    if (!bulkSet.has(entry.id)) continue;
    pending.splice(i, 1);
    pendingSet.delete(entry.id);
    bulkSet.delete(entry.id);
    roundTotal = Math.max(0, roundTotal - 1);   // 这些作品不会再扫，从「本次排队」总数里扣掉
    removed++;
  }

  bulkCancelled = true;
  if (bulkSet.size === 0) {
    // 没有正在扫描的作品：立即结束
    finishBulkScan();
  } else {
    log('warn', `收到取消请求：已移除队列中剩余 ${removed} 个作品，当前作品扫描完成后停止.`);
  }

  return { cancelled: true, removed, message: `已请求取消，从队列移除 ${removed} 个待扫作品.` };
}
