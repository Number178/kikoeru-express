/**
 * workFileManager.ts —— 作品内文件管理与文件树。
 *
 * 设计约束（见 issue / 需求）：
 *  - **只支持本地媒体库**：OpenList 等远程只读 provider 一律抛
 *    UnsupportedOnRemoteError（路由层映射为 HTTP 501）。
 *  - **只操作作品文件夹内部**：所有路径都相对作品目录，`..`、绝对路径、
 *    以及空路径（作品文件夹本身）在会改动目录结构的操作上都被拒绝。
 *    作品根目录只允许作为「上传 / 新建文件夹的目标目录」。
 *  - 文件操作后维护 t_track / t_translate_task 的相对路径，内容未变的重命名/移动
 *    保留原 seq（hash 与 LUFS/waveform/transcode 缓存不漂移）。
 *  - GBK 乱码修复支持单个文件或文件夹，并提供 dry-run 预览。转换前会做启发式判断，
 *    避免把正常的日文/中文文件名反向改成半角假名乱码。
 */
import fs from 'fs';
import path from 'path';
import iconv from 'iconv-lite';
import { config } from '../config';
import { knex, setWorkMemo, updateWorkLocalLyricStatus } from '../database/db';
import { getTrackRows } from '../database/trackStore';
import {
  applyWorkRelPathMappings,
  deleteTranslateTasksUnder,
  RelPathMapping,
} from '../database/workPathStore';
import { resolveWork } from './backend/registry';
import { UnsupportedOnRemoteError } from './backend/errors';
import { MediaTarget, WorkLocation } from './backend/types';
import { enqueueWorkScan } from './workScanQueue';
import {
  assignImportantPathFlag,
  getMaxAudioFileFolderForExtensions,
  getTrackList,
  migrateDurationsFromMemo,
  naturalSortTree,
  parseWorkMemo,
  rowsMissingDuration,
  scrapeWorkMemoLight,
  supportedImageExtList,
  supportedMediaExtList,
  supportedSubtitleExtList,
  syncWorkTracks,
  toTree,
  TreeNode,
  WorkMemo,
} from './utils';

/** 文件管理相关的可预期错误（带 HTTP 状态码） */
export class WorkFileError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'WorkFileError';
  }
}

interface WorkRow {
  title: string;
  root_folder: string;
  dir: string;
  lyric_status: string | null;
  memo: unknown;
}

export interface WorkFileContext {
  workId: number;
  work: WorkRow;
  loc: WorkLocation;
  /** 作品目录的本地绝对路径；远程库为 '' */
  rootAbs: string;
  /** 作品目录经过 realpath 后的本地绝对路径；远程库为 '' */
  rootReal: string;
}

export interface WorkFileChangeResult {
  memo?: WorkMemo;
  workScanQueued: boolean;
}

type LoadOptions = { requireLocal: boolean };

async function loadWorkContext(workId: number, options: LoadOptions): Promise<WorkFileContext> {
  if (!Number.isInteger(workId) || workId <= 0) {
    throw new WorkFileError(400, '作品 id 无效');
  }

  const work = await knex('t_work')
    .select('title', 'root_folder', 'dir', 'lyric_status', 'memo')
    .where('id', '=', workId)
    .first() as WorkRow | undefined;

  if (!work) throw new WorkFileError(404, `作品 id=${workId} 不存在`);

  const loc = resolveWork(work);
  const localPath = loc.provider.getLocalPath(loc.workRelPath);

  if (options.requireLocal) {
    if (!loc.writable || loc.provider.kind !== 'local') {
      throw new UnsupportedOnRemoteError('作品文件管理', loc.rootFolderName);
    }
    if (!localPath) {
      throw new UnsupportedOnRemoteError('作品文件管理', loc.rootFolderName);
    }
  }

  if (!localPath) {
    return { workId, work, loc, rootAbs: '', rootReal: '' };
  }

  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(localPath);
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') {
      throw new WorkFileError(404, `作品文件夹不存在：${localPath}`);
    }
    throw err;
  }
  const stat = await fs.promises.stat(rootReal);
  if (!stat.isDirectory()) throw new WorkFileError(404, `作品路径不是文件夹：${localPath}`);

  return { workId, work, loc, rootAbs: localPath, rootReal };
}

/** 写操作专用：必须是本地可写媒体库 */
export function loadLocalWorkContext(workId: number): Promise<WorkFileContext> {
  return loadWorkContext(workId, { requireLocal: true });
}

/* -------------------------------------------------------------------------- */
/* 路径与名称安全                                                              */
/* -------------------------------------------------------------------------- */

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function joinRel(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function dirnameRel(rel: string): string {
  const dir = path.posix.dirname(rel);
  return dir === '.' ? '' : dir;
}

/** 作品内相对路径 → provider 需要的「相对媒体库根」路径 */
function providerRelPath(ctx: WorkFileContext, rel: string): string {
  const joined = path.posix.join(ctx.loc.workRelPath || '', rel || '');
  return joined === '.' ? '' : joined;
}

function absOf(ctx: WorkFileContext, rel: string): string {
  return rel ? path.join(ctx.rootAbs, ...rel.split('/')) : ctx.rootAbs;
}

function isInsideOrSame(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** 找到最近的已存在祖先目录的 realpath（用于校验尚不存在的目标路径） */
async function nearestExistingRealpath(absPath: string): Promise<string> {
  let current = path.dirname(absPath);
  for (;;) {
    try {
      return await fs.promises.realpath(current);
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * 校验目标绝对路径位于作品目录内。
 *
 * 同时做词法校验与 realpath 校验：作品目录内可能有指向外部的符号链接，
 * 只比较字符串前缀（旧 filemanager 的做法）是能被绕过的。
 */
async function assertInsideWork(ctx: WorkFileContext, absPath: string, allowWorkRoot = false): Promise<void> {
  if (!ctx.rootAbs || !ctx.rootReal) {
    throw new UnsupportedOnRemoteError('作品文件管理', ctx.loc.rootFolderName);
  }
  // 词法校验必须针对未 realpath 的 rootAbs：临时目录/用户目录本身可能就是符号链接
  // （macOS 的 /var → /private/var），用 rootReal 做词法比较会把所有正常路径误判为越界。
  const lexicalRoot = path.resolve(ctx.rootAbs);
  const resolved = path.resolve(absPath);
  const lexicalRel = path.relative(lexicalRoot, resolved);
  if (!allowWorkRoot && lexicalRel === '') {
    throw new WorkFileError(400, '不能对作品文件夹本身执行该操作');
  }
  if (lexicalRel === '..' || lexicalRel.startsWith('..' + path.sep) || path.isAbsolute(lexicalRel)) {
    throw new WorkFileError(403, '目标路径超出了作品文件夹');
  }

  let realPath: string;
  try {
    realPath = await fs.promises.realpath(resolved);
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err;
    realPath = await nearestExistingRealpath(resolved);
  }
  if (!isInsideOrSame(ctx.rootReal, realPath)) {
    throw new WorkFileError(403, '目标路径超出了作品文件夹');
  }
}

/**
 * 规范化作品内相对路径（POSIX）。
 *
 * - 空字符串表示作品根目录，只有 allowRoot=true 时允许；
 * - 拒绝绝对路径、`..`、NUL 和 Windows 盘符；
 * - 重复斜杠与 `.` 会被折叠。
 */
export function normalizeWorkRelPath(input: unknown, allowRoot = false): string {
  if (typeof input !== 'string') throw new WorkFileError(400, '路径必须是字符串');
  if (input.includes('\0')) throw new WorkFileError(400, '路径包含非法字符');

  // 与 LocalProvider 的约定一致：对外是 POSIX 路径，反斜杠只有在 Windows 上才当分隔符；
  // POSIX 文件名本身可以包含反斜杠，不能统一替换掉。
  let rel = process.platform === 'win32' ? input.replace(/\\/g, '/') : input;
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) {
    throw new WorkFileError(400, '路径必须是作品内的相对路径');
  }

  const segments: string[] = [];
  for (const segment of rel.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw new WorkFileError(400, '路径不能包含 ..');
    if (hasControlChars(segment)) throw new WorkFileError(400, '路径包含非法字符');
    if (process.platform === 'win32' && /[:*?"<>|]/.test(segment)) {
      throw new WorkFileError(400, 'Windows 下路径不能包含 : * ? " < > |');
    }
    segments.push(segment);
  }

  const result = segments.join('/');
  if (!allowRoot && !result) {
    throw new WorkFileError(400, '不能对作品文件夹本身执行该操作');
  }
  return result;
}

/** 校验单个文件/文件夹名称（不允许路径分隔符） */
export function validateEntryName(input: unknown): string {
  if (typeof input !== 'string') throw new WorkFileError(400, '名称必须是字符串');
  const name = input.normalize('NFC');
  if (!name) throw new WorkFileError(400, '名称不能为空');
  if (name !== name.trim()) throw new WorkFileError(400, '名称首尾不能包含空白字符');
  if (name === '.' || name === '..') throw new WorkFileError(400, '名称不能是 . 或 ..');
  if (name.includes('/') || (process.platform === 'win32' && name.includes('\\'))) {
    throw new WorkFileError(400, '名称不能包含路径分隔符');
  }
  if (hasControlChars(name)) throw new WorkFileError(400, '名称包含非法字符');
  if (Buffer.byteLength(name, 'utf8') > 255) throw new WorkFileError(400, '名称过长');

  if (process.platform === 'win32') {
    if (/[<>:"|?*]/.test(name)) throw new WorkFileError(400, 'Windows 下名称不能包含 < > : " | ? *');
    if (/[. ]$/.test(name)) throw new WorkFileError(400, 'Windows 下名称不能以空格或点结尾');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
      throw new WorkFileError(400, '该名称是 Windows 保留名称');
    }
  }
  return name;
}

interface ExistingEntry {
  rel: string;
  abs: string;
  stat: fs.Stats;
}

async function resolveExisting(ctx: WorkFileContext, rel: string, allowRoot = false): Promise<ExistingEntry> {
  const abs = absOf(ctx, rel);
  await assertInsideWork(ctx, abs, allowRoot);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(abs);
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') {
      throw new WorkFileError(404, `文件或文件夹不存在：${rel || '作品根目录'}`);
    }
    throw err;
  }
  if (stat.isSymbolicLink()) throw new WorkFileError(400, '不支持操作符号链接');
  return { rel, abs, stat };
}

async function resolveDir(ctx: WorkFileContext, rel: string, allowRoot = true): Promise<ExistingEntry> {
  const entry = await resolveExisting(ctx, rel, allowRoot);
  if (!entry.stat.isDirectory()) throw new WorkFileError(400, `不是文件夹：${rel || '作品根目录'}`);
  return entry;
}

async function lstatOrNull(absPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(absPath);
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return null;
    throw err;
  }
}

async function renameViaProvider(ctx: WorkFileContext, fromRel: string, toRel: string): Promise<void> {
  await ctx.loc.provider.rename(providerRelPath(ctx, fromRel), providerRelPath(ctx, toRel));
}

/* -------------------------------------------------------------------------- */
/* 文件树                                                                      */
/* -------------------------------------------------------------------------- */

function classifyFileExt(name: string): TreeNode['type'] {
  const ext = path.extname(name).toLowerCase();
  if (supportedMediaExtList.includes(ext)) return 'audio';
  if (supportedImageExtList.includes(ext)) return 'image';
  if (supportedSubtitleExtList.includes(ext) || ext === '.txt') return 'text';
  return 'other';
}

function relativeToWork(workRelPath: string, relPath: string): string {
  if (!workRelPath) return relPath;
  const prefix = workRelPath.replace(/\/+$/, '') + '/';
  return relPath.startsWith(prefix) ? relPath.slice(prefix.length) : relPath;
}

function collectTrackedNodes(tree: TreeNode[], target: Map<string, TreeNode>): void {
  for (const node of tree) {
    if (node.type === 'folder') {
      if (node.children) collectTrackedNodes(node.children, target);
    } else if (node.relPath) {
      target.set(node.relPath, node);
    }
  }
}

function fileManageUrls(workId: number, rel: string): Pick<TreeNode, 'downloadUrl' | 'contentUrl'> {
  const encoded = encodeURIComponent(rel);
  return {
    downloadUrl: `/api/files/${workId}/download?path=${encoded}`,
    contentUrl: `/api/files/${workId}/content?path=${encoded}`,
  };
}

async function buildDiskTree(
  ctx: WorkFileContext,
  relDir: string,
  tracked: Map<string, TreeNode>,
): Promise<TreeNode[]> {
  const entries = await ctx.loc.provider.list(providerRelPath(ctx, relDir));
  const nodes: TreeNode[] = [];

  for (const entry of entries) {
    const rel = relativeToWork(ctx.loc.workRelPath, entry.relPath);

    if (entry.isDir) {
      nodes.push({
        type: 'folder',
        title: entry.name,
        relPath: rel,
        children: await buildDiskTree(ctx, rel, tracked),
      });
      continue;
    }

    const trackedNode = tracked.get(rel);
    const node: TreeNode = {
      type: trackedNode ? trackedNode.type : classifyFileExt(entry.name),
      title: entry.name,
      relPath: rel,
      size: entry.size,
      ...fileManageUrls(ctx.workId, rel),
    };
    if (trackedNode) {
      node.hash = trackedNode.hash;
      node.subtitle = trackedNode.subtitle;
      node.duration = trackedNode.duration;
      node.workTitle = trackedNode.workTitle;
      node.mediaStreamUrl = trackedNode.mediaStreamUrl;
      node.mediaDownloadUrl = trackedNode.mediaDownloadUrl;
    } else {
      node.untracked = true;
    }
    nodes.push(node);
  }

  return nodes;
}

export interface WorkTreeResult {
  workId: number;
  title: string;
  rootFolder: string;
  dir: string;
  writable: boolean;
  tree: TreeNode[];
}

/**
 * 作品文件树。
 *
 * 本地库从磁盘真实枚举（包含空文件夹、未入库的扩展名），再把 t_track 的 hash/时长
 * 合并进同名节点；远程库保持原 /tracks 行为，只用 t_track 构树（不逐目录访问网盘）。
 */
export async function getWorkFileTree(workId: number): Promise<WorkTreeResult> {
  const ctx = await loadWorkContext(workId, { requireLocal: false });
  const tracks = await getTrackList(workId, ctx.loc, { sync: true });
  const trackTree = toTree(tracks, ctx.work.title, ctx.work.dir, ctx.loc.rootFolderName);
  naturalSortTree(trackTree);

  const isLocalWritable = ctx.loc.writable && ctx.loc.provider.kind === 'local' && !!ctx.rootAbs;
  let tree = trackTree;
  if (isLocalWritable) {
    const tracked = new Map<string, TreeNode>();
    collectTrackedNodes(trackTree, tracked);
    tree = await buildDiskTree(ctx, '', tracked);
    naturalSortTree(tree);
  }

  const importantPathArr = getMaxAudioFileFolderForExtensions(tree, config.importantWorkTreeOption);
  assignImportantPathFlag(tree, importantPathArr);

  if (rowsMissingDuration(await getTrackRows(workId))) {
    enqueueWorkScan(workId, { priority: true, reason: 'tracks-query' });
  }

  return {
    workId,
    title: ctx.work.title,
    rootFolder: ctx.loc.rootFolderName,
    dir: ctx.work.dir,
    writable: isLocalWritable,
    tree,
  };
}

/* -------------------------------------------------------------------------- */
/* 操作后的数据对账                                                            */
/* -------------------------------------------------------------------------- */

async function finalizeChange(
  ctx: WorkFileContext,
  options: { mappings?: RelPathMapping[]; deleted?: string[] } = {},
): Promise<WorkFileChangeResult> {
  // 原地搬运路径失败（例如唯一约束冲突）不能影响已经完成的磁盘操作：
  // 退化为 syncWorkTracks 的全量对账，代价只是 hash 漂移。
  if (options.mappings && options.mappings.length > 0) {
    try {
      await applyWorkRelPathMappings(ctx.workId, options.mappings);
    } catch (err) {
      console.error('[workFiles] 更新 t_track / t_translate_task 路径失败，改为全量同步：', err);
    }
  }
  if (options.deleted && options.deleted.length > 0) {
    try {
      await deleteTranslateTasksUnder(ctx.workId, options.deleted);
    } catch (err) {
      console.error('[workFiles] 清理已删除文件的翻译任务失败：', err);
    }
  }

  const oldMemo = parseWorkMemo(ctx.work.memo);
  const { memo } = await scrapeWorkMemoLight(ctx.loc);
  await setWorkMemo(ctx.workId, memo);
  await updateWorkLocalLyricStatus(!!memo.isContainLyric, String(ctx.work.lyric_status || ''), ctx.workId);
  await syncWorkTracks(ctx.workId, ctx.loc);
  await migrateDurationsFromMemo(ctx.workId, oldMemo);

  const rows = await getTrackRows(ctx.workId);
  const workScanQueued = rowsMissingDuration(rows);
  if (workScanQueued) {
    enqueueWorkScan(ctx.workId, { priority: true, reason: 'manual-rescan' });
  }
  return { memo, workScanQueued };
}

/* -------------------------------------------------------------------------- */
/* 重命名 / 新建文件夹                                                         */
/* -------------------------------------------------------------------------- */

export interface RenameResult extends WorkFileChangeResult {
  path: string;
  changed: boolean;
  isDir: boolean;
}

export async function renameWorkEntry(workId: number, rawPath: unknown, rawName: unknown): Promise<RenameResult> {
  const ctx = await loadLocalWorkContext(workId);
  const rel = normalizeWorkRelPath(rawPath);
  const newName = validateEntryName(rawName);
  const src = await resolveExisting(ctx, rel);
  const parentRel = dirnameRel(rel);
  const targetRel = joinRel(parentRel, newName);
  const targetAbs = absOf(ctx, targetRel);
  await assertInsideWork(ctx, targetAbs);

  const isDir = src.stat.isDirectory();
  if (src.abs === targetAbs) {
    return { path: rel, changed: false, isDir, workScanQueued: false };
  }

  const exists = await lstatOrNull(targetAbs);
  if (exists) {
    const sameInode = !!(exists.ino && src.stat.ino && exists.ino === src.stat.ino && exists.dev === src.stat.dev);
    const caseOnly = (sameInode || (process.platform !== 'linux' && src.abs.toLowerCase() === targetAbs.toLowerCase()));
    if (!caseOnly) {
      throw new WorkFileError(409, `目标名称已存在：${newName}`);
    }
    // 仅大小写变化：Windows/macOS 上直接 rename 会撞到自身，先改成临时名再改成目标名
    const tempRel = joinRel(parentRel, `.kikoeru-rename-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await renameViaProvider(ctx, rel, tempRel);
    try {
      await renameViaProvider(ctx, tempRel, targetRel);
    } catch (err) {
      await renameViaProvider(ctx, tempRel, rel).catch(() => { /* 回滚失败只能保留临时名 */ });
      throw err;
    }
  } else {
    await renameViaProvider(ctx, rel, targetRel);
  }

  const result = await finalizeChange(ctx, { mappings: [{ from: rel, to: targetRel }] });
  return { path: targetRel, changed: true, isDir, ...result };
}

export async function createWorkDir(workId: number, rawParent: unknown, rawName: unknown): Promise<{ path: string }> {
  const ctx = await loadLocalWorkContext(workId);
  const parentRel = normalizeWorkRelPath(rawParent ?? '', true);
  const name = validateEntryName(rawName);
  await resolveDir(ctx, parentRel);
  const targetRel = joinRel(parentRel, name);
  const targetAbs = absOf(ctx, targetRel);
  await assertInsideWork(ctx, targetAbs);

  if (await lstatOrNull(targetAbs)) {
    throw new WorkFileError(409, `文件夹已存在：${name}`);
  }
  await fs.promises.mkdir(targetAbs);
  return { path: targetRel };
}

/* -------------------------------------------------------------------------- */
/* 移动 / 拷贝 / 删除                                                          */
/* -------------------------------------------------------------------------- */

export interface BatchItemResult {
  path: string;
  from?: string;
  isDir?: boolean;
}

export interface BatchItemError {
  path: string;
  error: string;
}

export interface BatchResult extends WorkFileChangeResult {
  success: boolean;
  results: BatchItemResult[];
  errors: BatchItemError[];
}

function normalizePathArray(input: unknown, field: string): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new WorkFileError(400, `${field} 不能为空`);
  }
  const result: string[] = [];
  for (const item of input) {
    const rel = normalizeWorkRelPath(item);
    if (!result.includes(rel)) result.push(rel);
  }
  if (result.length === 0) throw new WorkFileError(400, `${field} 不能为空`);
  return result;
}

/** 去掉被父目录覆盖的子路径，避免批量操作时父子同时处理 */
function dropNestedPaths(paths: string[]): string[] {
  return paths.filter((item) => !paths.some((other) => other !== item && item.startsWith(other + '/')));
}

function describeBatchError(err: unknown): string {
  if (err instanceof WorkFileError) return err.message;
  const code = (err as { code?: string }).code;
  if (code === 'EEXIST') return '目标位置已存在同名项';
  if (code === 'ENOENT') return '文件或文件夹不存在';
  if (code === 'EACCES' || code === 'EPERM') return '没有权限操作该文件';
  return (err as Error).message || String(err);
}

export async function moveOrCopyWorkEntries(
  workId: number,
  rawPaths: unknown,
  rawTarget: unknown,
  copy: boolean,
): Promise<BatchResult> {
  const ctx = await loadLocalWorkContext(workId);
  const paths = dropNestedPaths(normalizePathArray(rawPaths, 'paths'));
  const targetRel = normalizeWorkRelPath(rawTarget ?? '', true);
  await resolveDir(ctx, targetRel);

  const results: BatchItemResult[] = [];
  const errors: BatchItemError[] = [];
  const mappings: RelPathMapping[] = [];

  for (const rel of paths) {
    try {
      const src = await resolveExisting(ctx, rel);
      const parentRel = dirnameRel(rel);
      const itemName = path.posix.basename(rel);

      if (targetRel === rel) {
        throw new WorkFileError(400, '目标文件夹不能是源文件夹自身');
      }
      if (src.stat.isDirectory() && targetRel.startsWith(rel + '/')) {
        throw new WorkFileError(400, '不能把文件夹移动/复制到它自己的子文件夹');
      }
      if (targetRel === parentRel) {
        throw new WorkFileError(400, copy ? '目标位置就是当前所在文件夹' : '目标位置与当前位置相同');
      }

      const destRel = joinRel(targetRel, itemName);
      const destAbs = absOf(ctx, destRel);
      await assertInsideWork(ctx, destAbs);
      if (await lstatOrNull(destAbs)) {
        throw new WorkFileError(409, `目标位置已存在同名项：${itemName}`);
      }

      if (copy) {
        await fs.promises.cp(src.abs, destAbs, {
          recursive: src.stat.isDirectory(),
          force: false,
          errorOnExist: true,
          preserveTimestamps: true,
        });
      } else {
        await renameViaProvider(ctx, rel, destRel);
        mappings.push({ from: rel, to: destRel });
      }

      results.push({ path: destRel, from: rel, isDir: src.stat.isDirectory() });
    } catch (err) {
      errors.push({ path: rel, error: describeBatchError(err) });
    }
  }

  if (results.length === 0) {
    return { success: false, results, errors, workScanQueued: false };
  }

  const final = await finalizeChange(ctx, { mappings });
  return { success: errors.length === 0, results, errors, ...final };
}

export async function deleteWorkEntries(
  workId: number,
  rawPaths: unknown,
  recursive: boolean,
): Promise<BatchResult> {
  const ctx = await loadLocalWorkContext(workId);
  const paths = dropNestedPaths(normalizePathArray(rawPaths, 'paths'));

  const results: BatchItemResult[] = [];
  const errors: BatchItemError[] = [];
  const deleted: string[] = [];

  for (const rel of paths) {
    try {
      const src = await resolveExisting(ctx, rel);
      if (src.stat.isDirectory()) {
        if (!recursive) {
          const children = await fs.promises.readdir(src.abs);
          if (children.length > 0) {
            throw new WorkFileError(400, '文件夹非空，需要确认递归删除');
          }
          await fs.promises.rmdir(src.abs);
        } else {
          await fs.promises.rm(src.abs, { recursive: true, force: false });
        }
      } else {
        await fs.promises.unlink(src.abs);
      }
      deleted.push(rel);
      results.push({ path: rel, isDir: src.stat.isDirectory() });
    } catch (err) {
      errors.push({ path: rel, error: describeBatchError(err) });
    }
  }

  if (deleted.length === 0) {
    return { success: false, results, errors, workScanQueued: false };
  }

  const final = await finalizeChange(ctx, { deleted });
  return { success: errors.length === 0, results, errors, ...final };
}

/* -------------------------------------------------------------------------- */
/* 上传                                                                        */
/* -------------------------------------------------------------------------- */

export type UploadConflictMode = 'rename' | 'overwrite' | 'error';

export interface UploadTempFile {
  path: string;
  originalname: string;
  size: number;
}

export interface UploadedFileResult {
  originalName: string;
  name: string;
  path: string;
  size: number;
}

export interface UploadResult extends WorkFileChangeResult {
  success: boolean;
  files: UploadedFileResult[];
  errors: Array<{ name: string; error: string }>;
}

function parseUploadConflictMode(raw: unknown): UploadConflictMode {
  if (raw === undefined || raw === null || raw === '') return 'rename';
  if (raw === 'rename' || raw === 'overwrite' || raw === 'error') return raw;
  throw new WorkFileError(400, 'onConflict 仅支持 rename / overwrite / error');
}

/**
 * multer/busboy 1.x 默认把 multipart 文件名按 latin1 解释，
 * 中文/日文 UTF-8 文件名会变成 mojibake。这里做一次「latin1 → utf8」还原；
 * 已经是正常 UTF-8 的名字（解码后出现替换符）则保持原样。
 */
function decodeUploadName(raw: string): string {
  if (!raw) return '';
  if (Buffer.byteLength(raw, 'utf8') === raw.length) return raw;
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  if (decoded.includes('\uFFFD')) return raw;
  return decoded;
}

function sanitizeUploadName(raw: string): string {
  let name = decodeUploadName(raw).normalize('NFC');
  name = process.platform === 'win32' ? name.replace(/^.*[\\/]/, '') : name.replace(/^.*\//, '');
  name = Array.from(name).map((ch) => (hasControlChars(ch) ? '_' : ch)).join('').trim();

  if (process.platform === 'win32') {
    name = name.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) name = '_' + name;
  }
  if (!name || name === '.' || name === '..') {
    throw new WorkFileError(400, '文件名无效');
  }

  const parsed = path.parse(name);
  if (Buffer.byteLength(name, 'utf8') > 255) {
    let base = parsed.name;
    const ext = parsed.ext;
    while (base && Buffer.byteLength(base + ext, 'utf8') > 255) base = base.slice(0, -1);
    name = (base || 'file') + ext;
  }
  return name;
}

async function uniqueNameInDir(dirAbs: string, name: string): Promise<string> {
  const parsed = path.parse(name);
  for (let i = 0; i < 1000; i += 1) {
    const candidate = i === 0 ? name : `${parsed.name} (${i})${parsed.ext}`;
    if (!(await lstatOrNull(path.join(dirAbs, candidate)))) return candidate;
  }
  throw new WorkFileError(409, `同名文件过多：${name}`);
}

async function moveTempFile(tempPath: string, destAbs: string, overwrite = false): Promise<void> {
  if (!overwrite) {
    try {
      await fs.promises.link(tempPath, destAbs);
      await fs.promises.unlink(tempPath);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'EEXIST') {
        throw new WorkFileError(409, `目标位置已存在同名项：${path.basename(destAbs)}`);
      }
      if (
        code === 'EXDEV' ||
        code === 'EPERM' ||
        code === 'EACCES' ||
        code === 'ENOSYS' ||
        code === 'ENOTSUP' ||
        code === 'EOPNOTSUPP'
      ) {
        try {
          await fs.promises.copyFile(tempPath, destAbs, fs.constants.COPYFILE_EXCL);
        } catch (copyErr) {
          if ((copyErr as { code?: string }).code === 'EEXIST') {
            throw new WorkFileError(409, `目标位置已存在同名项：${path.basename(destAbs)}`);
          }
          throw copyErr;
        }
        await fs.promises.unlink(tempPath);
        return;
      }
      throw err;
    }
  }
  try {
    await fs.promises.rename(tempPath, destAbs);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'EEXIST' || code === 'EPERM') {
      // Windows 下 rename 覆盖已存在文件可能报 EEXIST/EPERM，先删后移
      await fs.promises.unlink(destAbs);
      await fs.promises.rename(tempPath, destAbs);
      return;
    }
    if (code !== 'EXDEV') throw err;
    await fs.promises.copyFile(tempPath, destAbs);
    await fs.promises.unlink(tempPath);
  }
}

export async function uploadWorkFiles(
  workId: number,
  rawTarget: unknown,
  files: UploadTempFile[],
  rawOnConflict?: unknown,
): Promise<UploadResult> {
  const ctx = await loadLocalWorkContext(workId);
  if (!Array.isArray(files) || files.length === 0) {
    throw new WorkFileError(400, '没有收到上传文件');
  }
  const onConflict = parseUploadConflictMode(rawOnConflict);
  const targetRel = normalizeWorkRelPath(rawTarget ?? '', true);
  await resolveDir(ctx, targetRel);

  const saved: UploadedFileResult[] = [];
  const errors: Array<{ name: string; error: string }> = [];

  for (const file of files) {
    const originalName = file.originalname || path.basename(file.path || '');
    try {
      if (!file.path) throw new WorkFileError(400, '上传文件缺少临时路径');
      const name = sanitizeUploadName(originalName);
      const targetDirAbs = absOf(ctx, targetRel);
      let finalName = name;
      let overwrite = false;
      if (onConflict === 'rename') {
        finalName = await uniqueNameInDir(targetDirAbs, name);
      } else {
        const existing = await lstatOrNull(path.join(targetDirAbs, name));
        if (existing) {
          if (onConflict === 'error') {
            throw new WorkFileError(409, `目标位置已存在同名项：${name}`);
          }
          if (existing.isDirectory() || existing.isSymbolicLink()) {
            throw new WorkFileError(409, `目标位置已存在同名文件夹或符号链接：${name}`);
          }
          overwrite = true;
        }
      }
      const destRel = joinRel(targetRel, finalName);
      const destAbs = absOf(ctx, destRel);
      await assertInsideWork(ctx, destAbs);
      await moveTempFile(file.path, destAbs, overwrite);
      saved.push({ originalName, name: finalName, path: destRel, size: file.size || 0 });
    } catch (err) {
      errors.push({ name: originalName, error: describeBatchError(err) });
    } finally {
      // rename 成功后临时文件已不存在；失败/跨盘复制后这里兜底清理
      await fs.promises.unlink(file.path).catch(() => { /* 临时文件可能已被移走 */ });
    }
  }

  if (saved.length === 0) {
    return { success: false, files: saved, errors, workScanQueued: false };
  }

  const final = await finalizeChange(ctx);
  return { success: errors.length === 0, files: saved, errors, ...final };
}

/* -------------------------------------------------------------------------- */
/* GBK 乱码修复                                                                */
/* -------------------------------------------------------------------------- */

export type GbkPlanStatus = 'ok' | 'conflict';

export interface GbkPlanItem {
  /** 相对作品目录的旧路径 */
  from: string;
  /** 预期的新路径；conflict 时等于 from */
  to: string;
  /** 当前名称 */
  currentName: string;
  /** 转换后的名称；conflict 时仍会给出，供用户判断 */
  proposedName: string;
  isDir: boolean;
  status: GbkPlanStatus;
  reason?: string;
}

export interface GbkFixResult extends WorkFileChangeResult {
  dryRun: boolean;
  items: GbkPlanItem[];
  applied: number;
  errors: BatchItemError[];
}

const GBK_REPLACEMENT_CHAR = '\uFFFD';
const HALFWIDTH_KATAKANA = /[\uFF61-\uFF9F]/;

/**
 * 计算「GBK 误解码成 Shift-JIS」后的正确名称。
 *
 * 旧实现对所有名字无条件 encode('gbk')/decode('shift-jis')，正常日文名会被改坏。
 * 这里加两道保护：
 *  1. 名字必须是合法 GBK（encode 后 decode 能还原），否则 iconv 已经用 `?` 替换过；
 *  2. 转换结果不能含半角假名——这是「把正常日文/中文名反向转换」的典型特征
 *     （例如 日本語 → ﾈﾕｱｾﾕZ）。真正的乱码名（擔杮岅）转换结果是正常全角日文。
 *
 * 返回 null 表示「不建议转换」。
 */
export function proposeGbkName(name: string): string | null {
  try {
    const gbkBytes = iconv.encode(name, 'gbk');
    if (iconv.decode(gbkBytes, 'gbk') !== name) return null;
    const converted = iconv.decode(gbkBytes, 'shift-jis');
    if (!converted || converted === name) return null;
    if (converted.includes(GBK_REPLACEMENT_CHAR)) return null;
    if (HALFWIDTH_KATAKANA.test(converted)) return null;
    if (hasControlChars(converted)) return null;
    if (converted.includes('/') || converted.includes('\\')) return null;
    return converted;
  } catch {
    return null;
  }
}

interface GbkDecision {
  name: string;
  oldRel: string;
  isDir: boolean;
  desiredName: string;
  proposedName: string | null;
  status: GbkPlanStatus;
  reason?: string;
}

/**
 * 目录是否需要继续向下扫描。
 *
 * 选中单个文件时没必要递归整个作品：只有当目录是「选中路径的祖先」或
 * 「选中文件夹的后代」时才进入。整个作品修复（prefixes 含 ''）始终返回 true。
 */
function dirMayContainSelection(dirRel: string, prefixes: string[], exact: Set<string>): boolean {
  if (!dirRel) return true;
  if (prefixes.some((prefix) => prefix === '')) return true;
  if (prefixes.some((prefix) => prefix === dirRel || prefix.startsWith(dirRel + '/'))) return true;
  if (prefixes.some((prefix) => dirRel.startsWith(prefix + '/'))) return true;
  for (const item of exact) {
    if (item === dirRel || item.startsWith(dirRel + '/')) return true;
  }
  return false;
}

async function planDirectoryGbk(
  ctx: WorkFileContext,
  oldDirRel: string,
  finalDirRel: string,
  prefixes: string[],
  exact: Set<string>,
  items: GbkPlanItem[],
): Promise<void> {
  if (!dirMayContainSelection(oldDirRel, prefixes, exact)) return;

  const entries = await ctx.loc.provider.list(providerRelPath(ctx, oldDirRel));

  const isEligible = (rel: string): boolean => {
    if (exact.has(rel)) return true;
    return prefixes.some((prefix) => prefix === '' || rel === prefix || rel.startsWith(prefix + '/'));
  };

  const decisions: GbkDecision[] = entries.map((entry) => {
    const oldRel = joinRel(oldDirRel, entry.name);
    const proposed = isEligible(oldRel) ? proposeGbkName(entry.name) : null;
    return {
      name: entry.name,
      oldRel,
      isDir: entry.isDir,
      desiredName: proposed || entry.name,
      proposedName: proposed,
      status: 'ok',
    };
  });

  const nameCounts = new Map<string, number>();
  for (const decision of decisions) {
    nameCounts.set(decision.desiredName, (nameCounts.get(decision.desiredName) || 0) + 1);
  }

  for (const decision of decisions) {
    if (!decision.proposedName) continue;
    if ((nameCounts.get(decision.desiredName) || 0) > 1) {
      decision.status = 'conflict';
      decision.reason = '同一文件夹内有多个文件会转换为相同名称';
      decision.desiredName = decision.name;
      continue;
    }
    const targetAbs = absOf(ctx, joinRel(oldDirRel, decision.desiredName));
    const existing = await lstatOrNull(targetAbs);
    if (existing) {
      const caseOnly = decision.name.toLowerCase() === decision.desiredName.toLowerCase();
      if (!caseOnly) {
        decision.status = 'conflict';
        decision.reason = '目标名称已存在';
        decision.desiredName = decision.name;
      }
    }
  }

  for (const decision of decisions) {
    const finalChildRel = joinRel(finalDirRel, decision.desiredName);
    if (decision.isDir) {
      await planDirectoryGbk(ctx, decision.oldRel, finalChildRel, prefixes, exact, items);
    }
    if (decision.proposedName) {
      const ok = decision.status === 'ok';
      items.push({
        from: decision.oldRel,
        to: ok ? finalChildRel : decision.oldRel,
        currentName: decision.name,
        proposedName: decision.proposedName,
        isDir: decision.isDir,
        status: decision.status,
        reason: decision.reason,
      });
    }
  }
}

function depthOf(rel: string): number {
  return rel ? rel.split('/').length : 0;
}

/**
 * 修复单个文件/文件夹（或其内部）的 GBK 乱码名称。
 *
 * @param rawPaths 相对作品目录的路径数组；空数组 = 整个作品（作品根目录本身不改名）
 * @param dryRun   true 时只返回预览，不改磁盘/数据库
 */
export async function fixWorkNamesGbk(
  workId: number,
  rawPaths: unknown,
  dryRun: boolean,
): Promise<GbkFixResult> {
  const ctx = await loadLocalWorkContext(workId);

  let prefixes: string[];
  let exact = new Set<string>();
  if (rawPaths === undefined || rawPaths === null || (Array.isArray(rawPaths) && rawPaths.length === 0)) {
    // 整个作品：所有后代都参与，但作品根目录自身不改名
    prefixes = [''];
  } else {
    // 允许前端把作品根目录（''）也作为「整个作品」传入
    const selections = dropNestedPaths(normalizePathArrayWithRoot(rawPaths))
      .filter((rel) => rel !== '');
    if (selections.length === 0) {
      prefixes = [''];
    } else {
      for (const rel of selections) {
        await resolveExisting(ctx, rel);
      }
      prefixes = selections;
      exact = new Set(selections);
    }
  }

  const items: GbkPlanItem[] = [];
  await planDirectoryGbk(ctx, '', '', prefixes, exact, items);

  if (dryRun || items.filter((item) => item.status === 'ok').length === 0) {
    return { dryRun, items, applied: 0, errors: [], workScanQueued: false };
  }

  const okItems = items
    .filter((item) => item.status === 'ok')
    .slice()
    .sort((a, b) => depthOf(b.from) - depthOf(a.from));

  const mappings: RelPathMapping[] = [];
  const errors: BatchItemError[] = [];

  for (const item of okItems) {
    const parentRel = dirnameRel(item.from);
    const physicalTo = joinRel(parentRel, item.proposedName);
    try {
      await renameViaProvider(ctx, item.from, physicalTo);
      mappings.push({ from: item.from, to: item.to });
    } catch (err) {
      errors.push({ path: item.from, error: describeBatchError(err) });
    }
  }

  // 只要有一项失败，最终路径就可能与计划不一致：放弃映射，交给 syncWorkTracks 全量对账
  const final = await finalizeChange(ctx, { mappings: errors.length === 0 ? mappings : [] });
  return {
    dryRun,
    items,
    // 即使部分失败，已经成功的重命名也要如实报告；数据库交给 syncWorkTracks 全量对账
    applied: mappings.length,
    errors,
    ...final,
  };
}

/** GBK 修复允许传作品根目录（表示整个作品），这里单独放宽 */
function normalizePathArrayWithRoot(input: unknown): string[] {
  if (!Array.isArray(input)) throw new WorkFileError(400, 'paths 必须是数组');
  const result: string[] = [];
  for (const item of input) {
    const rel = normalizeWorkRelPath(item, true);
    if (!result.includes(rel)) result.push(rel);
  }
  if (result.length === 0) throw new WorkFileError(400, 'paths 不能为空');
  return result;
}

/* -------------------------------------------------------------------------- */
/* 任意文件下载 / 内联预览                                                     */
/* -------------------------------------------------------------------------- */

export interface WorkFileTargetResult {
  target: MediaTarget;
  name: string;
  size: number;
}

/** 文件管理下载/预览：本地库返回绝对路径，远程库返回签名直链 */
export async function resolveWorkFileTarget(
  workId: number,
  rawPath: unknown,
  mode: 'stream' | 'download',
): Promise<WorkFileTargetResult> {
  const ctx = await loadWorkContext(workId, { requireLocal: false });
  const rel = normalizeWorkRelPath(rawPath);
  const name = path.posix.basename(rel);

  if (ctx.rootAbs) {
    const abs = absOf(ctx, rel);
    await assertInsideWork(ctx, abs);
    const stat = await fs.promises.lstat(abs);
    if (stat.isSymbolicLink()) throw new WorkFileError(400, '不支持下载符号链接');
    if (!stat.isFile()) throw new WorkFileError(400, `不是文件：${rel}`);
    return { target: { type: 'local', path: abs }, name, size: stat.size };
  }

  const providerRel = providerRelPath(ctx, rel);
  const stat = await ctx.loc.provider.stat(providerRel);
  if (!stat || stat.isDir) throw new WorkFileError(404, `文件不存在：${rel}`);
  const target = await ctx.loc.provider.resolveMedia(providerRel, mode);
  return { target, name, size: stat.size };
}
