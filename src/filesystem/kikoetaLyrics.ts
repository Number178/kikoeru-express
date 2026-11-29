/**
 * Kikoeta 回写的 AI 歌词边车文件（sidecar）：`<音轨文件名>.kikoeta.lrc`。
 *
 * 写入要求：
 *  - 路径必须是作品目录内的相对路径，且最后一段必须指向真实存在的音轨文件；
 *  - 先写同目录临时文件，再用 link() 独占发布，保证不会覆盖用户已有的歌词，
 *    也不会留下写了一半的文件；
 *  - 同名文件已存在且内容相同时视为成功（客户端重试幂等）。
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

/** 与音轨同目录的 AI 歌词后缀 */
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

/** 路径是否形如 `<音轨>.kikoeta.lrc`（大小写不敏感） */
export function isKikoetaLyricPath(relPath: string): boolean {
  return relPath.toLowerCase().endsWith(KIKOETA_LYRIC_SUFFIX);
}

/** 去掉 `.kikoeta.lrc` 后得到音轨的相对路径 */
export function kikoetaAudioRelPath(relPath: string): string {
  return isKikoetaLyricPath(relPath) ? relPath.slice(0, -KIKOETA_LYRIC_SUFFIX.length) : relPath;
}

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * 写入 `<音轨>.kikoeta.lrc`。
 *
 * @param absWorkDir 作品目录的绝对路径（本地可写媒体库）
 * @param relPath 作品内的相对路径（POSIX），必须以 `.kikoeta.lrc` 结尾
 * @param content 歌词文本（UTF-8）
 * @throws code === 'EEXIST' 同名文件已存在且内容不同
 * @throws code === 'ENOENT' 音轨或目录不存在
 */
export async function writeKikoetaLyric(
  absWorkDir: string,
  relPath: string,
  content: string,
): Promise<KikoetaLyricWriteResult> {
  if (!isKikoetaLyricPath(relPath)) {
    throw createWriteError('EINVAL', `不是 Kikoeta 歌词路径：${relPath}`);
  }

  const audioRelPath = kikoetaAudioRelPath(relPath);
  const segments = audioRelPath.split('/');
  const title = segments.pop();
  if (!title) throw createWriteError('EINVAL', `歌词路径缺少音轨文件名：${relPath}`);

  const workDir = await fs.promises.realpath(absWorkDir);
  const directory = await fs.promises.realpath(path.join(workDir, ...segments));
  if (!containsPath(workDir, directory)) {
    throw createWriteError('EINVAL', `歌词路径超出了作品文件夹：${relPath}`);
  }

  // 只允许落在真实音轨旁边，避免把回写接口当成任意文件写入
  const audioPath = path.join(directory, title);
  const info = await fs.promises.lstat(audioPath);
  if (!info.isFile()) throw createWriteError('ENOENT', `音轨不是普通文件：${audioRelPath}`);

  const destination = audioPath + KIKOETA_LYRIC_SUFFIX;
  const temporary = path.join(directory, `.kikoeta-${randomBytes(16).toString('hex')}.tmp`);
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
    await fs.promises.unlink(temporary).catch((err: KikoetaWriteError) => {
      console.error('Kikoeta 歌词临时文件清理失败：', err.code);
    });
  }
}
