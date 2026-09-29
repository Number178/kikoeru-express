/**
 * audioCache.ts —— 统一音频缓存目录（<databaseFolderDir>/audio_cache/<番号>/）的路径与清理。
 *
 * 结构:
 *   <audioCacheFolderDir>/<番号>/waveform/<seq>.kwav
 *   <audioCacheFolderDir>/<番号>/transcode/<seq>_<bitrate>.m4a
 *   <audioCacheFolderDir>/<番号>/transcode/temp/...
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export function workCacheDir(audioCacheFolderDir: string, workId: number | string): string {
  return path.join(audioCacheFolderDir, String(workId));
}

export function transcodeDir(audioCacheFolderDir: string, workId: number | string): string {
  return path.join(workCacheDir(audioCacheFolderDir, workId), 'transcode');
}

export function transcodeTempDir(audioCacheFolderDir: string, workId: number | string): string {
  return path.join(transcodeDir(audioCacheFolderDir, workId), 'temp');
}

export function waveformDir(audioCacheFolderDir: string, workId: number | string): string {
  return path.join(workCacheDir(audioCacheFolderDir, workId), 'waveform');
}

/** 转码产物路径：<缓存目录>/transcode/<seq>_<bitrate>.m4a */
export function genTranscodeOutputPath(audioCacheFolderDir: string, workId: number, seq: number, bitRate: number): string {
  return path.join(transcodeDir(audioCacheFolderDir, workId), seq + '_' + bitRate + '.m4a');
}

/** 转码临时文件路径：<缓存目录>/transcode/temp/<random>.m4a */
export function genTranscodeTempOutputPath(audioCacheFolderDir: string, workId: number): string {
  const name = crypto.randomBytes(6).toString('hex') + '_' + Date.now() + '.m4a';
  return path.join(transcodeTempDir(audioCacheFolderDir, workId), name);
}

/** waveform 文件绝对路径：<缓存目录>/waveform/<seq>.kwav */
export function genWaveformPath(audioCacheFolderDir: string, workId: number, seq: number): string {
  return path.join(waveformDir(audioCacheFolderDir, workId), seq + '.kwav');
}

/** 相对 audio_cache 的 waveform 路径（登记到 t_track.waveform_path） */
export function relativeWaveformPath(workId: number, seq: number): string {
  return path.posix.join(String(workId), 'waveform', seq + '.kwav');
}

/**
 * 删除某条 track（workId + seq）的全部派生缓存文件：
 *   - waveform/<seq>.kwav（含可能残留的 <seq>.kwav.tmp）
 *   - transcode/<seq>_<bitrate>.m4a
 *
 * t_track 行因「文件已从磁盘消失」被删除时调用，避免孤儿文件堆积（seq 是高水位、不复用）。
 * 全程 best-effort，绝不抛错。
 */
export function deleteTrackCacheFiles(audioCacheFolderDir: string, workId: number, seq: number): void {
  const wf = genWaveformPath(audioCacheFolderDir, workId, seq);
  try { fs.rmSync(wf, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(wf + '.tmp', { force: true }); } catch { /* ignore */ }

  const tdir = transcodeDir(audioCacheFolderDir, workId);
  const prefix = seq + '_';
  let files: string[];
  try { files = fs.readdirSync(tdir); } catch { return; }
  for (const name of files) {
    if (name.startsWith(prefix) && name.endsWith('.m4a')) {
      try { fs.rmSync(path.join(tdir, name), { force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * 清理 audio_cache 下所有作品 transcode 目录里的旧文件（按 atime，保留 maxFiles 个）。
 * 旧的 transcode 是单目录平铺；现在按作品分散，需要遍历所有作品的 transcode。
 */
export function deleteOldTranscodeFiles(audioCacheFolderDir: string, maxFiles: number): void {
  console.warn('清理转码缓存, maxFiles = ' + maxFiles + ', root = ' + audioCacheFolderDir);
  let workDirs: string[] = [];
  try { workDirs = fs.readdirSync(audioCacheFolderDir); } catch { return; }
  const entries: Array<{ fullPath: string; atimeMs: number }> = [];
  for (const work of workDirs) {
    const dir = path.join(audioCacheFolderDir, work, 'transcode');
    let files: string[] = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const fullPath = path.join(dir, f);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile()) entries.push({ fullPath, atimeMs: st.atimeMs });
      } catch { /* ignore */ }
    }
  }
  entries.sort((a, b) => a.atimeMs - b.atimeMs);
  const toDelete = Math.max(0, entries.length - maxFiles);
  for (let i = 0; i < toDelete; i++) {
    try {
      fs.unlinkSync(entries[i].fullPath);
      console.log('Deleted transcode file:', entries[i].fullPath);
    } catch (err) {
      console.log('Deleted transcode file failed:', entries[i].fullPath, err);
    }
  }
}
