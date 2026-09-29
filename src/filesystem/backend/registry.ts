import path from 'path';
import { config, RootFolder } from '../../config';
import { FileSystemProvider, WorkLocation } from './types';
import { LocalProvider, toPosixPath } from './localProvider';
import { OpenListProvider } from './openlistProvider';
import { RootFolderNotFoundError, UnsupportedOnRemoteError } from './errors';

const providers = new Map<string, FileSystemProvider>();

/** 把一个 rootFolder 配置项实例化为 provider */
function buildProvider(rootFolder: RootFolder): FileSystemProvider | null {
  const type = rootFolder.type || 'local';

  if (type === 'local') {
    if (!('path' in rootFolder) || !rootFolder.path) {
      console.error(`[registry] rootFolder "${rootFolder.name}" 缺少 path，已跳过`);
      return null;
    }
    return new LocalProvider(rootFolder.name, rootFolder.path);
  }

  if (type === 'openlist') {
    if (!('url' in rootFolder) || !rootFolder.url || !rootFolder.basePath) {
      console.error(`[registry] rootFolder "${rootFolder.name}" 缺少 url 或 basePath，已跳过`);
      return null;
    }
    return new OpenListProvider(rootFolder.name, {
      name: rootFolder.name,
      url: rootFolder.url,
      basePath: rootFolder.basePath,
      username: rootFolder.username,
      password: rootFolder.password,
      requestTimeoutMs: rootFolder.requestTimeoutMs,
      rawUrlCacheTtlMs: rootFolder.rawUrlCacheTtlMs,
    });
  }

  console.error(`[registry] rootFolder "${rootFolder.name}" 的 type="${type}" 暂不支持，已跳过`);
  return null;
}

/**
 * 初始化失败原因：媒体库名 → 错误信息。
 * 仅用于在后续取用该媒体库时给出更准确的报错（而不是笼统的"找不到 rootFolder"）。
 */
const providerInitFailures = new Map<string, string>();

/**
 * 按当前 config 重建 provider 注册表。
 *
 * 调用时机（**只在这几处**，不做请求级刷新）：
 *  1. 应用启动时（`app.ts`）；
 *  2. 管理后台保存配置后（`PUT /api/config/admin`）——这是配置唯一的运行时更新入口；
 *  3. 每个 fork 子进程入口（子进程会重新加载 config）。
 *
 * 注意：`config` 只在模块加载时从 config.json 读取一次，运行期直接改磁盘文件不会生效，
 * 因此不需要（也不应该）在请求链路上做任何"确保一致"的检查。
 */
export async function initProviders(): Promise<void> {
  providers.clear();
  providerInitFailures.clear();

  for (const rootFolder of config.rootFolders || []) {
    const provider = buildProvider(rootFolder);
    if (!provider) continue;

    try {
      await provider.init();
      providers.set(provider.name, provider);
    } catch (err) {
      providerInitFailures.set(rootFolder.name, err.message);
      console.error(`[registry] 媒体库 "${rootFolder.name}" 初始化失败：${err.message}`);
    }
  }

  console.log(`[registry] 已就绪的媒体库: ${providers.size}/${(config.rootFolders || []).length} -> ${listProviders().map(p => `${p.name}(${p.kind})`).join(', ') || '(无)'}`);
}

export function tryGetProvider(name: string): FileSystemProvider | null {
  return providers.get(name) || null;
}

export function getProvider(name: string): FileSystemProvider {
  const provider = providers.get(name);
  if (provider) return provider;

  // 该媒体库在配置里存在、但初始化失败过：报出真实原因，便于排查
  const initError = providerInitFailures.get(name);
  if (initError) {
    throw new RootFolderNotFoundError(`${name}（该媒体库初始化失败：${initError}）`);
  }

  throw new RootFolderNotFoundError(name);
}

export function listProviders(): FileSystemProvider[] {
  return Array.from(providers.values());
}

/** 把 t_work 的 (root_folder, dir) 解析为可操作位置，替代原先散落各处的 find + path.join */
export function resolveWork(work: { root_folder: string; dir: string }): WorkLocation {
  const provider = getProvider(work.root_folder);
  return {
    provider,
    rootFolderName: work.root_folder,
    workRelPath: toPosixPath(work.dir || ''),
    writable: provider.writable,
  };
}

/** 拼出作品内某个 track 的相对路径（替代 path.join(...subtitle, title)） */
export function resolveTrackPath(loc: WorkLocation, track: { subtitle?: string | null; title: string }): string {
  return path.posix.join(loc.workRelPath, track.subtitle || '', track.title);
}

/**
 * 把 t_track.rel_path（**相对作品目录**）拼成**相对媒体库根**的路径。
 *
 * t_track 不再重复存作品目录（已在 t_work.dir），但 FileSystemProvider 的所有
 * relPath 参数都要求「相对媒体库根」，因此访问文件前统一经此函数拼接。
 */
export function toRootFolderRelPath(loc: WorkLocation, trackRelPath: string): string {
  return path.posix.join(loc.workRelPath, trackRelPath || '');
}

/**
 * 写型功能守卫：远程只读媒体库直接抛 UnsupportedOnRemoteError（路由层映射为 HTTP 501）。
 * 覆盖 /save-lrc、GBK 修复、DELETE ?deleteFiles=true、syncer 目标校验等。
 * @returns 该媒体库对应的本地绝对根路径（仅本地库会走到这里）
 */
export function requireLocalRoot(loc: WorkLocation, feature: string): string {
  if (!loc.writable) {
    throw new UnsupportedOnRemoteError(feature, loc.rootFolderName);
  }
  const localPath = loc.provider.getLocalPath(loc.workRelPath);
  if (!localPath) {
    throw new UnsupportedOnRemoteError(feature, loc.rootFolderName);
  }
  return localPath;
}
