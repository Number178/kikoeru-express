/**
 * Kikoeta 回写的 AI 歌词文件：
 *   `<作品根目录>/kikoeta.lrc/<源文件名>.kikoeta.lrc`
 *
 * 写入要求：
 *  - 路径必须是 `<kikoeta.lrc>/<源文件名>.kikoeta.lrc`，不允许再嵌套子目录；
 *  - 先写同目录临时文件，再用 link() 独占发布，保证不会覆盖用户已有的歌词，
 *    也不会留下写了一半的文件；
 *  - 同名文件已存在且内容相同时视为成功（客户端重试幂等）。
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

/** 作品根目录下的回写歌词文件夹 */
export const KIKOETA_LYRIC_FOLDER = 'kikoeta.lrc';
/** 回写歌词文件后缀 */
export const KIKOETA_LYRIC_SUFFIX = '.kikoeta.lrc';

export type KikoetaLyricWriteResult = 'created' | 'unchanged';

export interface KikoetaWriteError extends Error {
  code: string;
}

function createWriteError(code: string, message: string): KikoetaWriteError {
  const err = new Error(message) as KikoetaWriteError;
  err.code = code;
  return err;
}

/** 统一按 POSIX 拆分，过滤空段（兼容客户端传反斜杠） */
function splitSegments(relPath: string): string[] {
  return relPath.replace(/\\/g, '/').split('/').filter((segment) => segment.length > 0);
}

/**
 * 路径是否形如 `kikoeta.lrc/<源文件名>.kikoeta.lrc`（大小写不敏感）。
 * 只允许作品根目录下的一层文件夹，避免回写接口被当成任意文件写入。
 */
export function isKikoetaLyricPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  // 绝对路径（含 Windows 盘符）不属于作品内相对路径
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = splitSegments(normalized);
  return segments.length === 2
    && segments[0].toLowerCase() === KIKOETA_LYRIC_FOLDER
    && segments[1].length > KIKOETA_LYRIC_SUFFIX.length
    && segments[1].toLowerCase().endsWith(KIKOETA_LYRIC_SUFFIX);
}

/** 从回写路径取源文件名（不含扩展名），例如 `kikoeta.lrc/track.kikoeta.lrc` → `track` */
export function kikoetaSourceName(relPath: string): string {
  const segments = splitSegments(relPath);
  const name = segments[segments.length - 1] || '';
  return isKikoetaLyricPath(relPath)
    ? name.slice(0, -KIKOETA_LYRIC_SUFFIX.length)
    : name;
}

/** 由音轨相对路径得到回写路径：`sub/a.mp3` → `kikoeta.lrc/a.kikoeta.lrc` */
export function kikoetaLyricRelPath(audioRelPath: string): string {
  const segments = splitSegments(audioRelPath);
  const name = segments[segments.length - 1] || '';
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  return `${KIKOETA_LYRIC_FOLDER}/${base}${KIKOETA_LYRIC_SUFFIX}`;
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * 写入 `<作品根目录>/kikoeta.lrc/<源文件名>.kikoeta.lrc`。
 *
 * @param absWorkDir 作品目录的绝对路径（本地可写媒体库）
 * @param relPath 作品内的相对路径（POSIX），必须是 `kikoeta.lrc/<源文件名>.kikoeta.lrc`
 * @param content 歌词文本（UTF-8）
 * @throws code === 'EEXIST' 同名文件已存在且内容不同
 * @throws code === 'ENOENT' 作品目录不存在
 * @throws code === 'ENOTDIR' `kikoeta.lrc` 位置被普通文件占用
 * @throws code === 'EINVAL' 路径不符合回写规则或越界
 */
export async function writeKikoetaLyric(
  absWorkDir: string,
  relPath: string,
  content: string,
): Promise<KikoetaLyricWriteResult> {
  if (!isKikoetaLyricPath(relPath)) {
    throw createWriteError('EINVAL', `不是 Kikoeta 回写歌词路径：${relPath}`);
  }

  const segments = splitSegments(relPath);
  const fileName = segments[1];

  const workDir = await fs.promises.realpath(absWorkDir);
  const folder = path.join(workDir, KIKOETA_LYRIC_FOLDER);

  let folderStat: fs.Stats | null = null;
  try {
    folderStat = await fs.promises.stat(folder);
  } catch (err) {
    if ((err as KikoetaWriteError).code !== 'ENOENT') throw err;
  }
  if (folderStat && !folderStat.isDirectory()) {
    throw createWriteError('ENOTDIR', `回写目录不是文件夹：${KIKOETA_LYRIC_FOLDER}`);
  }
  if (!folderStat) {
    await fs.promises.mkdir(folder, { recursive: true });
  }

  // 防止符号链接把回写目录指到作品外
  const realFolder = await fs.promises.realpath(folder);
  if (!containsPath(workDir, realFolder)) {
    throw createWriteError('EINVAL', `回写目录超出了作品文件夹：${KIKOETA_LYRIC_FOLDER}`);
  }

  const destination = path.join(realFolder, fileName);
  const temporary = path.join(realFolder, `.kikoeta-${randomBytes(16).toString('hex')}.tmp`);
  const contentBytes = Buffer.from(content, 'utf8');

  const file = await fs.promises.open(temporary, 'wx');
  try {
    try {
      await file.writeFile(content, 'utf8');
    } finally {
      await file.close();
    }
    try {
      await fs.promises.link(temporary, destination);
      return 'created';
    } catch (err) {
      if ((err as KikoetaWriteError).code !== 'EEXIST') throw err;
      const existing = await fs.promises.lstat(destination);
      if (!existing.isFile() || existing.size !== contentBytes.length
          || !contentBytes.equals(await fs.promises.readFile(destination))) {
        throw createWriteError('EEXIST', '同名歌词已存在且内容不同');
      }
      return 'unchanged';
    }
  } finally {
    try {
      await fs.promises.unlink(temporary);
    } catch (err) {
      console.error('Kikoeta 歌词临时文件清理失败：', (err as KikoetaWriteError).code);
    }
  }
}
