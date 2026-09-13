import fs from 'fs';
const fsPromises = fs.promises;
import path from 'path';
import recursiveReaddir from 'recursive-readdir';
import minimatch from 'minimatch';
import { config } from '../../config';
import { FileSystemProvider, FsEntry, FsStat, MediaTarget } from './types';
import { RootFolderNotFoundError } from './errors';

/** 平台路径 → POSIX 相对路径 */
export function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}

/** 对外暴露的名字/路径统一 NFC 规范化（D15/S15） */
export function normalizeName(name: string): string {
  return name.normalize('NFC');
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

  /** 媒体库内相对路径 → 本机绝对路径 */
  abs(relPath: string): string {
    return relPath ? path.join(this.rootPath, relPath) : this.rootPath;
  }

  async stat(relPath: string): Promise<FsStat | null> {
    try {
      const st = await fsPromises.stat(this.abs(relPath));
      return { isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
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

  /** 是否被 config.excludeFolderGlobs 排除 */
  isExcluded(relPath: string): boolean {
    const globs = config.excludeFolderGlobs;
    if (!globs || globs.length === 0) return false;
    return globs.some((rule) => minimatch(relPath, rule));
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
    await fsPromises.rename(this.abs(oldRel), this.abs(newRel));
  }

  getLocalPath(relPath: string): string {
    return this.abs(relPath);
  }
}
