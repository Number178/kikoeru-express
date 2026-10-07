import express from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { config, CREDENTIAL_PLACEHOLDER } from '../config';
import { OpenListProvider } from '../filesystem/backend/openlistProvider';
import { normalizePathErrorCode } from '../filesystem/backend/fsPathErrors';

const router = express.Router();

/**
 * 媒体库根路径的目录浏览（管理后台「添加媒体库」用）。
 *
 *  - `/local`    ：浏览**服务器本机**的目录（只返回文件夹，不返回文件内容）
 *  - `/openlist` ：用表单里填写的地址/账号密码登录 OpenList，浏览其目录树
 *
 * 均为仅 admin 可用；只列出目录名，便于用户点选而不必手输路径。
 * 远程库编辑已有媒体库时，前端提交的密码是脱敏占位符 `******`，这里会按媒体库别名回填真实密码。
 */

const MAX_ENTRIES = 2000;

/** 仅 admin 可访问（与 /api/config/admin 同一套判断） */
function isAdmin(req: express.Request & { user?: { name: string, group: string } }): boolean {
  return !config.auth || req.user.name === 'admin';
}

function denyNonAdmin(req: express.Request & { user?: { name: string, group: string } }, res: express.Response): boolean {
  if (isAdmin(req)) return false;
  res.status(403).send({ error: '只有 admin 账号能浏览文件夹.' });
  return true;
}

/**
 * 选择器的「home」按钮目标路径：
 *  - 本地库 → 用户主目录
 *  - OpenList → 远程根目录 '/'
 */
function homeDir(): string {
  return os.homedir() || '';
}

/** 只列出目录（跟随符号链接），按自然序排序 */
async function listLocalDirs(dirPath: string): Promise<Array<{ name: string, path: string }>> {
  const dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
  const dirs: Array<{ name: string, path: string }> = [];

  for (const entry of dirents) {
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await fs.promises.stat(path.join(dirPath, entry.name))).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    dirs.push({ name: entry.name, path: path.join(dirPath, entry.name) });
    if (dirs.length >= MAX_ENTRIES) break;
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return dirs;
}

function localParent(dirPath: string): string | null {
  const parent = path.dirname(dirPath);
  return parent === dirPath ? null : parent;
}

/** 本地路径不可用的 errno → 给用户看的文案 */
function localErrorReason(code: string | undefined, err: unknown): string {
  if (code === 'ENOENT') return '路径不存在';
  if (code === 'ENOTDIR') return '不是文件夹';
  if (code === 'EACCES' || code === 'EPERM') return '没有访问权限';
  return (err as Error).message;
}

// POST /api/browse/local  body: { path }
router.post('/local', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (denyNonAdmin(req, res)) return;

  const hasRequested = typeof req.body?.path === 'string' && req.body.path.trim().length > 0;
  const requested = hasRequested
    ? req.body.path.trim()
    : (config as unknown as { voiceWorkDefaultPath?: string }).voiceWorkDefaultPath || os.homedir();
  const target = path.resolve(requested);

  try {
    const entries = await listLocalDirs(target);
    res.send({
      path: target,
      parent: localParent(target),
      home: homeDir(),
      entries,
      notice: null,
    });
    return;
  } catch (err) {
    // Windows 上「路径中间某一段是文件」报 ENOENT，先归一成 ENOTDIR，提示才不会退化成「路径不存在」
    const code = await normalizePathErrorCode((err as { code?: string }).code, target);
    const reason = localErrorReason(code, err);

    // 用户填的路径不存在/没权限时不要只报错：回退到主目录，让选择器依然可用
    const fallback = os.homedir();
    if (target !== fallback && (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM')) {
      try {
        const entries = await listLocalDirs(fallback);
        res.send({
          path: fallback,
          parent: localParent(fallback),
          home: homeDir(),
          entries,
          notice: `原路径 ${target} ${reason}，已定位到主目录`,
        });
        return;
      } catch {
        // 主目录也读不了，走下面的统一报错
      }
    }

    res.status(400).send({ error: `无法读取文件夹 ${target}：${reason}` });
  }
});

interface OpenListParams {
  url: string;
  username: string;
  password: string;
  targetPath: string;
}

/** 解析 openlist 入参：编辑已有媒体库时，前端提交的密码是脱敏占位符，按别名回填真实密码 */
function parseOpenListParams(body: { name?: string; url?: string; username?: string; password?: string; path?: string }): OpenListParams | { error: string } {
  const url = (body.url || '').trim().replace(/\/+$/, '');
  if (!url) return { error: '请先填写 OpenList 地址.' };

  let password = body.password || '';
  let username = body.username || '';
  if (password === CREDENTIAL_PLACEHOLDER) {
    const saved = (config.rootFolders || []).find((rf) => rf.name === body.name && rf.type === 'openlist') as
      | { username?: string; password?: string }
      | undefined;
    if (saved) {
      password = saved.password || '';
      if (!username) username = saved.username || '';
    } else {
      password = '';
    }
  }

  return { url, username, password, targetPath: (body.path || '').trim() || '/' };
}

/** 把 provider 抛出的错误转成给用户看的文案 */
function describeOpenListError(err: { name?: string; message: string }, targetPath: string): string {
  if (err.name === 'RootFolderNotFoundError') {
    return `OpenList 中不存在该路径（或没有访问权限）：${targetPath}`;
  }
  if (err.name === 'RemoteAuthError') {
    return `OpenList 登录失败，请检查用户名与密码（${err.message.replace(/^.*鉴权失败：/, '')}）`;
  }
  return err.message;
}

// POST /api/browse/check  body: { mode, path, name?, url?, username?, password? }
// 只校验「该目录是否存在/可访问」，用于添加或编辑媒体库时给出警告
router.post('/check', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (denyNonAdmin(req, res)) return;

  const body = (req.body || {}) as { mode?: string; path?: string; name?: string; url?: string; username?: string; password?: string };
  const mode = body.mode === 'openlist' ? 'openlist' : 'local';
  const rawPath = (body.path || '').trim();

  if (!rawPath) {
    res.send({ ok: false, error: mode === 'openlist' ? '请填写 OpenList 根路径.' : '请填写文件夹绝对路径.' });
    return;
  }

  if (mode === 'local') {
    const target = path.resolve(rawPath);
    try {
      const stat = await fs.promises.stat(target);
      if (!stat.isDirectory()) {
        res.send({ ok: false, path: target, error: `不是文件夹：${target}` });
        return;
      }
      res.send({ ok: true, path: target });
    } catch (err) {
      // 同上：`file/child` 在 Windows 上是 ENOENT，归一后仍提示「不是文件夹」
      const code = await normalizePathErrorCode((err as { code?: string }).code, target);
      res.send({ ok: false, path: target, error: `文件夹不可用：${target}（${localErrorReason(code, err)}）` });
    }
    return;
  }

  const params = parseOpenListParams(body);
  if ('error' in params) {
    res.send({ ok: false, error: params.error });
    return;
  }

  const provider = new OpenListProvider('__browse__', {
    name: '__browse__',
    url: params.url,
    basePath: params.targetPath,
    username: params.username,
    password: params.password,
  });

  try {
    await provider.init(); // 登录 + 校验路径存在
    res.send({ ok: true, path: params.targetPath });
  } catch (err) {
    res.send({ ok: false, path: params.targetPath, error: describeOpenListError(err, params.targetPath) });
  } finally {
    await provider.dispose().catch(() => { /* 忽略释放错误 */ });
  }
});

// POST /api/browse/openlist  body: { name?, url, username?, password?, path? }
router.post('/openlist', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (denyNonAdmin(req, res)) return;

  const params = parseOpenListParams((req.body || {}) as { name?: string; url?: string; username?: string; password?: string; path?: string });
  if ('error' in params) {
    res.status(400).send({ error: params.error });
    return;
  }

  const { targetPath } = params;
  const provider = new OpenListProvider('__browse__', {
    name: '__browse__',
    url: params.url,
    basePath: targetPath,
    username: params.username,
    password: params.password,
  });

  try {
    await provider.init(); // 登录 + 校验该路径存在
    const listed = await provider.list(''); // 列出该路径下的内容
    const entries = listed
      .filter((entry) => entry.isDir)
      .slice(0, MAX_ENTRIES)
      // provider.list() 返回的 relPath 是相对 basePath 的（无前导斜杠），这里拼成完整路径回给前端
      .map((entry) => ({ name: entry.name, path: path.posix.join(targetPath, entry.relPath) }));

    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    const parent = targetPath === '/' ? null : path.posix.dirname(targetPath);
    res.send({ path: targetPath, parent, home: '/', entries });
  } catch (err) {
    res.status(400).send({ error: `无法读取 OpenList 目录：${describeOpenListError(err, targetPath)}` });
  } finally {
    await provider.dispose().catch(() => { /* 忽略释放错误 */ });
  }
});

export default router;
