import fs from 'fs';
const fsPromises = fs.promises;
import path from 'path';
import iconv from 'iconv-lite';
import { orderBy } from 'natural-orderby';
import { joinFragments } from '../routes/utils/url';
import { config } from '../config';
import naturalCompare from 'natural-compare-lite';
import crypto from 'crypto';

// 注意 aiff 文件仅能在支持的平台上播放，例如safari浏览器、iOS原生客户端等，即使是apple上的chrome浏览器也无法播放aiff文件
const supportedMediaExtList = ['.mp3', '.ogg', '.opus', '.wav', '.aac', '.flac', '.webm', '.mp4', '.m4a', '.mka', '.aiff', '.avi'];
const supportedSubtitleExtList = ['.lrc', '.srt', '.ass', ".vtt"]; // '.ass' only support show on file list, not for play lyric
const supportedImageExtList = ['.jpg', '.jpeg', '.png', '.webp'];

import LimitPromise from 'limit-promise';
import util from 'util';
import { idNumberToCode } from './idConverter';
import child_process from 'child_process';
const execFile = util.promisify(child_process.execFile);

import { FileSystemProvider, WorkLocation } from './backend/types';
import { getSourceUserAgent } from './backend/sourceUserAgent';
import * as trackStore from '../database/trackStore';

/**
 * 复现改造前 memo / track 的 key 格式：**相对作品目录、无前导斜杠**。
 * 例如 workRelPath='second/RJ123'、fileRelPath='second/RJ123/sub/a.mp3' → 'sub/a.mp3'。
 *
 * 改造前实现为 `file.replace(path.join(dir, '/'), '')`，而 path.join(dir, '/') 归一化后
 * 会**保留尾部斜杠**（'/a/b' → '/a/b/'），因此结果不带前导斜杠。历史 memo 的
 * duration/mtime key 都是这个形态（已核对线上数据库），改错会导致已有音频时长全部失效。
 *
 * 该相对路径同时就是 t_track.rel_path 的形态：t_track 只存「相对作品目录」的路径，
 * 作品目录本身已在 t_work.dir 中，不再重复存一遍。
 */
function toMemoKey(workRelPath: string, fileRelPath: string): string {
  return path.posix.relative(workRelPath, fileRelPath);
}

/** 由 ScanFolder 构造可操作的 WorkLocation */
function scanFolderToLocation(folder: ScanFolder): WorkLocation {
  return {
    provider: folder.provider,
    rootFolderName: folder.rootFolderName,
    workRelPath: folder.relativePath,
    writable: folder.provider.writable,
  };
}

/**
 * 用 ffprobe 读取音频时长。
 * @param source 本地绝对路径，**或** http(s) 直链 URL。ffprobe 原生支持远程输入，
 *               且只拉取解析元信息所需的一小部分数据（见方案 §1.2a）。
 */
async function getAudioFileDuration(source: string) {
  // 网盘直链可能需要特定 UA（例如百度要求 pan.baidu.com），否则会 403 sign error
  const userAgent = getSourceUserAgent(source);
  try {
    // 默认环境中已经安装了ffprobe命令
    const { stdout } = await execFile('ffprobe', [
      "-v",
      "error",
      ...(userAgent ? ["-user_agent", userAgent] : []),
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      source,
    ]);
    const durationSecs = parseFloat(stdout);
    return durationSecs;
  } catch (err) {
    console.error(`get duration failed, source = ${source}${userAgent ? `, user_agent = ${userAgent}` : ''}`, err);
  }
  return NaN;
}

// 是否包含字幕
// @param {WorkLocation} loc 作品位置（本地或远程媒体库）
async function isContainLyric(loc: WorkLocation) {
  console.log("isContainLyric check dir: ", loc.rootFolderName + '/' + loc.workRelPath);
  let lyricFileCount = 0;
  for await (const entry of loc.provider.listRecursive(loc.workRelPath)) {
    const ext = path.extname(entry.name).toLocaleLowerCase();
    if (supportedSubtitleExtList.includes(ext)) {
      lyricFileCount++;
    }
  }
  console.log("isContainLyric check all files lenth = ", lyricFileCount);
  return lyricFileCount > 0;
}

/**
 * 作品的文件信息 memo（t_work.memo 的 JSON 结构）。
 * duration / mtime 的 key 都是「相对作品目录、无前导斜杠」的 POSIX 路径。
 */
export interface WorkMemo {
  /** 音频文件 → 时长（秒） */
  duration: Record<string, number>;
  /** 音频文件 → 最后修改时间（毫秒），用于判断 duration 是否仍然有效 */
  mtime: Record<string, number>;
  /** 作品内是否包含本地字幕 */
  isContainLyric: boolean;
  /**
   * 音频文件 → 在该 mtime（毫秒）版本下 ffprobe 探测失败的登记。
   * 避免每次查询 tracks 都对同一个坏文件重复发起探测；文件被修改（mtime 变化）后登记自动失效。
   */
  durationFail?: Record<string, number>;
}

/** 时长扫描的增量结果；duration / durationFail 中值为 null 表示删除该 key */
export interface DurationScanPatch {
  duration: Record<string, number | null>;
  mtime: Record<string, number>;
  durationFail: Record<string, number | null>;
}

/** 枚举到的音频文件 */
interface WorkAudioFile {
  /** 相对媒体库根的 POSIX 路径，用于访问文件 */
  relPath: string;
  /** memo 的 key：相对作品目录、无前导斜杠 */
  memoKey: string;
  /** 枚举结果自带的 mtime（毫秒）；远程媒体库的列表接口会返回，本地库为 0（需另外 stat） */
  mtimeMs: number;
}

/**
 * 枚举作品内的所有音频文件，以及是否包含本地字幕。
 * 只做一次递归枚举（provider 已应用 excludeFolderGlobs 过滤），不访问具体文件。
 */
async function listWorkAudioFiles(loc: WorkLocation): Promise<{ audioFiles: WorkAudioFile[]; isContainLyric: boolean }> {
  const audioFiles: WorkAudioFile[] = [];
  let isContainLyric = false;

  for await (const entry of loc.provider.listRecursive(loc.workRelPath)) {
    const ext = path.extname(entry.name).toLowerCase();
    if (supportedSubtitleExtList.includes(ext)) {
      isContainLyric = true;
    }
    if (supportedMediaExtList.includes(ext)) {
      audioFiles.push({
        relPath: entry.relPath,
        memoKey: toMemoKey(loc.workRelPath, entry.relPath),
        mtimeMs: entry.mtimeMs > 0 ? Math.round(entry.mtimeMs) : 0,
      });
    }
  }

  return { audioFiles, isContainLyric };
}

/**
 * 读取文件的 mtime（毫秒）。
 * 枚举结果自带 mtime 时直接使用（远程媒体库的列表接口会返回 modified，省掉每个文件一次 stat 请求），
 * 否则回退到 provider.stat()。
 * @returns 文件已不存在时返回 null
 */
async function resolveFileMtimeMs(loc: WorkLocation, file: WorkAudioFile): Promise<number | null> {
  if (file.mtimeMs > 0) return file.mtimeMs;

  const fstat = await loc.provider.stat(file.relPath);
  if (!fstat) {
    // 枚举到却查不到：不作为「文件已删除」处理，直接跳过，避免误清历史时长记录
    return null;
  }
  return Math.round(fstat.mtimeMs);
}

/**
 * 轻量扫描作品 memo：枚举文件、记录 mtime、判断是否包含字幕，**不探测音频时长**。
 *
 * 入库/全量扫描因此不再被 ffprobe 阻塞（远程媒体库尤其明显），时长交给
 * filesystem/durationScanQueue 在后台按作品逐个补扫（见 scanWorkDurations）。
 * 旧 memo 中 mtime 未变（文件未修改）的时长会被保留，其余留空并列入 needsDurationScan。
 *
 * @returns memo，以及「缺少有效时长、需要异步补扫」的文件 memoKey 列表
 */
async function scrapeWorkMemoLight(loc: WorkLocation, oldMemo: Record<string, unknown> | null | undefined): Promise<{ memo: WorkMemo; needsDurationScan: string[] }> {
  const old = oldMemo || {};
  const oldMemoMtime: Record<string, number> = (old.mtime as Record<string, number>) || {};
  const oldMemoDuration: Record<string, number> = (old.duration as Record<string, number>) || {};
  const oldMemoDurationFail: Record<string, number> = (old.durationFail as Record<string, number>) || {};

  const { audioFiles, isContainLyric } = await listWorkAudioFiles(loc);
  const memo: WorkMemo = { duration: {}, mtime: {}, isContainLyric };
  const durationFail: Record<string, number> = {};
  const needsDurationScan: string[] = [];

  const computed = await Promise.all(audioFiles.map(async (file) => {
    const mtimeMs = await resolveFileMtimeMs(loc, file);
    if (mtimeMs === null) return null;

    if (oldMemoDuration[file.memoKey] !== undefined && oldMemoMtime[file.memoKey] === mtimeMs) {
      // 文件未修改：沿用历史时长，无需补扫
      return { memoKey: file.memoKey, mtime: mtimeMs, duration: oldMemoDuration[file.memoKey], failed: false };
    }
    if (oldMemoDurationFail[file.memoKey] === mtimeMs) {
      // 该版本此前探测失败过：保留失败登记，不重复排队
      return { memoKey: file.memoKey, mtime: mtimeMs, duration: undefined, failed: true };
    }
    // 新增文件、文件被修改、或此前没有时长 → 交给异步时长扫描
    return { memoKey: file.memoKey, mtime: mtimeMs, duration: undefined, failed: false };
  }));

  // 按枚举顺序回填：保证 memo 的 key 顺序稳定，不依赖异步完成顺序
  // （改造前依赖 ffprobe 的完成顺序，同一份数据每次序列化结果可能不同）
  for (const item of computed) {
    if (!item) continue;
    memo.mtime[item.memoKey] = item.mtime;
    if (item.duration !== undefined) {
      memo.duration[item.memoKey] = item.duration;
    } else if (item.failed) {
      durationFail[item.memoKey] = item.mtime;
    } else {
      needsDurationScan.push(item.memoKey);
    }
  }
  if (Object.keys(durationFail).length) memo.durationFail = durationFail;

  return { memo, needsDurationScan };
}

/** 时长扫描进度（供管理后台观察） */
export interface DurationScanProgress {
  /** 本次需要探测的文件总数（已有有效时长、或此前探测失败过的文件不计入） */
  total: number;
  /** 已结束探测的文件数 */
  done: number;
  succeeded: number;
  failed: number;
  /** 最近开始探测的文件（相对作品目录的路径），供管理后台显示「正在处理哪个文件」 */
  currentFile: string | null;
}

/**
 * 只补音频时长：对 memo 中缺少有效时长（新增 / 已修改 / 从未扫到）的文件调用 ffprobe。
 *
 * 由 durationScanQueue 逐个作品调用：作品之间严格串行，作品内并发上限为 concurrency。
 * 返回增量 patch，由调用方重新读取最新 memo 后合并写回，避免覆盖并发写入的字段。
 *
 * 分两步：先判断哪些文件需要补扫（只读 mtime，远程库用列表自带的 mtime，很便宜），
 * 再并发探测 —— 这样进度（total/done）从一开始就是准确的。
 */
async function scanWorkDurations(
  loc: WorkLocation,
  memo: WorkMemo,
  concurrency = 1,
  onProgress?: (progress: DurationScanProgress) => void,
): Promise<{ patch: DurationScanPatch; scanned: number; succeeded: number; failed: number }> {
  const { audioFiles } = await listWorkAudioFiles(loc);

  // 第一步：筛选出需要补扫的文件（按枚举顺序，保证 patch 的 key 顺序稳定）
  const targets: Array<{ file: WorkAudioFile; mtimeMs: number }> = [];
  for (const file of audioFiles) {
    const mtimeMs = await resolveFileMtimeMs(loc, file);
    if (mtimeMs === null) continue;

    const knownDuration = memo.duration?.[file.memoKey];
    if (knownDuration !== undefined && memo.mtime?.[file.memoKey] === mtimeMs) {
      continue; // 已有有效时长
    }
    if (knownDuration === undefined && memo.durationFail?.[file.memoKey] === mtimeMs) {
      continue; // 该版本此前探测失败过，不再重试
    }
    targets.push({ file, mtimeMs });
  }

  const progress: DurationScanProgress = { total: targets.length, done: 0, succeeded: 0, failed: 0, currentFile: null };
  onProgress?.({ ...progress });

  const patch: DurationScanPatch = { duration: {}, mtime: {}, durationFail: {} };
  const results: Array<{ memoKey: string; mtime: number; duration?: number } | null> = new Array(targets.length).fill(null);

  // 第二步：并发探测（受 concurrency 限制）
  const limitP = new LimitPromise(Math.max(1, concurrency));
  await Promise.all(targets.map((target, index) => limitP.call(async () => {
    const { file, mtimeMs } = target;
    progress.currentFile = file.memoKey;
    onProgress?.({ ...progress });
    console.log(`[DurationScan] 探测时长: ${file.relPath}, mtime: ${mtimeMs}`);
    const source = await loc.provider.resolveSource(file.relPath);
    const duration = await getAudioFileDuration(source);
    const ok = (!isNaN(duration) && typeof (duration) === 'number');
    results[index] = {
      memoKey: file.memoKey,
      mtime: mtimeMs,
      duration: ok ? duration : undefined,
    };
    progress.done++;
    if (ok) progress.succeeded++;
    else progress.failed++;
    onProgress?.({ ...progress });
  })));

  // 探测结束：清掉「正在处理的文件」
  progress.currentFile = null;
  onProgress?.({ ...progress });

  let succeeded = 0;
  let failed = 0;
  for (const item of results) {
    if (!item) continue;
    patch.mtime[item.memoKey] = item.mtime;
    if (item.duration !== undefined) {
      patch.duration[item.memoKey] = item.duration;
      if (memo.durationFail?.[item.memoKey] !== undefined) {
        patch.durationFail[item.memoKey] = null; // 探测成功，清理旧的失败登记
      }
      succeeded++;
    } else {
      patch.duration[item.memoKey] = null; // 旧时长已过期或探测不到：删除，避免继续展示错误时长
      patch.durationFail[item.memoKey] = item.mtime;
      failed++;
    }
  }

  return { patch, scanned: targets.length, succeeded, failed };
}

/**
 * 把时长扫描的 patch 合并进（重新读取过的）最新 memo，返回新的 memo。
 */
function applyDurationPatch(memo: Record<string, unknown> | null | undefined, patch: DurationScanPatch): WorkMemo {
  const base = memo || {};
  const duration = { ...((base.duration as Record<string, number>) || {}) };
  const mtime = { ...((base.mtime as Record<string, number>) || {}) };
  const durationFail = { ...((base.durationFail as Record<string, number>) || {}) };

  for (const [key, value] of Object.entries(patch.mtime)) mtime[key] = value;
  for (const [key, value] of Object.entries(patch.duration)) {
    if (value === null) delete duration[key];
    else duration[key] = value;
  }
  for (const [key, value] of Object.entries(patch.durationFail)) {
    if (value === null) delete durationFail[key];
    else durationFail[key] = value;
  }

  const merged: WorkMemo = {
    duration,
    mtime,
    isContainLyric: Boolean(memo.isContainLyric),
  };
  if (Object.keys(durationFail).length) merged.durationFail = durationFail;
  return merged;
}

/** tracks 中是否还有音频文件没有时长（用于决定是否需要异步补扫） */
function tracksMissingDuration(tracks: Array<{ ext: string; duration?: number }>): boolean {
  return tracks.some((track) => supportedMediaExtList.includes(track.ext) && track.duration === undefined);
}

/** 文件类型归类；返回 null 表示该文件不纳入 track 索引 */
function classifyWorkFileType(ext: string): 'audio' | 'image' | 'text' | 'unknown' | null {
  if (supportedMediaExtList.includes(ext)) return 'audio';
  if (supportedImageExtList.includes(ext)) return 'image';
  if (supportedSubtitleExtList.includes(ext) || ext === '.txt') return 'text';
  if (ext === '.pdf') return 'unknown';
  return null;
}

interface WorkFileEntry {
  /** 相对作品目录的 POSIX 路径（= t_track.rel_path = 旧 memo / hash 排序用的 key） */
  relPath: string;
  title: string;
  subtitle: string | null;
  ext: string;
  fileType: 'audio' | 'image' | 'text' | 'unknown';
  size: number;
  mtime: number;
}

/**
 * 枚举作品内纳入索引的文件，并按**与旧实现完全一致**的规则排序。
 * 顺序决定首次 seed 时 seq / hash 的分配，必须与改造前逐字节一致。
 */
async function listWorkFileEntries(loc: WorkLocation, statMissing = true): Promise<WorkFileEntry[]> {
  const items: WorkFileEntry[] = [];
  for await (const entry of loc.provider.listRecursive(loc.workRelPath)) {
    const ext = path.extname(entry.name).toLowerCase();
    const fileType = classifyWorkFileType(ext);
    if (!fileType) continue;
    // provider 的 entry.relPath 相对媒体库根；t_track.rel_path 存相对作品目录的路径（去掉 dir 前缀）
    const relPath = toMemoKey(loc.workRelPath, entry.relPath);
    const dirName = path.posix.dirname(relPath);
    // listRecursive 为了枚举性能不附带 size/mtime（本地/远程一致）；这里按需补一次 stat
    let size = entry.size || 0;
    let mtime = entry.mtimeMs || 0;
    if (statMissing && size === 0 && mtime === 0) {
      let st = null;
      try { st = await loc.provider.stat(entry.relPath); } catch { st = null; }
      if (st) { size = st.size || 0; mtime = st.mtimeMs || 0; }
    }
    items.push({
      relPath,
      title: entry.name,
      subtitle: dirName === '.' ? null : dirName,
      ext,
      fileType,
      size,
      mtime,
    });
  }
  return orderBy(items, [(v: WorkFileEntry) => v.subtitle, (v: WorkFileEntry) => v.title, (v: WorkFileEntry) => v.ext]);
}

function toNewTrackRow(e: WorkFileEntry): trackStore.NewTrackRow {
  return { rel_path: e.relPath, ext: e.ext, file_type: e.fileType, size: e.size, mtime: e.mtime };
}

/** 同一作品的 t_track seed/sync 串行化，避免并发重复插入 */
const workTrackLocks = new Map<number, Promise<unknown>>();
function withWorkTrackLock<T>(id: number, fn: () => Promise<T>): Promise<T> {
  const prev = workTrackLocks.get(id) ?? Promise.resolve();
  const run: Promise<T> = prev.then(() => fn(), () => fn());
  workTrackLocks.set(id, run.then((): void => {}).catch((): void => {}));
  return run;
}

/** 请求作品信息时发现 t_track 有增删 → 标记该作品需要后台扫描 */
const workScanNeeded = new Set<number>();
/** 取出并清除「需要扫描」标记（路由在返回作品信息后调用） */
function consumeWorkScanNeeded(id: number): boolean {
  return workScanNeeded.delete(id);
}

/** 首次为该作品注入 t_track：按当前磁盘顺序分配 seq = 0..n-1，复刻既有 hash */
async function seedWorkTracksUnlocked(id: number, loc: WorkLocation): Promise<void> {
  const entries = await listWorkFileEntries(loc);
  await trackStore.allocateAndInsert(id, entries.map(toNewTrackRow));
}

/**
 * 扫描后把磁盘状态同步进 t_track：新增（seq = 高水位 +1）、删除、属性变更。
 * hash/seq 一旦分配就稳定不变；文件内容变化只更新属性并让派生缓存失效。
 */
async function syncWorkTracks(id: number, loc: WorkLocation): Promise<void> {
  await withWorkTrackLock(id, () => syncWorkTracksUnlocked(id, loc, true));
}

/** 返回是否发生了增删（用于决定要不要触发后台扫描）。statMissing=false 时只做增删、不更新已有行属性。 */
async function syncWorkTracksUnlocked(id: number, loc: WorkLocation, statMissing: boolean): Promise<boolean> {
  const entries = await listWorkFileEntries(loc, statMissing);
  const existing = await trackStore.getTrackRows(id);
  if (existing.length === 0) {
    await trackStore.allocateAndInsert(id, entries.map(toNewTrackRow));
    return entries.length > 0;
  }
  const entryByRel = new Map(entries.map((e) => [e.relPath, e]));
  const existingByRel = new Map(existing.map((r) => [r.rel_path, r]));

  const toAdd: trackStore.NewTrackRow[] = [];
  for (const e of entries) {
    if (!existingByRel.has(e.relPath)) toAdd.push(toNewTrackRow(e));
  }
  const toDeleteIds: number[] = [];
  for (const r of existing) {
    if (!entryByRel.has(r.rel_path)) toDeleteIds.push(r.id);
  }
  if (statMissing) {
    for (const e of entries) {
      const r = existingByRel.get(e.relPath);
      if (!r) continue;
      const contentChanged = Number(r.size) !== e.size || Number(r.mtime) !== e.mtime;
      if (contentChanged || r.ext !== e.ext || r.file_type !== e.fileType) {
        await trackStore.updateTrackFileMeta(
          r.id,
          { ext: e.ext, file_type: e.fileType, size: e.size, mtime: e.mtime },
          contentChanged,
        );
      }
    }
  }
  if (toAdd.length > 0) await trackStore.allocateAndInsert(id, toAdd);
  if (toDeleteIds.length > 0) await trackStore.deleteTrackRows(toDeleteIds);
  return toAdd.length > 0 || toDeleteIds.length > 0;
}

/**
 * 返回作品的 track 列表（按 seq 升序）。
 * 身份/属性来源改为 t_track：读取表；表为空时用当前磁盘顺序惰性 seed（复刻既有 hash）。
 */
const getTrackList = async function (
  id: number,
  loc: WorkLocation,
  readMemo: { duration?: Record<string, number> } | null | undefined,
  options?: { sync?: boolean },
) {
  try {
    let rows = await trackStore.getTrackRows(id);
    if (rows.length === 0 && loc) {
      await withWorkTrackLock(id, async () => {
        const current = await trackStore.getTrackRows(id);
        if (current.length === 0) await seedWorkTracksUnlocked(id, loc);
      });
      rows = await trackStore.getTrackRows(id);
    } else if (loc && options && options.sync) {
      // 轻量同步：只按 rel_path 增删（不 stat、不更新已有行），发现变化则标记该作品需要后台扫描。
      // 让「请求作品信息发现有 track 没录入」自动触发扫描，同时不拖慢 stream/download 等热路径。
      const changed = await withWorkTrackLock(id, () => syncWorkTracksUnlocked(id, loc, false));
      if (changed) workScanNeeded.add(Number(id));
      rows = await trackStore.getTrackRows(id);
    }

    const durationMemo = readMemo?.duration ?? { /* fallback */ };
    return rows.map((row) => {
      // t_track.rel_path 已是相对作品目录的路径，与旧 memo 的 key 同形
      const memoKey = row.rel_path;
      const dirName = path.posix.dirname(memoKey);
      const track: TrackItem = {
        title: path.posix.basename(row.rel_path),
        subtitle: dirName === '.' ? null : dirName,
        hash: trackStore.makeTrackHash(id, Number(row.seq)),
        seq: Number(row.seq),
        relPath: row.rel_path,
        ext: row.ext,
        duration: undefined,
      };
      if (supportedMediaExtList.includes(track.ext) && durationMemo[memoKey] !== undefined) {
        track.duration = durationMemo[memoKey];
      }
      return track;
    });
  } catch (err) {
    console.log('getTrackList error = ', err);
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`Failed to get tracklist from disk: ${err}`);
  }
};

/**
 * 兼容入口：路由拿到的 hash 形如 "{workId}/{seq}" 或纯 seq；按 (work_id, seq) 精确查找。
 * 不再使用数组下标，避免删除文件后 seq 出现空隙导致错位。
 */
function getTrackBySeq<T extends { seq?: number }>(tracks: T[], seqOrHash: string | number): T | undefined {
  const raw = String(seqOrHash ?? '');
  const seqPart = raw.includes('/') ? raw.split('/').pop() : raw;
  const seq = Number(seqPart);
  if (!Number.isFinite(seq)) return undefined;
  return tracks.find((t) => Number(t.seq) === seq);
}


// 切分文件夹路径，"a/b/c\d\f" => ["a", "b", "c", "d", "f"]
function splitPathFolders(path: string) {
  return path ? path.split(/\/|\\/) : [];
}

/**
 * 转换成树状结构
 * @param {Array} tracks 
 * @param {String} workTitle 
 */
const toTree = (tracks: Array<{ title: string; subtitle: string | null; hash: string; ext: string; duration?: number }>, workTitle: string, workDir: string, rootFolderName: string) => {
  const tree: TreeNode[] = [];

  // 插入文件夹
  tracks.forEach((track: TrackItem) => {
    let fatherFolder = tree;
    const folderList = splitPathFolders(track.subtitle);
    folderList.forEach((folderName: string) => {
      const index = fatherFolder.findIndex(item => item.type === 'folder' && item.title === folderName);
      if (index === -1) {
        fatherFolder.push({
          type: 'folder',
          title: folderName,
          children: []
        });
      }
      fatherFolder = fatherFolder.find(item => item.type === 'folder' && item.title === folderName).children;
    });
  });

  // 插入文件
  tracks.forEach((track: TrackItem) => {
    let fatherFolder = tree;
    const folderList = splitPathFolders(track.subtitle);
    folderList.forEach((folderName: string) => {
      fatherFolder = fatherFolder.find(item => item.type === 'folder' && item.title === folderName).children;
    });

    // Path controlled by config.offloadMedia, config.offloadStreamPath and config.offloadDownloadPath
    // If config.offloadMedia is enabled, by default, the paths are:
    // /media/stream/VoiceWork/RJ123456/subdirs/track.mp3
    // /media/download//VoiceWork/RJ123456/subdirs/track.mp3
    //
    // If the folder is deeper:
    // /media/stream/VoiceWork/second/RJ123456/subdirs/track.mp3
    // /media/download/VoiceWork/second/RJ123456/subdirs/track.mp3
    let offloadStreamUrl = joinFragments(config.offloadStreamPath, rootFolderName, workDir, track.subtitle || '', track.title);
    let offloadDownloadUrl = joinFragments(config.offloadDownloadPath, rootFolderName, workDir, track.subtitle || '', track.title);
    if (process.platform === 'win32') {
      offloadStreamUrl = offloadStreamUrl.replace(/\\/g, '/');
      offloadDownloadUrl = offloadDownloadUrl.replace(/\\/g, '/');
    }
  
    const textBaseUrl = '/api/media/stream/';
    const mediaStreamBaseUrl = '/api/media/stream/';
    const mediaDownloadBaseUrl = '/api/media/download/';
    const textStreamBaseUrl = textBaseUrl + track.hash;    // Handle charset detection internally with jschardet
    const textDownloadBaseUrl = config.offloadMedia ? offloadDownloadUrl : mediaDownloadBaseUrl + track.hash;
    const mediaStreamUrl = config.offloadMedia ? offloadStreamUrl : mediaStreamBaseUrl + track.hash;
    const mediaDownloadUrl = config.offloadMedia ? offloadDownloadUrl : mediaDownloadBaseUrl + track.hash;

    if (track.ext === '.txt' || track.ext === '.lrc' || track.ext === '.srt' || track.ext === '.ass' || track.ext === '.vtt') {
      fatherFolder.push({
        type: 'text',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        workTitle,
        mediaStreamUrl: textStreamBaseUrl,
        mediaDownloadUrl: textDownloadBaseUrl
      });
    } else if (track.ext === '.jpg' || track.ext === '.jpeg' || track.ext === '.png' || track.ext === '.webp' ) {
      fatherFolder.push({
        type: 'image',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        workTitle,
        mediaStreamUrl,
        mediaDownloadUrl
      });
    } else if (track.ext === '.pdf') {
      fatherFolder.push({
        type: 'other',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        workTitle,
        mediaStreamUrl,
        mediaDownloadUrl
      });
    } else {
      fatherFolder.push({
        type: 'audio',
        hash: track.hash,
        title: track.title,
        subtitle: track.subtitle,
        duration: track.duration,
        workTitle,
        mediaStreamUrl,
        mediaDownloadUrl
      });
    }
  });

  return tree;
};

// 将全角数字转换为半角数字
function fullWidthToHalfWidth(str: string) {
  return str.replace(/[\uFF10-\uFF19]/g, (char: string) =>
      String.fromCharCode(char.charCodeAt(0) - 0xfee0)
  );
}

// 对toTree返回的树形结构中的文件、文件夹进行自然排序，保持文件夹在前面，文件在后的顺序。
// 原地修改
// 解决类似 audio_1、audio_2、audio_11 的自然排序问题，
//   默认排序成：audio_1、audio_11、audio_2
//   使其变成：audio_1、audio_2、audio_11
function naturalSortTree(tree: Array<{ type: string; title: string; children?: TreeNode[] }>) {
  const folders = tree.filter((item) => item.type === 'folder');
  const files = tree.filter((item) => item.type !== 'folder');

  function naturalSortItem(itemA: { title: string }, itemB: { title: string }) {
    return naturalCompare(fullWidthToHalfWidth(itemA.title), fullWidthToHalfWidth(itemB.title));
  }

  folders.sort(naturalSortItem);
  files.sort(naturalSortItem);

  // 递归处理自文件夹
  folders.forEach((item) => naturalSortTree(item.children!));

  tree.splice(0, tree.length, ...folders, ...files);
}

// 根据toTree的返回结构，找到其中音频数量最多的文件夹
// tree: object returned from toTree
// importantOption: 'off', 'time:mp3,wav,mp4', 'count:mp3,wav,mp4,flac'
// memo: { duration: {"path/a.mp3": 34, "path_another/b.mp3": 10.3 }} // seconds of each path file
// return pathArr
function getMaxAudioFileFolderForExtensions(tree: TreeNode[], importantOption: string) {

  if (importantOption == 'off') {
    // option is off, just return empty
    return [];
  }

  const arr = importantOption.split(':', 2);
  if (arr.length != 2) {
    console.error("重要文件夹配置项无效，配置不全：", importantOption);
    return [];
  }

  const mode = arr[0]; // time or count
  if (!['time', 'count'].includes(mode)) {
    console.error("重要文件夹配置项模式异常：", importantOption);
    return [];
  }

  let fileRegex = null;
  try {
    fileRegex = RegExp(arr[1], 'i'); // 忽略大小写
  } catch(e) {
    console.error("重要文件夹配置正则匹配创建失败，", importantOption, e);
    return [];
  }
  const keyMetric = (fileItem: { subtitle: string | null; title: string; duration?: number }) => { // 计算文件权重
    // 路径匹配时，保证被测试路径统一用 /
    if (fileRegex.test(path.join(fileItem.subtitle || "", fileItem.title).replaceAll('\\', '/'))) {
      if (mode == 'count') return 1;
      else if (mode == 'time') {
        return fileItem.duration || 1;
      }
    }
    return 0;
  };

  const [pathArr] = getMaxAudioFileFolder(tree, keyMetric);

  return pathArr;
}

// 找到以一个extension结尾的文件数量最多的文件夹，返回path路径，如果没有对应文件，则返回null
// keyMetric，传入文件的路径，包含上层文件夹，到作品根目录
// return newMaxPathArr, count
function getMaxAudioFileFolder(tree: TreeNode[], keyMetric: (item: { subtitle?: string | null; title: string; duration?: number }) => number): [string[], number] {
  let returnPathArr: string[] = [];

  let localMetric = 0;
  for (const item of tree.filter((item) => item.type != 'folder')) {
    localMetric += keyMetric(item);
  }

  let maxCount = localMetric;
  for (const subFolderTree of tree.filter((item) => item.type == 'folder')) {
    if (!subFolderTree.children) break;
    const [subTreePathArr, subCount] = getMaxAudioFileFolder(subFolderTree.children, keyMetric);
    if (subCount > maxCount) {
      returnPathArr = [subFolderTree.title, ...subTreePathArr];
      maxCount = subCount;
    }
  }
  return [returnPathArr, maxCount];
}

// 给toTree返回的数据，设置关键文件夹路径标识，
// 如果是关键文件夹，就加上important key = true，
// 用于快速展示音频数量最多的文件夹属性。
function assignImportantPathFlag(tree: TreeNode[], importantPathArr: string[]) {
  if (importantPathArr.length <= 0) return;
  for (const subTree of tree.filter((item) => item.type == 'folder')) {
    if (subTree.title == importantPathArr[0]) {
      subTree.important = true;
      assignImportantPathFlag(subTree.children, importantPathArr.slice(1));
    }
  }
}

// 修复rawCode，正确番号应该是8或6位，有的时候番号出现7位，尝试修复这些位数不对的番号
const fixRegex = /^([a-zA-Z]{2})(\d*)$/;
function tryNormalizeCode(rawCode: string) {
  const result = fixRegex.exec(rawCode);
  if (!result) throw new Error(`${rawCode} is not a valide code for dlsite`);

  let type = result[1];
  let digits = result[2];
  if (digits.length < 6) {
    while(digits.length < 6) { digits = "0".concat(digits); }
  } else if (6 < digits.length && digits.length < 8) {
    while(digits.length < 8) { digits = "0".concat(digits); }
  }
  const returnCode = `${type}${digits}`;
  console.log("normalize ", rawCode, " to ", returnCode);
  return returnCode;
}

/**
 * 返回一个成员为指定根文件夹下所有包含 RJ 号的音声文件夹对象的数组，
 * CC开头的是自定义作品，默认支持8位数字，
 * 音声文件夹对象 { relativePath: '相对路径', rootFolderName: '根文件夹别名', id: '音声ID' }
 * @param {Object} rootFolder 根文件夹对象 { name: '别名', path: '绝对路径' }
 */
const codeRegex = /((RJ|BJ|VJ|CC)\d+)/i;
function isWorkFolderName(folderName: string) {
  return codeRegex.test(folderName);
}
function matchWorkCode(folderName: string) {
  const match = folderName.match(codeRegex);
  return match ? match[1].toUpperCase() : null;
}
// 结合 isWorkFolderName和matchWorkCode对一个连续的路径进行匹配，返回第一个匹配到的RJ号或CC号
function tryMatchWorkCodeFromTopPath(relativePath: string) {
  const parts = relativePath.split('/');
  for (const part of parts) {
    if (isWorkFolderName(part)) {
      const code = matchWorkCode(part);
      const codeIndex = parts.indexOf(part);
      const codeFolderPath = parts.slice(0, codeIndex + 1).join('/');
      return { code, codeFolderPath };
    }
  }
  return null;
}

export interface ScanFolder {
  /** 该作品所属的媒体库后端（本地或远程） */
  provider: FileSystemProvider;
  /** 相对媒体库根的 POSIX 路径，例如 "second/RJ123456" */
  relativePath: string;
  rootFolderName: string;
  code: string;
}
/** Tree node used by toTree */
interface TreeNode {
  type: 'folder' | 'text' | 'image' | 'other' | 'audio';
  title: string;
  subtitle?: string | null;
  hash?: string;
  duration?: number;
  workTitle?: string;
  mediaStreamUrl?: string;
  mediaDownloadUrl?: string;
  children?: TreeNode[];
  important?: boolean;
}

/** Input track item for toTree */
interface TrackItem {
  title: string;
  subtitle: string | null;
  hash: string;
  /** t_track.seq：作品内稳定序号，路由按它精确查找 */
  seq: number;
  /** 相对作品目录的路径（= t_track.rel_path） */
  relPath: string;
  ext: string;
  duration?: number;
}
async function* getFolderList(provider: FileSystemProvider, current = '', depth = 0): AsyncGenerator<ScanFolder> {
  // 浅层遍历（本地/远程差异由 provider 负责）
  const entries = await provider.list(current);

  for (const entry of entries) {
    if (!entry.isDir) continue;

    if (isWorkFolderName(entry.name)) { // 检查文件夹名称中是否含有RJ号
      // Found a work folder, don't go any deeper.
      yield {
        provider,
        relativePath: entry.relPath,
        rootFolderName: provider.name,
        code: tryNormalizeCode(matchWorkCode(entry.name).toUpperCase())
      };
    } else if (depth + 1 < config.scannerMaxRecursionDepth) {
      // 若文件夹名称中不含有RJ号，就进入该文件夹内部
      // Found a folder that's not a work folder, go inside if allowed.
      yield* getFolderList(provider, entry.relPath, depth + 1);
    }
  }
}

/**
 * Deletes a work's cover image from disk.
 * @param {String} rjcode Work RJ code (only the 6 digits, zero-padded).
 */
function deleteCoverImageFromDisk(rjcode: string) {
  const types = ['main', 'sam', '240x240', '360x360'];
  types.forEach(type => {
    // force: true 表示文件不存在时静默忽略，避免对未保存过该尺寸封面的作品抛 ENOENT
    fs.rmSync(path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`), { force: true });
  });
}

/**
 * Saves cover image to disk.
 * @param {ReadableStream} stream Image data stream.
 * @param {String} rjcode Work RJ code (only the 6 digits, zero-padded).
 * @param {String} types img type: ('main', 'sam', 'sam@2x', 'sam@3x', '240x240', '360x360').
 */
const saveCoverImageToDisk = (buffer: Buffer, rjcode: string, type: string) => new Promise<void>((resolve, reject) => {
  // TODO: don't assume image is a jpg?
  try {
    // 确保目录存在
    if (!fs.existsSync(config.coverFolderDir)) {
      fs.mkdirSync(config.coverFolderDir, { recursive: true });
    }
    
    const filePath = path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`);
    fs.writeFile(filePath, buffer, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  } catch (err) {
    reject(err);
  }
});

// workDir the directory to be fixed
async function fixGBKShiftJISEncodingBug(workDir: string) {
  // console.log("fix gbk shift-jis encoding bug dir: ", workDir)
  const subItems = await fsPromises.readdir(workDir);
  for (let item of subItems) {
    const absItem = path.join(workDir, item);
    const stat = fs.lstatSync(absItem);

    if (stat.isDirectory()) {
      await fixGBKShiftJISEncodingBug(absItem);
    }

    // fix name
    const buf = iconv.encode(item, 'gbk');
    const newName = iconv.decode(buf, 'shift-jis');
    await fsPromises.rename(absItem, path.join(workDir, newName));
  }
}


function editDistance(s1: string, s2: string) {
  s1 = s1.toLowerCase();
  s2 = s2.toLowerCase();

  var costs = [];
  for (var i = 0; i <= s1.length; i++) {
    var lastValue = i;
    for (var j = 0; j <= s2.length; j++) {
      if (i == 0)
        costs[j] = j;
      else {
        if (j > 0) {
          var newValue = costs[j - 1];
          if (s1.charAt(i - 1) != s2.charAt(j - 1))
            newValue = Math.min(Math.min(newValue, lastValue),
              costs[j]) + 1;
          costs[j - 1] = lastValue;
          lastValue = newValue;
        }
      }
    }
    if (i > 0)
      costs[s2.length] = lastValue;
  }
  return costs[s2.length];
}

// return [similarity in 0.0~1.0, editDistance]
function similarity(s1: string, s2: string): [number, number] {
  let longer = s1;
  let shorter = s2;
  if (s1.length < s2.length) {
    longer = s2;
    shorter = s1;
  }
  const longerLength = longer.length;
  if (longerLength == 0) {
    return [1.0, 0];
  }

  const ed = editDistance(longer, shorter);
  return [(longerLength - ed) / parseFloat(String(longerLength)), ed];
}

function bidirectionSimilarity(s1: string, s2: string) {
  let longer = s1;
  let shorter = s2;
  if (s1.length < s2.length) {
    longer = s2;
    shorter = s1;
  }
  const longerLength = longer.length;
  const shorterLength = shorter.length;

  if (longerLength == 0) {
    return 1.0;
  }

  const buf = Array(longerLength).fill(0);
  for (let i = 0; i < shorterLength; ++i) {
    if (longer[i] == shorter[i]) buf[i]++;
    if (longer[longerLength - i - 1] == shorter[shorterLength - i - 1]) buf[longerLength - i]++;
  }

  const samePortion = buf.reduce((acc, x) => acc + (x == 0 ? 0 : 1), 0);
  const value =  samePortion / shorterLength;
  return value;
}

// return match level
// audioName: 无扩展明的音频文件名
// lyricName: 无扩展明的歌词文件名
// return -1 表示肯定不匹配
function audioLyricMatchLevel(audioName: string, lyricName: string) {
  if (audioName === lyricName) return 0; // 完全相等
  else if (audioName.includes(lyricName)) return 1;

  // 针对SEなし SEなし 这类文件名进行处理
  const opposition = /(あり|なし)/g, oppositionPlaceholder = "<o><p><o>";
  if (audioName.replace(opposition, oppositionPlaceholder) === lyricName.replace(opposition, oppositionPlaceholder)) {
    return 1;
  }

  // 去掉文件名中所有的数字后，检查字符串是否一致，
  // 如果一致，说明两个文件名只有数字不同，不进行任何相似度判断
  // 直接判定为不同的两个文件
  const digitDetector = /\d/g;
  if (digitDetector.test(audioName) && digitDetector.test(lyricName) && audioName.replace(digitDetector, "") === lyricName.replace(digitDetector, "")) {
    return -1;
  }

  const [sim, ed] = similarity(audioName, lyricName);
  if (audioName.length == lyricName.length && ed <= 2) {
    // 如果两个字符串长度一样，编辑距离相差小于2，则认为两者是仅序号不同的文件，将其判定为不匹配的音频和字幕
    return -1;
  }

  // 相似度判断
  if (sim > 0.8) return 2;
  else if (bidirectionSimilarity(audioName, lyricName) > 0.9) return 3;

  return -1;
}

// 数据库中的json数据，在sqlite、mysql中处理不一致，
// sqlite返回的是json字符串，mysql返回结果则是parse号的js object，
// 这里统一处理，如果是字符串，则parse成object，否则直接返回
function ensureIsJsonObject(stringOrObject: unknown): Record<string, unknown> {
  if (typeof(stringOrObject) === "string") {
    return JSON.parse(stringOrObject);
  }
  return stringOrObject as Record<string, unknown>;
}

/**
 * 解析 t_work.memo，保证拿到对象。
 *
 * 为什么不能直接用 ensureIsJsonObject：memo 列是可空的，而入库（insertWorkMetadata）从不写 memo，
 * 所以**新服务器上刚入库的作品 memo 全是 NULL**；ensureIsJsonObject 对 NULL 只是原样返回
 * （类型断言骗过了 TS），紧接着读 memo.mtime / memo.duration 就会抛
 * `Cannot read properties of null (reading 'mtime')`。memo 一律走这里。
 */
function parseWorkMemo(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  const parsed = ensureIsJsonObject(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function formatSeconds(seconds: number, showMillis = false) {
  const hours = Math.floor(seconds / 3600);
  const h = `${hours}`;
  const m = `${Math.floor(seconds / 60) % 60}`.padStart(2, "0");
  const s = `${Math.floor(seconds) % 60}`.padStart(2, "0");

  let ms = Math.floor(seconds * 1000) % 1000;
  let mss = showMillis ? "." + `${ms}`.padStart(3, "0") : "";

  return hours === 0
    ? m + ":" + s + mss
    : h + ":" + m + ":" + s + mss;
}

// type: 'main', 'sam', '240x240', '360x360'
// currentUsing: 用以区分原始图像和现在正在使用的图像，用户自定义封面图像后，可以通过currentUsing=false来获取原本的封面图像，方便恢复
function getCoverPath(workId: number | string, type: string, currentUsing=true) {
  const rjcode = idNumberToCode(workId);
  const usingTag = currentUsing ? "" : "_origin";
  return path.join(config.coverFolderDir, `${rjcode}_img_${type}${usingTag}.jpg`);
}

// return false if mkdir failed
// if already exists, just return true
// if mkdir success, return true
function ensureDir(dirPath: string) {
  if (!fs.existsSync(dirPath)) {
    try {
      fs.mkdirSync(dirPath, { recursive: true });
    } catch(err) {
      console.error("ensureDir failed: ", err);
      return false;
    }
  }
  return true;
}

function genUniqueRandomName() {
  return `${crypto.randomBytes(6).toString('hex')}_${Date.now()}`;
}

function parseSafeInt(strOrAnyThing: string, defaultValue=0) {
  if (typeof(strOrAnyThing) !== 'string') {
    return defaultValue;
  }

  try {
    return parseInt(strOrAnyThing);
  } catch {
    return defaultValue;
  }
}

// async sleep ms
async function asleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 将字节数转换为易读的格式 (KB, MB, GB, TB, PB)
 * @param {number} bytes - 字节数
 * @param {number} decimals - 小数点后位数，默认2位
 * @returns {string} 格式化后的字符串
 */
function formatBytes(bytes: number, decimals = 0) {
  if (bytes === 0) return '0 Bytes';
  
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  
  return parseFloat((bytes / Math.pow(k, i)).toFixed(decimals)) + ' ' + sizes[i];
}

export {
  isContainLyric,
  getAudioFileDuration,
  getTrackList,
  syncWorkTracks,
  consumeWorkScanNeeded,
  getTrackBySeq,
  toTree,
  naturalSortTree,
  getFolderList,
  deleteCoverImageFromDisk,
  saveCoverImageToDisk,
  scrapeWorkMemoLight,
  scanWorkDurations,
  applyDurationPatch,
  tracksMissingDuration,
  fixGBKShiftJISEncodingBug,
  supportedMediaExtList,
  audioLyricMatchLevel,
  ensureIsJsonObject,
  parseWorkMemo,
  formatSeconds,
  getCoverPath,
  getMaxAudioFileFolderForExtensions,
  assignImportantPathFlag,
  genUniqueRandomName,
  ensureDir,
  parseSafeInt,
  asleep,
  formatBytes,
  isWorkFolderName,
  matchWorkCode,
  tryMatchWorkCodeFromTopPath,
  scanFolderToLocation,
};