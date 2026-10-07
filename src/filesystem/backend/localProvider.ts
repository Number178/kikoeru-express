import fs from 'fs';
const fsPromises = fs.promises;
import path from 'path';
import recursiveReaddir from 'recursive-readdir';
import minimatch from 'minimatch';
import { config } from '../../config';
import { FileSystemProvider, FsEntry, FsStat, MediaTarget } from './types';
import { RootFolderNotFoundError } from './errors';
import { createFsError, normalizePathErrorCode } from './fsPathErrors';

/** 平台路径 → POSIX 相对路径 */
export function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}

/** 对外暴露的名字/路径统一 NFC 规范化（D15/S15） */
export function normalizeName(name: string): string {
  return name.normalize('NFC');
}

/** Windows 上 rename 失败后的重试次数与间隔（杀软/索引器占用通常几十毫秒内就放开了） */
const RENAME_RETRY_TIMES = 3;
const RENAME_RETRY_DELAY_MS = 100;

/**
 * 改名/移动，遇到「被占用」类错误时短暂重试。
 *
 * Windows 上只要目录里有文件被杀软实时扫描、资源管理器预览、播放器或我们自己的
 * ffmpeg/ffprobe 打开（句柄没给 FILE_SHARE_DELETE），rename 就会报 EPERM/EACCES/EBUSY。
 * 这类占用基本是瞬时的，直接重试几次比让整个作品入库失败更划算。
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsPromises.rename(from, to);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!transient || attempt >= RENAME_RETRY_TIMES) throw err;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAY_MS));
    }
  }
}

/**
 * 本地文件夹媒体库。可读可写，行为与改造前的直接 fs 调用保持一致。
 */
export class LocalProvider implements FileSystemProvider {
  readonly kind = 'local' as const;
  readonly writable = true;

  constructor(readonly name: string, readonly rootPath: string) {}

  async init(): Promise<void> {
    if (!fs.existsSync(this.rootPath) || !fs.statSync(this.rootPath).isDirectory()) {
      throw new RootFolderNotFoundError(this.name);
    }
  }

  async dispose(): Promise<void> {
    // 本地库无需释放资源
  }

  /**
   * NFC 绝对路径 → 磁盘上的原始绝对路径。
   *
   * 对外暴露的名字统一 NFC，但磁盘上的名字可能是 NFD 分解形式（例如 Linux 上从 macOS
   * 共享/工具写入的 \u0060ぎ\u0060 = U+304D + U+3099）。若直接用 NFC 名拼路径会 ENOENT，
   * 因此这里记录「枚举时见过的原始路径」，abs() 优先还原成磁盘真实名。
   */
  private readonly rawPathIndex = new Map<string, string>();

  private nfcKey(absPath: string): string {
    return absPath.split(path.sep).map((seg) => seg.normalize('NFC')).join(path.sep);
  }

  private indexRawPath(absPath: string): void {
    this.rawPathIndex.set(this.nfcKey(absPath), absPath);
  }

  /** 媒体库内相对路径 → 本机绝对路径（必要时还原为磁盘原始名） */
  abs(relPath: string): string {
    if (!relPath) return this.rootPath;
    const joined = path.join(this.rootPath, relPath);
    return this.rawPathIndex.get(this.nfcKey(joined)) || joined;
  }

  async stat(relPath: string): Promise<FsStat | null> {
    const absPath = this.abs(relPath);
    try {
      const st = await fsPromises.stat(absPath);
      return { isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
    } catch (err) {
      // Windows 上「路径里有一段是文件」报 ENOENT，归一成 POSIX 的 ENOTDIR 保持跨平台语义一致
      const code = await normalizePathErrorCode((err as { code?: string }).code, absPath);
      if (code === 'ENOENT') return null;
      if (code === 'ENOTDIR') throw createFsError('ENOTDIR', absPath);
      throw err;
    }
  }

  async exists(relPath: string): Promise<boolean> {
    return (await this.stat(relPath)) !== null;
  }

  /**
   * 单层枚举。
   * 与改造前的 getFolderList 保持一致：逐项 stat（跟随符号链接），
   * 无权限项（EPERM）跳过而不是让整次枚举失败。
   */
  async list(relPath: string): Promise<FsEntry[]> {
    const absDir = this.abs(relPath);
    const names = await fsPromises.readdir(absDir);
    const entries: FsEntry[] = [];

    for (const name of names) {
      const absChild = path.join(absDir, name);
      let st;
      try {
        st = await fsPromises.stat(absChild);
      } catch (err) {
        if (err.code === 'EPERM') {
          if (err.path && !err.path.endsWith('System Volume Information')) {
            console.error(` ! 无法访问 ${err.path}`);
          }
          continue;
        }
        if (err.code === 'ENOENT') continue;
        throw err;
      }

      this.indexRawPath(absChild);

      const rel = relPath ? `${relPath}/${name}` : name;
      entries.push({
        name: normalizeName(name),
        relPath: normalizeName(toPosixPath(rel)),
        isDir: st.isDirectory(),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }

    return entries;
  }

  /**
   * 递归枚举文件（不含目录），与改造前的 recursiveReaddirWithFilter 等价：
   * 过滤规则 config.excludeFolderGlobs 按 **相对路径** 匹配。
   */
  async *listRecursive(relPath = ''): AsyncIterable<FsEntry> {
    const files = await recursiveReaddir(this.abs(relPath));

    for (const file of files) {
      this.indexRawPath(file);
      const rel = toPosixPath(path.relative(this.rootPath, file));
      if (this.isExcluded(rel)) continue;
      yield {
        name: normalizeName(path.basename(file)),
        relPath: normalizeName(rel),
        isDir: false,
        size: 0,
        mtimeMs: 0,
      };
    }
  }

  /**
   * 是否被 config.excludeFolderGlobs 排除。
   *
   * 改造前匹配的是**绝对路径**，改造后按计划改为匹配相对路径。为了不破坏历史配置中
   * 锚定绝对路径的 glob，这里两者都试：相对路径优先，绝对路径作为兼容回退。
   */
  isExcluded(relPath: string): boolean {
    const globs = config.excludeFolderGlobs;
    if (!globs || globs.length === 0) return false;
    const absPath = this.abs(relPath);
    return globs.some((rule) => minimatch(relPath, rule) || minimatch(absPath, rule));
  }

  async readFile(relPath: string): Promise<Buffer> {
    return fsPromises.readFile(this.abs(relPath));
  }

  async resolveMedia(relPath: string, _mode: 'stream' | 'download'): Promise<MediaTarget> {
    return { type: 'local', path: this.abs(relPath) };
  }

  async resolveSource(relPath: string): Promise<string> {
    // 本地库直接给出绝对路径，ffmpeg/ffprobe 原生支持
    return this.abs(relPath);
  }

  async rename(oldRel: string, newRel: string): Promise<void> {
    const from = this.abs(oldRel);
    const to = this.abs(newRel);
    // 源和目标相同时什么都不做：POSIX 的 rename(a, a) 本就成功且无副作用，
    // 但 Windows 上只要目录（或目录里的文件）被占用就会报 EPERM。
    if (from === to) return;
    await renameWithRetry(from, to);
  }

  getLocalPath(relPath: string): string {
    return this.abs(relPath);
  }
}
