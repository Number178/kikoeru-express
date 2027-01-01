/**
 * /api/files/:id/* —— 作品内文件管理（仅本地媒体库）。
 *
 * 路由只做参数转发与错误映射，安全校验/磁盘操作/数据库对账都在
 * filesystem/workFileManager.ts。
 */
import express, { Express } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import multer from 'multer';
import { param } from 'express-validator';
import { config } from '../config';
import { getUserFileWrite } from '../database/db';
import { isValidRequest } from './utils/validate';
import {
  WorkFileError,
  createWorkDir,
  deleteWorkEntries,
  fixWorkNamesGbk,
  getWorkFileTree,
  moveOrCopyWorkEntries,
  renameWorkEntry,
  resolveWorkFileTarget,
  uploadWorkFiles,
} from '../filesystem/workFileManager';

const router = express.Router();

const MAX_UPLOAD_FILES = 200;
const MAX_UPLOAD_FILE_SIZE = 20 * 1024 * 1024 * 1024; // 20GB，仅防止误传超大镜像；实际受磁盘空间限制

const upload = multer({
  dest: path.join(os.tmpdir(), 'kikoeru-workfiles-'),
  limits: {
    files: MAX_UPLOAD_FILES,
    fileSize: MAX_UPLOAD_FILE_SIZE,
  },
});

function sendWorkFileError(res: express.Response, rawErr: unknown): void {
  const err = rawErr as {
    name?: string;
    message?: string;
    status?: number;
    code?: string;
  };

  if (rawErr instanceof WorkFileError) {
    res.status(rawErr.status).send({ error: rawErr.message });
    return;
  }
  if (err.name === 'UnsupportedOnRemoteError') {
    res.status(501).send({ error: err.message, remoteReadonly: true });
    return;
  }
  if (err.name === 'RootFolderNotFoundError') {
    res.status(404).send({ error: err.message });
    return;
  }

  switch (err.code) {
    case 'ENOENT':
      res.status(404).send({ error: '文件或文件夹不存在' });
      return;
    case 'EEXIST':
      res.status(409).send({ error: '目标已存在' });
      return;
    case 'EACCES':
    case 'EPERM':
      res.status(403).send({ error: '没有权限操作该文件或文件夹' });
      return;
    case 'ENOTDIR':
      res.status(400).send({ error: '路径中包含不是文件夹的项' });
      return;
    case 'ENOTEMPTY':
      res.status(409).send({ error: '文件夹非空' });
      return;
    case 'ENOSPC':
      res.status(507).send({ error: '服务器磁盘空间不足' });
      return;
    default:
      break;
  }

  console.error('[workFiles] 文件操作失败：', rawErr);
  res.status(500).send({ error: err.message || '文件操作失败' });
}

type AsyncHandler = (req: express.Request, res: express.Response) => Promise<void>;

function asyncRoute(handler: AsyncHandler): express.RequestHandler {
  return (req, res) => {
    handler(req, res).catch((err) => {
      if (res.headersSent) {
        console.error('[workFiles] 响应已发送后出错：', err);
        return;
      }
      sendWorkFileError(res, err);
    });
  };
}

function workIdOf(req: express.Request): number {
  return parseInt(req.params.id, 10);
}

function bodyOf(req: express.Request): Record<string, unknown> {
  return (req.body || {}) as Record<string, unknown>;
}

/**
 * 判断当前请求用户是否允许调用作品文件写接口：
 * - 未开启用户验证（config.auth === false）时直接放行，不做任何校验；
 * - 开启用户验证时实时读取 t_user.allow_file_write，使开关变更立即生效。
 */
async function canCurrentUserWriteFiles(
  req: express.Request & { user?: { name?: string } },
): Promise<boolean> {
  if (!config.auth) {
    return true;
  }
  const userName = req.user?.name;
  if (!userName) {
    return false;
  }
  return getUserFileWrite(userName);
}

/**
 * 作品文件写接口权限校验中间件；只读接口（tree/download/content）不受拦截。
 */
function requireWorkFileWritePermission(
  req: express.Request & { user?: { name?: string } },
  res: express.Response,
  next: express.NextFunction,
): void {
  canCurrentUserWriteFiles(req)
    .then((allowed) => {
      if (!allowed) {
        res.status(403).send({ error: '当前账号未开启作品文件写入权限' });
        return;
      }
      next();
    })
    .catch((err) => {
      sendWorkFileError(res, err);
    });
}

function uploadMiddleware(req: express.Request, res: express.Response, next: express.NextFunction): void {
  upload.array('files', MAX_UPLOAD_FILES)(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    const multerErr = err as { code?: string; message?: string };
    if (multerErr.code === 'LIMIT_FILE_SIZE') {
      res.status(413).send({ error: `单个文件超过上传大小限制（${Math.round(MAX_UPLOAD_FILE_SIZE / 1024 / 1024 / 1024)}GB）` });
      return;
    }
    if (multerErr.code === 'LIMIT_FILE_COUNT') {
      res.status(413).send({ error: `一次最多上传 ${MAX_UPLOAD_FILES} 个文件` });
      return;
    }
    if (multerErr.code === 'LIMIT_UNEXPECTED_FILE') {
      res.status(400).send({ error: '上传字段名必须为 files' });
      return;
    }
    console.error('[workFiles] 上传解析失败：', err);
    res.status(400).send({ error: `上传解析失败：${multerErr.message || '未知错误'}` });
  });
}

// GET /api/files/:id/tree —— 作品真实文件树（本地库含空文件夹与未入库文件）
router.get('/:id/tree',
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const tree = await getWorkFileTree(workIdOf(req));
    const canWrite = await canCurrentUserWriteFiles(req as express.Request & { user?: { name?: string } });
    res.send({
      ...tree,
      writable: tree.writable && canWrite,
    });
  })
);

// GET /api/files/:id/download?path=... —— 下载任意作品内文件
router.get('/:id/download',
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const result = await resolveWorkFileTarget(workIdOf(req), req.query.path, 'download');
    if (result.target.type === 'redirect') {
      res.redirect(result.target.url);
      return;
    }
    res.download(result.target.path, result.name);
  })
);

// GET /api/files/:id/content?path=... —— 内联预览任意作品内文件（图片/文本）
router.get('/:id/content',
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const result = await resolveWorkFileTarget(workIdOf(req), req.query.path, 'stream');
    if (result.target.type === 'redirect') {
      res.redirect(result.target.url);
      return;
    }
    res.sendFile(result.target.path, {
      headers: {
        'Content-Disposition': 'inline',
      },
    });
  })
);

// POST /api/files/:id/rename  body: { path, newName }
router.post('/:id/rename',
  requireWorkFileWritePermission,
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const body = bodyOf(req);
    res.send(await renameWorkEntry(workIdOf(req), body.path, body.newName));
  })
);

// POST /api/files/:id/mkdir  body: { path: 父目录相对路径, name }
router.post('/:id/mkdir',
  requireWorkFileWritePermission,
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const body = bodyOf(req);
    res.send(await createWorkDir(workIdOf(req), body.path, body.name));
  })
);

// POST /api/files/:id/move  body: { paths: [], target: 目标目录 }
router.post('/:id/move',
  requireWorkFileWritePermission,
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const body = bodyOf(req);
    res.send(await moveOrCopyWorkEntries(workIdOf(req), body.paths, body.target, false));
  })
);

// POST /api/files/:id/copy  body: { paths: [], target: 目标目录 }
router.post('/:id/copy',
  requireWorkFileWritePermission,
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const body = bodyOf(req);
    res.send(await moveOrCopyWorkEntries(workIdOf(req), body.paths, body.target, true));
  })
);

// POST /api/files/:id/delete  body: { paths: [], recursive: boolean }
router.post('/:id/delete',
  requireWorkFileWritePermission,
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const body = bodyOf(req);
    res.send(await deleteWorkEntries(workIdOf(req), body.paths, body.recursive === true));
  })
);

// POST /api/files/:id/upload  multipart: path（目标目录）, onConflict（rename|overwrite|error）, files[]（可多选）
router.post('/:id/upload',
  requireWorkFileWritePermission,
  param('id').isInt(),
  uploadMiddleware,
  asyncRoute(async (req, res) => {
    const uploaded = (req.files || []) as Express.Multer.File[];
    const tempFiles = uploaded.map((file) => ({
      path: file.path,
      originalname: file.originalname,
      size: file.size,
    }));

    if (!isValidRequest(req, res)) {
      await Promise.all(tempFiles.map((file) => fs.promises.unlink(file.path).catch(() => { /* ignore */ })));
      return;
    }

    try {
      const body = bodyOf(req);
      const result = await uploadWorkFiles(workIdOf(req), body.path, tempFiles, body.onConflict);
      res.send(result);
    } catch (err) {
      // 目标目录校验失败等情况下 service 还没来得及逐个清理临时文件
      await Promise.all(tempFiles.map((file) => fs.promises.unlink(file.path).catch(() => { /* ignore */ })));
      throw err;
    }
  })
);

// POST /api/files/:id/fix-gbk  body: { paths: []（空=整个作品）, dryRun: boolean }
router.post('/:id/fix-gbk',
  requireWorkFileWritePermission,
  param('id').isInt(),
  asyncRoute(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const body = bodyOf(req);
    res.send(await fixWorkNamesGbk(workIdOf(req), body.paths, body.dryRun === true));
  })
);

export default router;
