import axios from 'axios';
import path from 'path';
import minimatch from 'minimatch';
import { config } from '../../config';
import { FileSystemProvider, FsEntry, FsStat, MediaTarget } from './types';
import { RemoteAuthError, RootFolderNotFoundError } from './errors';
import { normalizeName } from './localProvider';
import { getSourceUserAgent } from './sourceUserAgent';

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RAW_URL_TTL_MS = 60 * 60 * 1000;  // 签名直链缓存 1 小时
// 外部直链（如 web_proxy=false 时 OpenList 返回的网盘 CDN 链接）时效很短，缓存上限
const EXTERNAL_URL_TTL_MS = 5 * 60 * 1000;
const NAME_MAP_TTL_MS = 5 * 60 * 1000;          // 目录名（NFC→原始名）映射缓存
const MAX_CONCURRENCY = 8;
const PAGE_SIZE = 200;

export interface OpenListProviderOptions {
  name: string;
  url: string;
  basePath: string;
  username?: string;
  password?: string;
  requestTimeoutMs?: number;
  rawUrlCacheTtlMs?: number;
}

/** OpenList /api/fs/list 返回的条目 */
interface RawEntry {
  name: string;
  size?: number;
  is_dir?: boolean;
  modified?: string;
  created?: string;
  sign?: string;
  type?: number;
}

/** OpenList 统一响应体 */
interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}

/** 极简并发闸门，避免扫描时打爆 OpenList */
class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

function parseTime(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0;
  const t = Date.parse(value);
  return isNaN(t) ? 0 : t;
}

function joinPosix(...parts: string[]): string {
  return path.posix.join(...parts.filter((p) => p !== undefined && p !== null && p !== ''));
}

/**
 * OpenList 远程媒体库（只读）。
 *
 * 关键实现点（均基于对真实实例的实测，见方案 §1.2）：
 *  - 鉴权用裸 token 放在 Authorization 头（无 Bearer 前缀），token 有效期 48h，401 时自动重登并重放一次；
 *  - 播放/下载/ffprobe 一律使用 /api/fs/get 返回的**签名直链 raw_url**（/d/ 端点需要 sign+expire，token 无效）；
 *  - OpenList 返回的文件名可能是 **NFD 分解形式**，对外统一 NFC，但回拼 API 路径必须用列表中的原始名
 *    （实测：用 NFC 名查询返回 data: null）；
 *  - 唯一允许的写操作是 rename（CC 自定义作品改名）。
 */
export class OpenListProvider implements FileSystemProvider {
  readonly kind = 'openlist' as const;
  readonly writable = false;

  private readonly baseUrl: string;
  private readonly basePath: string;
  private readonly username: string;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly rawUrlTtlMs: number;
  private readonly semaphore = new Semaphore(MAX_CONCURRENCY);

  private token: string | null = null;
  /** rawDir → { NFC名 → 原始名 } */
  private readonly nameMaps = new Map<string, { map: Map<string, string>; at: number }>();
  /** relPath → 签名直链 */
  private readonly urlCache = new Map<string, { url: string; expiresAt: number }>();

  constructor(readonly name: string, options: OpenListProviderOptions) {
    this.baseUrl = (options.url || '').replace(/\/+$/, '');
    const base = options.basePath || '/';
    this.basePath = base.startsWith('/') ? base.replace(/\/+$/, '') || '/' : '/' + base.replace(/\/+$/, '');
    this.username = options.username || '';
    this.password = options.password || '';
    this.timeoutMs = options.requestTimeoutMs && options.requestTimeoutMs > 0 ? options.requestTimeoutMs : DEFAULT_TIMEOUT_MS;
    this.rawUrlTtlMs = options.rawUrlCacheTtlMs && options.rawUrlCacheTtlMs > 0 ? options.rawUrlCacheTtlMs : DEFAULT_RAW_URL_TTL_MS;
  }

  // ===== 生命周期 =====

  async init(): Promise<void> {
    this.token = null;
    this.nameMaps.clear();
    this.urlCache.clear();

    await this.login();

    // 校验 basePath 是否存在
    const info = await this.apiGet(this.basePath, true);
    if (!info) {
      throw new RootFolderNotFoundError(this.name);
    }
  }

  async dispose(): Promise<void> {
    this.token = null;
    this.nameMaps.clear();
    this.urlCache.clear();
  }

  // ===== 读能力 =====

  async stat(relPath: string): Promise<FsStat | null> {
    const raw = await this.toRawPath(relPath);
    const info = await this.apiGet(raw, true);
    if (!info) return null;
    return {
      isDir: !!info.is_dir,
      size: typeof info.size === 'number' ? info.size : 0,
      mtimeMs: parseTime(info.modified),
    };
  }

  async exists(relPath: string): Promise<boolean> {
    return (await this.stat(relPath)) !== null;
  }

  async list(relPath: string): Promise<FsEntry[]> {
    const rawDir = await this.toRawPath(relPath);
    const content = await this.apiList(rawDir);
    this.cacheNameMap(rawDir, content);

    const entries = content.map((item) => {
      const rel = relPath ? `${relPath}/${item.name}` : item.name;
      return {
        name: normalizeName(item.name),
        relPath: normalizeName(rel),
        isDir: !!item.is_dir,
        size: typeof item.size === 'number' ? item.size : 0,
        mtimeMs: parseTime(item.modified),
      };
    });

    // 目录在前 + 自然序，保持可预期（track 的 hash 由 getTrackList 自身排序决定，与此无关）
    return entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    });
  }

  async *listRecursive(relPath = ''): AsyncIterable<FsEntry> {
    const stack: string[] = [relPath];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      const entries = await this.list(dir);
      for (const entry of entries) {
        if (entry.isDir) {
          stack.push(entry.relPath);
        } else if (!this.isExcluded(entry.relPath)) {
          yield entry;
        }
      }
    }
  }

  async readFile(relPath: string): Promise<Buffer> {
    const url = await this.resolveSource(relPath);

    // 网盘直链可能需要特定 UA（例如百度要求 pan.baidu.com），否则会 403 sign error
    const headers: Record<string, string> = {};
    const userAgent = getSourceUserAgent(url);
    if (userAgent) {
      headers['User-Agent'] = userAgent;
    }

    const res = await this.semaphore.run(() => axios.get(url, {
      responseType: 'arraybuffer',
      timeout: this.timeoutMs,
      headers,
    }));
    return Buffer.from(res.data);
  }

  async resolveMedia(relPath: string, _mode: 'stream' | 'download'): Promise<MediaTarget> {
    // 远程库统一 302 到签名直链（该直链已带 Content-Disposition: attachment）
    return { type: 'redirect', url: await this.resolveSource(relPath) };
  }

  async resolveSource(relPath: string): Promise<string> {
    const cached = this.urlCache.get(relPath);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.url;
    }

    const raw = await this.toRawPath(relPath);
    const info = await this.apiGet(raw, false);
    const url = info && (info as { raw_url?: string }).raw_url;
    if (!url) {
      throw new Error(`OpenList 未返回直链: ${relPath}`);
    }

    this.urlCache.set(relPath, { url, expiresAt: Date.now() + this.ttlForUrl(url) });
    return url;
  }

  /**
   * 直链的缓存时长。
   *
   * OpenList 的 raw_url 有两种形态，取决于该存储的「Web 代理（web_proxy）」设置：
   *  - web_proxy = true（默认）：返回 OpenList 自身的代理链接（/p/...），稳定，使用配置的 rawUrlCacheTtlMs；
   *  - web_proxy = false      ：直接返回网盘方（如百度 CDN）的外链，时效很短，
   *    若仍按 1 小时缓存，播放时会拿到已过期的链接而失败。因此对外链强制缩短缓存。
   */
  private ttlForUrl(url: string): number {
    try {
      const host = new URL(url).host;
      if (host === new URL(this.baseUrl).host) {
        return this.rawUrlTtlMs;
      }
      return Math.min(this.rawUrlTtlMs, EXTERNAL_URL_TTL_MS);
    } catch {
      // URL 解析失败时按外部直链处理（更保守）
      return Math.min(this.rawUrlTtlMs, EXTERNAL_URL_TTL_MS);
    }
  }

  // ===== 唯一允许的写操作：CC 作品改名 =====

  async rename(oldRel: string, newRel: string): Promise<void> {
    const rawOld = await this.toRawPath(oldRel);
    const newName = path.posix.basename(newRel);
    if (!newName) throw new Error(`非法的目标名称: ${newRel}`);

    await this.request<null>('POST', '/api/fs/rename', { path: rawOld, name: newName });
    // 改名后目录名映射与直链缓存都可能失效
    this.nameMaps.clear();
    this.urlCache.clear();
  }

  getLocalPath(_relPath: string): string | null {
    return null;
  }

  // ===== 内部：OpenList HTTP =====

  private async login(): Promise<string> {
    let res;
    try {
      res = await axios.post(`${this.baseUrl}/api/auth/login`, {
        username: this.username,
        password: this.password,
      }, { timeout: this.timeoutMs });
    } catch (err) {
      throw new RemoteAuthError(this.name, err.message);
    }

    const body = res.data as { data?: { token?: string }; message?: string };
    const token = body && body.data && body.data.token;
    if (!token) {
      throw new RemoteAuthError(this.name, (body && body.message) || '登录未返回 token');
    }
    this.token = token;
    return token;
  }

  private async getToken(): Promise<string> {
    if (this.token) return this.token;
    return this.login();
  }

  /**
   * 统一请求封装：
   *  - 自动带上 token；
   *  - 401/鉴权失败时清空 token、重登并重放一次；
   *  - allowNotFound 时，明确的「不存在」返回 null（其余错误照常抛出，避免被误判为删除）。
   */
  private async request<T>(method: 'POST', apiPath: string, data: unknown, allowNotFound = false, retried = false): Promise<T | null> {
    const token = await this.getToken();
    let body: ApiResponse<T>;

    try {
      const res = await this.semaphore.run(() => axios.request<ApiResponse<T>>({
        method,
        url: this.baseUrl + apiPath,
        data,
        headers: { 'Content-Type': 'application/json', Authorization: token },
        timeout: this.timeoutMs,
        validateStatus: () => true,
      }));
      body = res.data;
    } catch (err) {
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`OpenList 请求失败 (${apiPath}): ${err.message}`);
    }

    if (!body || typeof body.code !== 'number') {
      throw new Error(`OpenList 返回了非预期格式 (${apiPath})`);
    }

    if (body.code === 200) {
      return body.data as T;
    }

    if (body.code === 401) {
      if (!retried) {
        this.token = null;
        return this.request<T>(method, apiPath, data, allowNotFound, true);
      }
      throw new RemoteAuthError(this.name, body.message || 'token 失效且重登失败');
    }

    if (allowNotFound && this.isNotFound(body)) {
      return null;
    }

    throw new Error(`OpenList 接口错误 (${apiPath}, code=${body.code}): ${body.message}`);
  }

  private isNotFound(body: ApiResponse<unknown>): boolean {
    if (body.code === 404) return true;
    const msg = (body.message || '').toLowerCase();
    return msg.includes('not found') || msg.includes('object not found');
  }

  private async apiList(rawDir: string): Promise<RawEntry[]> {
    const collected: RawEntry[] = [];
    let page = 1;

    // 分页拉全
    for (;;) {
      const data = await this.request<{ content?: RawEntry[]; total?: number }>(
        'POST', '/api/fs/list', { path: rawDir, page, per_page: PAGE_SIZE, refresh: false }
      );
      const content = (data && data.content) || [];
      collected.push(...content);
      if (content.length < PAGE_SIZE) break;
      page++;
      if (page > 1000) break; // 安全阀
    }

    return collected;
  }

  private async apiGet(rawPath: string, allowNotFound: boolean): Promise<Record<string, unknown> | null> {
    return this.request<Record<string, unknown>>('POST', '/api/fs/get', { path: rawPath }, allowNotFound);
  }

  // ===== 内部：路径与 NFC/NFD =====

  private cacheNameMap(rawDir: string, content: RawEntry[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const item of content) {
      map.set(normalizeName(item.name), item.name);
    }
    this.nameMaps.set(rawDir, { map, at: Date.now() });
    return map;
  }

  private async getNameMap(rawDir: string): Promise<Map<string, string>> {
    const cached = this.nameMaps.get(rawDir);
    if (cached && Date.now() - cached.at < NAME_MAP_TTL_MS) {
      return cached.map;
    }
    const content = await this.apiList(rawDir);
    return this.cacheNameMap(rawDir, content);
  }

  /**
   * 把对外的 NFC 相对路径翻译回 OpenList 上的**原始路径**。
   * 逐级用父目录的「NFC名 → 原始名」映射还原，缺失时按原样回退。
   */
  private async toRawPath(relPath: string): Promise<string> {
    const segments = (relPath || '').split('/').filter(Boolean);
    if (segments.length === 0) return this.basePath;

    let raw = this.basePath;
    for (const segment of segments) {
      const map = await this.getNameMap(raw);
      const rawName = map.get(segment) || segment;
      raw = joinPosix(raw, rawName);
    }
    return raw;
  }

  private isExcluded(relPath: string): boolean {
    const globs = config.excludeFolderGlobs;
    if (!globs || globs.length === 0) return false;
    return globs.some((rule) => minimatch(relPath, rule));
  }
}
