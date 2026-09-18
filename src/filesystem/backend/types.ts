/**
 * 媒体库（rootFolder）文件系统抽象层的类型定义。
 *
 * 设计要点：
 *  - 媒体库内部一律使用 **POSIX 相对路径**（'/' 分隔、无前导斜杠、无 './' 前缀），
 *    由各 provider 负责与本地/远程的真实路径格式互转；
 *  - 对外暴露的名字与路径**统一 NFC 规范化**（见 normalizeName）；
 *  - 远程媒体库（如 OpenList）为只读，唯一例外是 CC 自定义作品的文件夹改名（rename）。
 */

export type RootFolderKind = 'local' | 'openlist';

/** 媒体库内的一个条目 */
export interface FsEntry {
  /** 文件名（不含路径），已 NFC 规范化 */
  name: string;
  /** 相对媒体库根目录的 POSIX 路径，已 NFC 规范化 */
  relPath: string;
  isDir: boolean;
  /** 文件大小（字节）。目录，或 provider 未附带该信息时为 0，需要时用 stat() 获取 */
  size: number;
  /** 最后修改时间（ms）。目录，或 provider 未附带该信息时为 0 */
  mtimeMs: number;
}

export interface FsStat {
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

/** 媒体文件的最终出口：本地库直接 sendFile，远程库 302 重定向 */
export type MediaTarget =
  | { type: 'local'; path: string }
  | { type: 'redirect'; url: string };

/**
 * 一个媒体库对应的文件系统后端。
 *
 * 约定：
 *  - 所有 relPath 参数都是「相对媒体库根」的 POSIX 路径；
 *  - 查询类方法在「明确不存在」时返回 null / false；
 *    而网络错误、鉴权失败等**必须抛出异常**，绝不能伪装成「不存在」
 *    （否则 performCleanup 会把暂时查询失败的作品当作已删除而批量清理）。
 */
export interface FileSystemProvider {
  readonly kind: RootFolderKind;
  /** 媒体库别名（config.rootFolders[].name），t_work.root_folder 引用它 */
  readonly name: string;
  /** local = true（可读可写）；openlist = false（只读，仅 rename 例外） */
  readonly writable: boolean;

  /** 建立连接/校验路径，幂等；失败应抛异常 */
  init(): Promise<void>;
  dispose(): Promise<void>;

  /** 不存在返回 null；查询失败抛异常 */
  stat(relPath: string): Promise<FsStat | null>;
  exists(relPath: string): Promise<boolean>;

  /** 单层枚举（目录 + 文件），顺序由 provider 决定 */
  list(relPath: string): Promise<FsEntry[]>;

  /** 递归枚举**文件**（不含目录），内部处理 config.excludeFolderGlobs 过滤 */
  listRecursive(relPath?: string): AsyncIterable<FsEntry>;

  /** 读取小文本文件内容（.lrc/.srt/.vtt/.txt 需要内容做字符集探测） */
  readFile(relPath: string): Promise<Buffer>;

  /** 播放/下载出口（D5/D6） */
  resolveMedia(relPath: string, mode: 'stream' | 'download'): Promise<MediaTarget>;

  /**
   * ffprobe / ffmpeg 的输入源（D4）：
   *  - 本地库 → 绝对文件路径
   *  - 远程库 → 带签名的直链 URL（ffmpeg 原生支持 http 输入）
   */
  resolveSource(relPath: string): Promise<string>;

  /**
   * 重命名（唯一允许在远程库上执行的写操作，用于 CC 自定义作品改名）。
   * 改名失败必须抛异常，调用方据此放弃入库。
   */
  rename(oldRel: string, newRel: string): Promise<void>;

  /** 必须落盘的本地专属特性（save-lrc / GBK 修复 / 删除文件 / syncer）用；远程库返回 null */
  getLocalPath(relPath: string): string | null;
}

/** 把 t_work 的 (root_folder, dir) 解析出的可操作位置 */
export interface WorkLocation {
  provider: FileSystemProvider;
  rootFolderName: string;
  /** 作品目录相对媒体库根的 POSIX 路径，例如 "second/RJ123456" */
  workRelPath: string;
  writable: boolean;
}
