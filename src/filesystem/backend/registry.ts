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
 * 按当前 config 重建 provider 注册表。
 * 需在应用启动、以及每个 fork 子进程入口调用（子进程会重新加载 config）。
 * 可重复调用；每次调用都会重建（配置可能已被管理后台修改）。
 */
export async function initProviders(): Promise<void> {
  providers.clear();

  for (const rootFolder of config.rootFolders || []) {
    const provider = buildProvider(rootFolder);
    if (!provider) continue;

    try {
      await provider.init();
      providers.set(provider.name, provider);
    } catch (err) {
      console.error(`[registry] 媒体库 "${rootFolder.name}" 初始化失败：${err.message}`);
    }
  }

  lastConfigSignature = configSignature();
  lastInitAt = Date.now();
  console.log(`[registry] 已就绪的媒体库: ${providers.size}/${(config.rootFolders || []).length} -> ${listProviders().map(p => `${p.name}(${p.kind})`).join(', ') || '(无)'}`);
}

/** 当前 rootFolders 配置的轻量指纹，用于判断是否需要重建 provider */
function configSignature(): string {
  return (config.rootFolders || [])
    .map((rf) => {
      const anyRf = rf as unknown as Record<string, unknown>;
      return [rf.name, rf.type || 'local', anyRf.path || '', anyRf.url || '', anyRf.basePath || ''].join('~');
    })
    .join('|');
}

let lastConfigSignature = '';
let lastInitAt = 0;
/** 媒体库未就绪（例如 OpenList 暂时不可达）时的重试冷却，避免每个请求都去登录 */
const INIT_RETRY_COOLDOWN_MS = 30 * 1000;

/**
 * 确保 provider 注册表与当前 config 一致。
 *
 * 为什么需要它：管理后台保存配置走的是 `setNewConfigValue()`，只会更新内存中的 config，
 * 不会重建注册表。若启动后才新增/修改媒体库，主进程的路由就会找不到对应 provider
 * （表现为 RootFolderNotFoundError，而扫描子进程因为重新加载 config 却能正常工作）。
 *
 * 配置未变化且所有媒体库都已就绪时，这里只是一次字符串比较，开销可忽略。
 */
export async function ensureProviders(): Promise<void> {
  const sig = configSignature();
  const expectedCount = (config.rootFolders || []).length;

  // 配置未变且全部就绪：直接返回（绝大多数请求）
  if (sig === lastConfigSignature && providers.size >= expectedCount) return;
  // 配置未变但仍有库未就绪：加冷却，避免请求风暴式重试登录
  if (sig === lastConfigSignature && Date.now() - lastInitAt < INIT_RETRY_COOLDOWN_MS) return;

  await initProviders();
}

export function tryGetProvider(name: string): FileSystemProvider | null {
  return providers.get(name) || null;
}

export function getProvider(name: string): FileSystemProvider {
  const provider = providers.get(name);
  if (!provider) {
    throw new RootFolderNotFoundError(name);
  }
  return provider;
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
