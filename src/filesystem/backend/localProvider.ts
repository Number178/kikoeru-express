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
 * 目录名映射缓存最多保留多少个目录。
 *
 * 映射只存「NFC 名 ≠ 磁盘原始名」的条目（纯 NFC 目录是空 Map），所以正常媒体库几乎不占内存。
 * 超过上限按插入顺序淘汰最老的目录；miss 时再用 readdirSync 同步重建，保证 NFD 路径仍能还原。
 */
const DIR_NAME_CACHE_MAX = 1024;

/** 目录不可读 / 不存在时使用的空映射（不写入缓存，下次访问会重试） */
const EMPTY_DIR_NAME_MAP: ReadonlyMap<string, string> = new Map();

export interface LocalProviderOptions {
  /** 目录名映射缓存的目录数上限（主要供测试注入小值；默认 DIR_NAME_CACHE_MAX） */
  dirNameCacheMax?: number;
}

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

  constructor(
    readonly name: string,
    readonly rootPath: string,
    options: LocalProviderOptions = {},
  ) {
    this.dirNameCacheMax = options.dirNameCacheMax && options.dirNameCacheMax > 0
      ? Math.floor(options.dirNameCacheMax)
      : DIR_NAME_CACHE_MAX;
  }

  async init(): Promise<void> {
    if (!fs.existsSync(this.rootPath) || !fs.statSync(this.rootPath).isDirectory()) {
      throw new RootFolderNotFoundError(this.name);
    }
    this.dirNameCache.clear();
  }

  async dispose(): Promise<void> {
    // 释放目录名映射，避免长时间运行后旧 provider 仍持有名字
    this.dirNameCache.clear();
  }

  /**
   * 目录名映射缓存：rawDir → { NFC 名 → 磁盘原始名 }。
   *
   * 对外暴露的名字统一 NFC，但磁盘上的名字可能是 NFD 分解形式（例如 Linux 上从 macOS
   * 共享/工具写入的「ぎ」= U+304D + U+3099）。若直接用 NFC 名拼路径会 ENOENT。
   *
   * 这里按**目录**缓存，只记录 NFC 与原始字节不同的名字；空 Map 表示该目录下的名字
   * 全部是 NFC。缓存有上限，miss 时用 readdirSync 同步重建，因此不需要把全库路径
   * 永久驻留在内存里（原先的 rawPathIndex 正是这样随作品数无限增长的）。
   */
  private readonly dirNameCache = new Map<string, ReadonlyMap<string, string>>();
  private readonly dirNameCacheMax: number;

  /** 把一批磁盘原始名转成「NFC 名 → 原始名」映射，只保留需要还原的条目 */
  private buildDirNameMap(rawNames: string[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const rawName of rawNames) {
      const nfcName = rawName.normalize('NFC');
      if (nfcName !== rawName) map.set(nfcName, rawName);
    }
    return map;
  }

  /** 写入缓存并淘汰最老的目录（Map 的插入顺序即近似 LRU 顺序） */
  private setDirNameMap(rawDir: string, map: ReadonlyMap<string, string>): void {
    this.dirNameCache.delete(rawDir);
    this.dirNameCache.set(rawDir, map);
    while (this.dirNameCache.size > this.dirNameCacheMax) {
      const oldest = this.dirNameCache.keys().next().value;
      if (oldest === undefined) break;
      this.dirNameCache.delete(oldest);
    }
  }

  /**
   * 取目录名映射；miss 时同步 readdir 重建。
   * 目录不可读/不存在时返回空映射且不缓存（后续操作会照常报 ENOENT/EPERM）。
   */
  private getDirNameMap(rawDir: string): ReadonlyMap<string, string> {
    const cached = this.dirNameCache.get(rawDir);
    if (cached) return cached;
    try {
      const names = fs.readdirSync(rawDir);
      const map = this.buildDirNameMap(names);
      this.setDirNameMap(rawDir, map);
      return map;
    } catch {
      return EMPTY_DIR_NAME_MAP;
    }
  }

  /** 目录内容已知时（如 list）直接刷新缓存，省一次 readdir */
  private refreshDirNameMap(rawDir: string, rawNames: string[]): void {
    this.setDirNameMap(rawDir, this.buildDirNameMap(rawNames));
  }

  /** rename 后父目录的名字映射失效，下一次访问时同步重建 */
  private invalidateDirNameMap(rawDir: string): void {
    this.dirNameCache.delete(rawDir);
  }

  /**
   * 枚举某个目录前，把它自己及其子树的名字映射全部失效。
   *
   * 目录映射是懒填充的；如果上次缓存之后目录里新增了 NFD 名字，旧映射不会知道。
   * 每次 listRecursive 都从磁盘重新枚举，正好借此把子树的缓存刷新到最新状态。
   */
  private invalidateDirNameMapsUnder(rawRoot: string): void {
    this.dirNameCache.delete(rawRoot);
    const prefix = rawRoot.endsWith(path.sep) ? rawRoot : rawRoot + path.sep;
    for (const rawDir of this.dirNameCache.keys()) {
      if (rawDir.startsWith(prefix)) this.dirNameCache.delete(rawDir);
    }
  }

  /**
   * 媒体库内相对路径 → 本机绝对路径（必要时还原为磁盘原始名）。
   *
   * 逐段解析：每段的 NFC 名在父目录的映射里查原始名；miss 时同步 readdir 重建。
   * 调用方直接传 NFD 名时无需查表，按原样拼接。
   */
  abs(relPath: string): string {
    if (!relPath) return this.rootPath;

    // provider 对外约定 POSIX 相对路径（/）。Windows 上容错一下反斜杠，
    // POSIX 上不能把反斜杠当分隔符（它可以是文件名的一部分）。
    const normalizedRel = path.sep === '\\' ? relPath.replace(/\\/g, '/') : relPath;
    let rawPath = this.rootPath;
    for (const segment of normalizedRel.split('/')) {
      if (!segment) continue;
      if (segment === '.') continue;
      if (segment === '..') {
        rawPath = path.join(rawPath, segment);
        continue;
      }

      const nfcSegment = segment.normalize('NFC');
      if (nfcSegment !== segment) {
        // 已经是 NFD（磁盘原始名），不需要再翻译
        rawPath = path.join(rawPath, segment);
        continue;
      }

      const rawName = this.getDirNameMap(rawPath).get(nfcSegment) || nfcSegment;
      rawPath = path.join(rawPath, rawName);
    }
    return rawPath;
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
    // 目录内容已经拿到，顺手刷新「NFC 名 → 原始名」缓存，后续 abs() 不必再 readdir
    this.refreshDirNameMap(absDir, names);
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
    const rawRoot = this.abs(relPath);
    // 重新枚举前先让子树的目录名映射失效，避免「上次缓存后新增的 NFD 名字」解析不到
    this.invalidateDirNameMapsUnder(rawRoot);
    const files = await recursiveReaddir(rawRoot);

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
    // 父目录里的名字变了，缓存必须失效；下一次 abs() 会同步重建
    this.invalidateDirNameMap(path.dirname(from));
    this.invalidateDirNameMap(path.dirname(to));
  }

  getLocalPath(relPath: string): string {
    return this.abs(relPath);
  }
}
