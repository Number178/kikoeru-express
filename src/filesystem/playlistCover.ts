import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import util from 'util';
import childProcess from 'child_process';
import { config } from '../config';

const execFile = util.promisify(childProcess.execFile);

/** 自定义封面上传上限（5 MB）。 */
export const MAX_PLAYLIST_COVER_BYTES = 5 * 1024 * 1024;
/** 前端作品卡片（CoverSFW）使用 4:3；允许 2% 误差。 */
export const COVER_ASPECT_RATIO = 4 / 3;
export const COVER_ASPECT_RATIO_TOLERANCE = 0.02;

const COVER_SUBDIR = 'playlists';
const ALLOWED_MIME_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

export class PlaylistCoverError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PlaylistCoverError';
    this.status = status;
  }
}

function coverRootDir(): string {
  return path.resolve(config.coverFolderDir);
}

export function getPlaylistCoverDir(): string {
  return path.join(coverRootDir(), COVER_SUBDIR);
}

/**
 * 把数据库里的相对路径解析为绝对路径，并阻止 ../ 越界。
 */
export function resolvePlaylistCoverPath(coverFile: string): string {
  const root = coverRootDir();
  if (!coverFile || !coverFile.startsWith(COVER_SUBDIR + '/')) {
    throw new PlaylistCoverError(400, '封面路径非法');
  }
  const target = path.resolve(root, coverFile);
  if (!target.startsWith(root + path.sep)) {
    throw new PlaylistCoverError(400, '封面路径非法');
  }
  return target;
}

export async function probeImageDimensions(filePath: string): Promise<{ width: number; height: number }> {
  let stdout: string;
  try {
    ({ stdout } = await execFile('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'json',
      filePath,
    ]));
  } catch {
    throw new PlaylistCoverError(400, '无法解析封面图片');
  }

  let parsed: { streams?: Array<{ width?: number; height?: number }> };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new PlaylistCoverError(400, '无法解析封面图片');
  }
  const stream = parsed.streams && parsed.streams[0];
  const width = Number(stream?.width);
  const height = Number(stream?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new PlaylistCoverError(400, '无法解析封面图片');
  }
  return { width, height };
}

export function assertCoverAspectRatio(width: number, height: number): void {
  const ratio = width / height;
  if (Math.abs(ratio - COVER_ASPECT_RATIO) > COVER_ASPECT_RATIO_TOLERANCE) {
    throw new PlaylistCoverError(400, '封面比例必须为 4:3');
  }
}

/**
 * 校验并保存上传的封面。返回数据库中的相对路径（playlists/xxx）。
 * multer 临时文件由调用方负责清理。
 */
export async function savePlaylistCover(
  playlistId: number,
  tempFilePath: string,
  mimeType: string | undefined,
): Promise<string> {
  const ext = mimeType ? ALLOWED_MIME_TYPES[mimeType] : undefined;
  if (!ext) {
    throw new PlaylistCoverError(400, '封面只支持 JPEG/PNG/WebP');
  }

  const { width, height } = await probeImageDimensions(tempFilePath);
  assertCoverAspectRatio(width, height);

  const dir = getPlaylistCoverDir();
  fs.mkdirSync(dir, { recursive: true });
  const suffix = crypto.randomBytes(4).toString('hex');
  const filename = `playlist_${playlistId}_${Date.now()}_${suffix}${ext}`;
  const target = path.join(dir, filename);
  fs.copyFileSync(tempFilePath, target);
  return path.posix.join(COVER_SUBDIR, filename);
}

/** 删除自定义封面文件；文件不存在时静默忽略。 */
export function removePlaylistCoverFile(coverFile: string | null | undefined): void {
  if (!coverFile) return;
  try {
    fs.rmSync(resolvePlaylistCoverPath(coverFile), { force: true });
  } catch (err) {
    console.warn('删除播放列表封面失败:', coverFile, err);
  }
}

/** 删除列表时清理 playlists 目录下属于该列表的所有文件（兜底旧封面残留）。 */
export function removeAllPlaylistCoverFiles(playlistId: number): void {
  const dir = getPlaylistCoverDir();
  if (!fs.existsSync(dir)) return;
  const prefix = `playlist_${playlistId}_`;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix)) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch (err) {
        console.warn('删除播放列表封面失败:', name, err);
      }
    }
  }
}
