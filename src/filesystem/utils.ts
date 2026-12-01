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
import {
  allocateAndInsert, deleteTrackRows, getTrackRows, makeTrackHash,
  NewTrackRow, TrackRow, updateTrackDuration, updateTrackFileMeta,
} from '../database/trackStore';
import { deleteTrackCacheFiles } from './audioCache';
import { KIKOETA_LYRIC_FOLDER, KIKOETA_LYRIC_SUFFIX } from './kikoetaLyrics';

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
    if (!supportedSubtitleExtList.includes(ext)) continue;
    // Kikoeta 回写的 AI 歌词不算本地字幕，歌词状态由回写接口单独标记为 ai
    if (entry.name.toLocaleLowerCase().endsWith(KIKOETA_LYRIC_SUFFIX)) continue;
    lyricFileCount++;
  }
  console.log("isContainLyric check all files lenth = ", lyricFileCount);
  return lyricFileCount > 0;
}

/**
 * 作品根目录下是否存在回写歌词文件夹 `kikoeta.lrc`。
 * 「回传歌词」标签只看文件夹是否存在（空文件夹也算），与本地字幕相互独立。
 */
async function isContainWritebackLyric(loc: WorkLocation) {
  const entries = await loc.provider.list(loc.workRelPath);
  return entries.some((entry) => entry.isDir && entry.name.toLowerCase() === KIKOETA_LYRIC_FOLDER);
}

/**
 * 作品的文件信息 memo（t_work.memo 的 JSON 结构）。
 *
 * D4 之后 memo **只保留字幕相关标记**（isContainLyric / isContainWritebackLyric）：
 * 音频时长与探测状态都迁进了 t_track
 * （duration / duration_probe_mtime），文件 mtime 也以 t_track.mtime 为准。
 * 这里保留 duration / mtime / durationFail 的可选字段，仅用于兼容历史 memo，
 * 首次访问时惰性迁移进 t_track（见 migrateDurationsFromMemo）。
 */
export interface WorkMemo {
  /** 作品内是否包含本地字幕 */
  isContainLyric?: boolean;
  /** 作品根目录下是否存在 `kikoeta.lrc` 回写歌词文件夹 */
  isContainWritebackLyric?: boolean;
  /** @deprecated 历史 memo 的音频时长；迁移进 t_track 后不再写入 */
  duration?: Record<string, number>;
  /** @deprecated 历史 memo 的音频 mtime，迁移时的有效性判断用 */
  mtime?: Record<string, number>;
  /** @deprecated 历史 memo 的探测失败登记，迁移后不再写入 */
  durationFail?: Record<string, number>;
}


/**
 * 轻量扫描作品 memo：判断作品内是否包含本地字幕、根目录是否有 `kikoeta.lrc`
 * 回写歌词文件夹（D4 后 memo 不再存音频时长）。
 * 文件属性与时长都在 t_track，由 syncWorkTracks / scanWorkDurations 维护。
 */
async function scrapeWorkMemoLight(loc: WorkLocation): Promise<{ memo: WorkMemo }> {
  return {
    memo: {
      isContainLyric: await isContainLyric(loc),
      isContainWritebackLyric: await isContainWritebackLyric(loc),
    },
  };
}

/**
 * D4 迁移：把历史 memo 中的音频时长惰性搬进 t_track。
 *
 * 只在 memo 记录的 mtime 与 t_track.mtime 一致（文件未变）时采用，避免迁移过期时长；
 * 只填 t_track.duration 为空的行，已有值不覆盖。返回迁移条数。
 */
async function migrateDurationsFromMemo(workId: number, oldMemo: Record<string, unknown> | null | undefined): Promise<number> {
  const memoMtime = (oldMemo && (oldMemo.mtime as Record<string, number>)) || {};
  const memoDuration = (oldMemo && (oldMemo.duration as Record<string, number>)) || {};
  if (Object.keys(memoDuration).length === 0) return 0;

  const rows = await getTrackRows(workId);
  let migrated = 0;
  for (const row of rows) {
    if (row.duration !== null && row.duration !== undefined) continue;
    if (!supportedMediaExtList.includes(row.ext)) continue;
    // memo 的 key 与 t_track.rel_path 同形（都相对作品目录）
    const duration = memoDuration[row.rel_path];
    if (duration === undefined) continue;
    const mtime = Math.round(Number(row.mtime));
    if (Number(memoMtime[row.rel_path]) !== mtime) continue;
    await updateTrackDuration(row.id, Number(duration), mtime);
    migrated++;
  }
  return migrated;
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
 * 对 t_track 中「缺有效时长」的音频行跑 ffprobe，并把结果写回 t_track（D4：时长以 t_track 为准）。
 *
 * 由 workScanQueue 逐个作品调用：作品之间严格串行，作品内并发上限为 concurrency。
 * 探测失败时 duration 保持 null、duration_probe_mtime 记录当前 mtime，表示「该版本已尝试过」；
 * 文件被修改（mtime 变化）后才会自动重试。
 */
async function scanWorkDurations(
  loc: WorkLocation,
  rows: TrackRow[],
  concurrency = 1,
  onProgress?: (progress: DurationScanProgress) => void,
): Promise<{ scanned: number; succeeded: number; failed: number }> {
  // 第一步：筛选需要补扫的行（按 seq 顺序，进度稳定）
  const targets: TrackRow[] = [];
  for (const row of rows) {
    if (!supportedMediaExtList.includes(row.ext)) continue;
    if (row.duration !== null && row.duration !== undefined) continue; // 已有有效时长
    if (Number(row.duration_probe_mtime) === Math.round(Number(row.mtime))) continue; // 该版本已探测失败过
    targets.push(row);
  }

  const progress: DurationScanProgress = { total: targets.length, done: 0, succeeded: 0, failed: 0, currentFile: null };
  onProgress?.({ ...progress });

  const results: Array<{ id: number; mtime: number; duration?: number } | null> = new Array(targets.length).fill(null);

  // 第二步：并发探测（受 concurrency 限制）
  const limitP = new LimitPromise(Math.max(1, concurrency));
  await Promise.all(targets.map((row, index) => limitP.call(async () => {
    const mtime = Math.round(Number(row.mtime));
    progress.currentFile = row.rel_path;
    onProgress?.({ ...progress });
    console.log(`[DurationScan] 探测时长: ${row.rel_path}, mtime: ${mtime}`);
    let duration: number | undefined;
    try {
      // t_track.rel_path 相对作品目录；provider 需要相对媒体库根的路径
      const source = await loc.provider.resolveSource(path.posix.join(loc.workRelPath, row.rel_path));
      const probed = await getAudioFileDuration(source);
      if (!isNaN(probed) && typeof probed === 'number') duration = probed;
    } catch (err) {
      console.error(`[DurationScan] 探测失败: ${row.rel_path}`, err);
    }
    results[index] = { id: row.id, mtime, duration };
    progress.done++;
    if (duration !== undefined) progress.succeeded++;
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
    if (item.duration !== undefined) {
      await updateTrackDuration(item.id, item.duration, item.mtime);
      succeeded++;
    } else {
      // 探测失败：duration 保持空，仅登记该 mtime 已尝试过
      await updateTrackDuration(item.id, null, item.mtime);
      failed++;
    }
  }

  return { scanned: targets.length, succeeded, failed };
}

/** getTrackList 结果中是否还有音频文件没有时长（用于决定是否需要异步补扫） */
function tracksMissingDuration(tracks: Array<{ ext: string; duration?: number }>): boolean {
  return tracks.some((track) => supportedMediaExtList.includes(track.ext) && track.duration === undefined);
}

/** t_track 行中是否还有音频缺有效时长（用于决定是否需要异步补扫） */
function rowsMissingDuration(rows: TrackRow[]): boolean {
  return rows.some((row) => supportedMediaExtList.includes(row.ext) && (row.duration === null || row.duration === undefined));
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
    // mtime 统一取整（毫秒）：与旧 memo.mtime 的口径一致，避免浮点误差导致误判「文件已变」
    let mtime = entry.mtimeMs > 0 ? Math.round(entry.mtimeMs) : 0;
    if (statMissing && size === 0 && mtime === 0) {
      try {
        const st = await loc.provider.stat(entry.relPath);
        if (st) { size = st.size || 0; mtime = st.mtimeMs > 0 ? Math.round(st.mtimeMs) : 0; }
      } catch { /* ignore */ }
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

function toNewTrackRow(e: WorkFileEntry): NewTrackRow {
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
  await allocateAndInsert(id, entries.map(toNewTrackRow));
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
  const existing = await getTrackRows(id);
  if (existing.length === 0) {
    await allocateAndInsert(id, entries.map(toNewTrackRow));
    return entries.length > 0;
  }
  const entryByRel = new Map(entries.map((e) => [e.relPath, e]));
  const existingByRel = new Map(existing.map((r) => [r.rel_path, r]));

  const toAdd: NewTrackRow[] = [];
  for (const e of entries) {
    if (!existingByRel.has(e.relPath)) toAdd.push(toNewTrackRow(e));
  }
  const toDelete: Array<{ id: number; seq: number }> = [];
  for (const r of existing) {
    if (!entryByRel.has(r.rel_path)) toDelete.push({ id: r.id, seq: Number(r.seq) });
  }
  if (statMissing) {
    for (const e of entries) {
      const r = existingByRel.get(e.relPath);
      if (!r) continue;
      // 历史 t_track.mtime 可能是浮点，取整后再比较，避免首次同步误清派生缓存
      const contentChanged = Number(r.size) !== e.size || Math.round(Number(r.mtime)) !== e.mtime;
      if (contentChanged || r.ext !== e.ext || r.file_type !== e.fileType) {
        await updateTrackFileMeta(
          r.id,
          { ext: e.ext, file_type: e.fileType, size: e.size, mtime: e.mtime },
          contentChanged,
        );
      }
    }
  }
  if (toAdd.length > 0) await allocateAndInsert(id, toAdd);
  if (toDelete.length > 0) {
    await deleteTrackRows(toDelete.map((r) => r.id));
    // 文件已从磁盘消失：顺带清掉对应派生缓存文件（waveform / transcode），避免孤儿堆积
    for (const r of toDelete) deleteTrackCacheFiles(config.audioCacheFolderDir, id, r.seq);
  }
  return toAdd.length > 0 || toDelete.length > 0;
}

/**
 * 返回作品的 track 列表（按 seq 升序）。
 * 身份/属性来源改为 t_track：读取表；表为空时用当前磁盘顺序惰性 seed（复刻既有 hash）。
 */
const getTrackList = async function (
  id: number,
  loc: WorkLocation,
  options?: { sync?: boolean },
) {
  try {
    let rows = await getTrackRows(id);
    if (rows.length === 0 && loc) {
      await withWorkTrackLock(id, async () => {
        const current = await getTrackRows(id);
        if (current.length === 0) await seedWorkTracksUnlocked(id, loc);
      });
      rows = await getTrackRows(id);
    } else if (loc && options && options.sync) {
      // 轻量同步：只按 rel_path 增删（不 stat、不更新已有行），发现变化则标记该作品需要后台扫描。
      // 让「请求作品信息发现有 track 没录入」自动触发扫描，同时不拖慢 stream/download 等热路径。
      const changed = await withWorkTrackLock(id, () => syncWorkTracksUnlocked(id, loc, false));
      if (changed) workScanNeeded.add(Number(id));
      rows = await getTrackRows(id);
    }

    return rows.map((row) => {
      // t_track.rel_path 已是相对作品目录的路径
      const dirName = path.posix.dirname(row.rel_path);
      const track: TrackItem = {
        title: path.posix.basename(row.rel_path),
        subtitle: dirName === '.' ? null : dirName,
        hash: makeTrackHash(id, Number(row.seq)),
        seq: Number(row.seq),
        relPath: row.rel_path,
        ext: row.ext,
        duration: undefined,
      };
      // D4：时长以 t_track.duration 为准（memo 不再参与）
      if (supportedMediaExtList.includes(track.ext) && row.duration !== null && row.duration !== undefined) {
        track.duration = Number(row.duration);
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
    let parentRel = '';
    const folderList = splitPathFolders(track.subtitle);
    folderList.forEach((folderName: string) => {
      const folderRel = path.posix.join(parentRel, folderName);
      const index = fatherFolder.findIndex(item => item.type === 'folder' && item.title === folderName);
      if (index === -1) {
        fatherFolder.push({
          type: 'folder',
          title: folderName,
          relPath: folderRel,
          children: []
        });
      }
      fatherFolder = fatherFolder.find(item => item.type === 'folder' && item.title === folderName).children;
      parentRel = folderRel;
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
        relPath: track.relPath,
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
        relPath: track.relPath,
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
        relPath: track.relPath,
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
        relPath: track.relPath,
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
export interface TreeNode {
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
  /**
   * 相对作品目录的 POSIX 路径（作品根为空字符串）。
   * 文件节点来自 t_track.rel_path；文件夹节点由 toTree / 文件树接口按层级拼出。
   */
  relPath?: string;
  /** 文件大小（字节），仅文件树接口会带 */
  size?: number;
  /** 是否未登记进 t_track（下载/预览走 /api/files/:id/...） */
  untracked?: boolean;
  /** 文件管理下载地址（所有磁盘文件都提供） */
  downloadUrl?: string;
  /** 文件管理内联预览地址（所有磁盘文件都提供） */
  contentUrl?: string;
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
    // 名字没变就跳过：Windows 上 rename(a, a) 在被占用时会报 EPERM，白跑还可能中断整次修复
    if (newName === item) {
      continue;
    }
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
/**
 * 歌词文件名归一化，用于和音轨名做相似度匹配。
 *
 * 依次去掉 `.kikoeta.lrc`（Kikoeta 回写的 AI 歌词）、歌词扩展名、以及文件名里
 * 残留的音频扩展名：`testAudio.mp3.kikoeta.lrc` / `testAudio.mp3.lrc` / `testAudio.lrc`
 * 都会归一化成 `testAudio`，这样回写歌词能被播放器自动匹配到对应音轨。
 */
function lyricMatchName(title: string) {
  let name = title;
  if (name.toLowerCase().endsWith(KIKOETA_LYRIC_SUFFIX)) {
    name = name.slice(0, -KIKOETA_LYRIC_SUFFIX.length); // 移除 .kikoeta.lrc
  }
  name = path.parse(name).name; // 移除歌词扩展名

  // 尝试移除音频扩展名
  const p = path.parse(name);
  if (supportedMediaExtList.includes(p.ext.toLowerCase())) {
    name = p.name;
  }
  return name;
}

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
  isContainWritebackLyric,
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
  migrateDurationsFromMemo,
  tracksMissingDuration,
  rowsMissingDuration,
  fixGBKShiftJISEncodingBug,
  supportedMediaExtList,
  supportedSubtitleExtList,
  supportedImageExtList,
  audioLyricMatchLevel,
  lyricMatchName,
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