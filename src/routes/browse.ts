import express from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { config, CREDENTIAL_PLACEHOLDER } from '../config';
import { OpenListProvider } from '../filesystem/backend/openlistProvider';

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
    const code = (err as { code?: string }).code;

    // 用户填的路径不存在/没权限时不要只报错：回退到主目录，让选择器依然可用
    const fallback = os.homedir();
    if (target !== fallback && (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM')) {
      const reason = code === 'ENOENT' ? '路径不存在'
        : code === 'ENOTDIR' ? '不是文件夹'
        : '没有访问权限';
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

    const reason = code === 'ENOENT' ? '路径不存在'
      : code === 'ENOTDIR' ? '不是文件夹'
      : code === 'EACCES' || code === 'EPERM' ? '没有访问权限'
      : err.message;
    res.status(400).send({ error: `无法读取文件夹 ${target}：${reason}` });
  }
});

// POST /api/browse/openlist  body: { name?, url, username?, password?, path? }
router.post('/openlist', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (denyNonAdmin(req, res)) return;

  const body = (req.body || {}) as { name?: string; url?: string; username?: string; password?: string; path?: string };
  const url = (body.url || '').trim().replace(/\/+$/, '');
  if (!url) {
    res.status(400).send({ error: '请先填写 OpenList 地址.' });
    return;
  }

  // 编辑已有媒体库时，前端拿到的是脱敏占位符，按别名回填真实密码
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

  const targetPath = (body.path || '').trim() || '/';
  const provider = new OpenListProvider('__browse__', {
    name: '__browse__',
    url,
    basePath: targetPath,
    username,
    password,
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
    // init() 校验路径不存在时抛的是 RootFolderNotFoundError（内部用了占位媒体库名，这里换成可读提示）
    let message = err.message;
    if (err.name === 'RootFolderNotFoundError') {
      message = `OpenList 中不存在该路径（或没有访问权限）：${targetPath}`;
    } else if (err.name === 'RemoteAuthError') {
      message = `OpenList 登录失败，请检查用户名与密码（${err.message.replace(/^.*鉴权失败：/, '')}）`;
    }
    res.status(400).send({ error: `无法读取 OpenList 目录：${message}` });
  } finally {
    await provider.dispose().catch(() => { /* 忽略释放错误 */ });
  }
});

export default router;
