import express from 'express';
import fs from 'fs';
import os from 'os';
import multer from 'multer';
import { body, param, query } from 'express-validator';
import { config } from '../config';
import {
  PlaylistError,
  addWorksToPlaylist,
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  getPlaylistCover,
  getPlaylistWorks,
  listPlaylists,
  removeWorkFromPlaylist,
  reorderPlaylistWorks,
  serializePlaylist,
  setPlaylistCover,
  updatePlaylist,
} from '../database/playlistStore';
import {
  MAX_PLAYLIST_COVER_BYTES,
  PlaylistCoverError,
  removeAllPlaylistCoverFiles,
  removePlaylistCoverFile,
  resolvePlaylistCoverPath,
  savePlaylistCover,
} from '../filesystem/playlistCover';
import normalize from './utils/normalize';
import strftime from './utils/strftime';
import { isValidRequest } from './utils/validate';

const router = express.Router();
const MAX_ADD_WORKS_PER_REQUEST = 100;
const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: MAX_PLAYLIST_COVER_BYTES },
});

type RequestWithUser = express.Request & { user?: { name: string; group: string } };

function currentUsername(req: RequestWithUser): string {
  return config.auth ? req.user.name : 'admin';
}

function formatDateTime(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return strftime('%F %H:%M:%S', value);
  return String(value);
}

function serializePlaylistWithDates(row: Parameters<typeof serializePlaylist>[0]) {
  return {
    ...serializePlaylist(row),
    createdAt: formatDateTime(row.created_at),
    updatedAt: formatDateTime(row.updated_at),
  };
}

function sendError(res: express.Response, err: unknown) {
  if (err instanceof PlaylistError || err instanceof PlaylistCoverError) {
    res.status(err.status).send({ error: err.message, ...(err instanceof PlaylistError ? err.extra : {}) });
    return;
  }
  console.error(err);
  res.status(500).send({ error: '服务器错误' });
}

function asyncHandler(fn: (req: RequestWithUser, res: express.Response) => Promise<unknown>) {
  return (req: RequestWithUser, res: express.Response) => {
    fn(req, res).catch((err) => sendError(res, err));
  };
}

function uploadCoverMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  upload.single('file')(req, res, (err: unknown) => {
    const multerError = err as { code?: string; message?: string };
    if (multerError) {
      if (multerError.code === 'LIMIT_FILE_SIZE') {
        res.status(413).send({ error: '封面文件不能超过 5MB' });
        return;
      }
      res.status(400).send({ error: '封面上传失败：' + (multerError.message || '未知错误') });
      return;
    }
    next();
  });
}

// 当前用户的播放列表；可选 workId 查询包含关系
router.get('/',
  query('workId').optional({ nullable: true }).isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const username = currentUsername(req);
    const workId = req.query.workId === undefined ? undefined : Number(req.query.workId);
    const playlists = await listPlaylists(username, workId);
    res.send({
      playlists: playlists.map((p) => ({
        ...serializePlaylistWithDates(p),
        ...(workId === undefined ? {} : { containsWork: Boolean(Number(p.containsWork)) }),
      })),
    });
  }));

// 新建播放列表
router.post('/',
  body('name').isString(),
  body('description').optional({ nullable: true }).isString(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const playlist = await createPlaylist(currentUsername(req), {
      name: req.body.name,
      description: req.body.description,
    });
    res.send({ playlist: serializePlaylistWithDates(playlist) });
  }));

// 列表详情 + 全部作品
router.get('/:id',
  param('id').isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const username = currentUsername(req);
    const playlistId = Number(req.params.id);
    const playlist = await getPlaylist(username, playlistId);
    if (!playlist) throw new PlaylistError(404, '播放列表不存在');

    const works = await getPlaylistWorks(username, playlistId);
    normalize(works as object[], { dateOnly: true });
    for (const work of works) {
      if (work.addedAt) work.addedAt = formatDateTime(work.addedAt);
    }
    res.send({
      playlist: serializePlaylistWithDates(playlist),
      works,
      totalCount: works.length,
    });
  }));

// 修改名称/描述
router.put('/:id',
  param('id').isInt(),
  body('name').optional({ nullable: true }).isString(),
  body('description').optional({ nullable: true }).isString(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const playlist = await updatePlaylist(currentUsername(req), Number(req.params.id), {
      name: req.body.name,
      description: req.body.description,
    });
    res.send({ playlist: serializePlaylistWithDates(playlist) });
  }));

// 删除列表
router.delete('/:id',
  param('id').isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const playlistId = Number(req.params.id);
    await deletePlaylist(currentUsername(req), playlistId);
    // 删除 DB 后清理文件；同时兜底清理该列表可能遗留的旧封面
    removeAllPlaylistCoverFiles(playlistId);
    res.send({ message: '删除播放列表成功' });
  }));

// 批量加作品（幂等）
router.post('/:id/works',
  param('id').isInt(),
  body('workIds').isArray(),
  body('workIds.*').isInt(),
  body('workIds').custom((value: unknown) => {
    if (!Array.isArray(value)) return true;
    if (value.length > MAX_ADD_WORKS_PER_REQUEST) {
      throw new Error(`单次最多添加 ${MAX_ADD_WORKS_PER_REQUEST} 个作品`);
    }
    return true;
  }),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const result = await addWorksToPlaylist(
      currentUsername(req),
      Number(req.params.id),
      (req.body.workIds as Array<number | string>).map((id) => Number(id)),
    );
    res.send(result);
  }));

// 移出一个作品
router.delete('/:id/works/:workId',
  param('id').isInt(),
  param('workId').isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const removed = await removeWorkFromPlaylist(
      currentUsername(req),
      Number(req.params.id),
      Number(req.params.workId),
    );
    res.send({ removed });
  }));

// 提交完整顺序
router.put('/:id/works/order',
  param('id').isInt(),
  body('workIds').isArray(),
  body('workIds.*').isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    await reorderPlaylistWorks(
      currentUsername(req),
      Number(req.params.id),
      (req.body.workIds as Array<number | string>).map((id) => Number(id)),
    );
    res.send({ message: '排序成功' });
  }));

// 自定义封面图片
router.get('/:id/cover',
  param('id').isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const coverFile = await getPlaylistCover(currentUsername(req), Number(req.params.id));
    if (!coverFile) {
      res.status(404).send({ error: '没有自定义封面' });
      return;
    }
    const coverPath = resolvePlaylistCoverPath(coverFile);
    if (!fs.existsSync(coverPath)) {
      res.status(404).send({ error: '封面文件不存在' });
      return;
    }
    res.sendFile(coverPath, (err) => {
      if (err && !res.headersSent) {
        res.status(404).send({ error: '封面文件不存在' });
      }
    });
  }));

// 上传自定义封面（4:3）
router.post('/:id/cover',
  param('id').isInt(),
  uploadCoverMiddleware,
  asyncHandler(async (req: RequestWithUser & { file?: { path: string; mimetype: string } }, res) => {
    if (!isValidRequest(req, res)) {
      if (req.file) fs.rmSync(req.file.path, { force: true });
      return;
    }
    const tempPath = req.file?.path;
    let newCoverFile: string | null = null;
    try {
      if (!tempPath) throw new PlaylistCoverError(400, '请选择封面图片');
      const playlistId = Number(req.params.id);
      const username = currentUsername(req);
      // 先确认列表归属，避免把文件写到别人的列表目录
      const playlist = await getPlaylist(username, playlistId);
      if (!playlist) throw new PlaylistError(404, '播放列表不存在');

      newCoverFile = await savePlaylistCover(playlistId, tempPath, req.file?.mimetype);
      const { playlist: updated, oldCoverFile } = await setPlaylistCover(username, playlistId, newCoverFile);
      if (oldCoverFile) removePlaylistCoverFile(oldCoverFile);
      res.send({ playlist: serializePlaylistWithDates(updated) });
    } catch (err) {
      if (newCoverFile) removePlaylistCoverFile(newCoverFile);
      sendError(res, err);
    } finally {
      if (tempPath) fs.rmSync(tempPath, { force: true });
    }
  }));

// 恢复默认封面
router.delete('/:id/cover',
  param('id').isInt(),
  asyncHandler(async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const username = currentUsername(req);
    const playlistId = Number(req.params.id);
    const playlist = await getPlaylist(username, playlistId);
    if (!playlist) throw new PlaylistError(404, '播放列表不存在');
    const { playlist: updated } = await setPlaylistCover(username, playlistId, null);
    if (playlist.cover_file) removePlaylistCoverFile(playlist.cover_file);
    res.send({ playlist: serializePlaylistWithDates(updated) });
  }));

export default router;
