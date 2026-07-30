import path from 'path';
import { promises as fs } from 'fs';
import express from 'express';
const router = express.Router();
import { param, body } from 'express-validator';
import * as db from '../database/db';
import { config } from '../config';
import { isValidRequest } from './utils/validate';
import { scrapeWorkMemo, ensureIsJsonObject } from '../filesystem/utils';

// 获取作品的绝对路径
async function getWorkPath(workId: number) {
  const work = await db.knex('t_work')
    .select('root_folder', 'dir')
    .where('id', '=', workId)
    .first();

  if (!work) {
    throw new Error('作品不存在');
  }

  const rootFolder = config.rootFolders.find(rf => rf.name === work.root_folder);
  if (!rootFolder) {
    throw new Error(`找不到根文件夹: "${work.root_folder}"`);
  }

  return {
    workPath: path.join(rootFolder.path, work.dir),
    rootFolder,
    work
  };
}

// 验证路径是否在作品目录内（防止目录遍历攻击）
function isPathWithinWork(workPath: string, targetPath: string) {
  const resolvedWorkPath = path.resolve(workPath);
  const resolvedTargetPath = path.resolve(targetPath);
  return resolvedTargetPath.startsWith(resolvedWorkPath + path.sep) ||
         resolvedTargetPath === resolvedWorkPath;
}

// 安全地解析相对路径
function safeJoin(basePath: string, relativePath: string) {
  // 移除开头的 ./ 或 ../
  const normalized = path.normalize(relativePath).replace(/^(\.\.(\/|\\|$))+/, '');
  return path.join(basePath, normalized);
}

// 刷新作品memo（在文件操作后调用）
async function refreshWorkMemo(workId: number, workPath: string, work: { root_folder: string; dir: string; memo?: unknown; lyric_status?: number }) {
  try {
    const memo = await scrapeWorkMemo(workPath, ensureIsJsonObject(work.memo || {}));
    await db.setWorkMemo(workId, memo);
    await db.updateWorkLocalLyricStatus(memo.isContainLyric, String(work.lyric_status || 0), workId);
    return memo;
  } catch (err) {
    console.error('刷新作品memo失败:', err);
    return null;
  }
}

// POST /api/filemanager/rename/:id - 重命名文件或文件夹
router.post('/rename/:id',
  param('id').isInt(),
  body('oldPath').isString().notEmpty(),
  body('newName').isString().notEmpty(),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;

    const workId = parseInt(req.params.id);
    const { oldPath, newName } = req.body;

    try {
      const { workPath, work } = await getWorkPath(workId);
      const oldFullPath = safeJoin(workPath, oldPath);
      const parentDir = path.dirname(oldFullPath);
      const newFullPath = path.join(parentDir, newName);

      // 安全检查
      if (!isPathWithinWork(workPath, oldFullPath)) {
        return res.status(403).send({ error: '非法路径' });
      }
      if (!isPathWithinWork(workPath, newFullPath)) {
        return res.status(403).send({ error: '非法目标路径' });
      }

      // 检查源文件是否存在
      try {
        await fs.access(oldFullPath);
      } catch {
        return res.status(404).send({ error: '源文件不存在' });
      }

      // 检查目标是否已存在
      try {
        await fs.access(newFullPath);
        return res.status(409).send({ error: '目标文件名已存在' });
      } catch {
        // 目标不存在，可以继续
      }

      await fs.rename(oldFullPath, newFullPath);

      // 刷新memo
      const memo = await refreshWorkMemo(workId, workPath, work);

      res.send({
        success: true,
        message: '重命名成功',
        oldPath,
        newName,
        memo
      });
    } catch (err) {
      console.error('重命名失败:', err);
      res.status(500).send({ error: '重命名失败: ' + err.message });
    }
  }
);

// POST /api/filemanager/mkdir/:id - 创建新文件夹
router.post('/mkdir/:id',
  param('id').isInt(),
  body('folderPath').isString().notEmpty(),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;

    const workId = parseInt(req.params.id);
    const { folderPath } = req.body;

    try {
      const { workPath, work } = await getWorkPath(workId);
      const newFolderPath = safeJoin(workPath, folderPath);

      // 安全检查
      if (!isPathWithinWork(workPath, newFolderPath)) {
        return res.status(403).send({ error: '非法路径' });
      }

      // 检查是否已存在
      try {
        await fs.access(newFolderPath);
        return res.status(409).send({ error: '文件夹已存在' });
      } catch {
        // 不存在，可以创建
      }

      await fs.mkdir(newFolderPath, { recursive: true });

      // 刷新memo
      const memo = await refreshWorkMemo(workId, workPath, work);

      res.send({
        success: true,
        message: '文件夹创建成功',
        folderPath,
        memo
      });
    } catch (err) {
      console.error('创建文件夹失败:', err);
      res.status(500).send({ error: '创建文件夹失败: ' + err.message });
    }
  }
);

// POST /api/filemanager/move/:id - 批量移动文件或文件夹
router.post('/move/:id',
  param('id').isInt(),
  body('items').isArray({ min: 1 }),
  body('targetFolder').isString(),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;

    const workId = parseInt(req.params.id);
    const { items, targetFolder } = req.body;

    try {
      const { workPath, work } = await getWorkPath(workId);
      const targetFullPath = safeJoin(workPath, targetFolder);

      // 安全检查：目标文件夹
      if (!isPathWithinWork(workPath, targetFullPath)) {
        return res.status(403).send({ error: '非法目标路径' });
      }

      // 确保目标文件夹存在
      try {
        const stat = await fs.stat(targetFullPath);
        if (!stat.isDirectory()) {
          return res.status(400).send({ error: '目标路径不是文件夹' });
        }
      } catch {
        return res.status(404).send({ error: '目标文件夹不存在' });
      }

      const results = [];
      const errors = [];

      for (const item of items) {
        const { oldPath } = item;
        const oldFullPath = safeJoin(workPath, oldPath);
        const itemName = path.basename(oldPath);
        const newFullPath = path.join(targetFullPath, itemName);

        // 安全检查
        if (!isPathWithinWork(workPath, oldFullPath)) {
          errors.push({ oldPath, error: '非法源路径' });
          continue;
        }

        // 检查源文件是否存在
        try {
          await fs.access(oldFullPath);
        } catch {
          errors.push({ oldPath, error: '源文件不存在' });
          continue;
        }

        // 检查目标是否已存在
        try {
          await fs.access(newFullPath);
          errors.push({ oldPath, error: '目标位置已存在同名文件' });
          continue;
        } catch {
          // 目标不存在，可以继续
        }

        try {
          await fs.rename(oldFullPath, newFullPath);
          results.push({ oldPath, newPath: path.join(targetFolder, itemName), success: true });
        } catch (err) {
          errors.push({ oldPath, error: err.message });
        }
      }

      // 刷新memo
      const memo = await refreshWorkMemo(workId, workPath, work);

      res.send({
        success: errors.length === 0,
        results,
        errors,
        memo
      });
    } catch (err) {
      console.error('移动文件失败:', err);
      res.status(500).send({ error: '移动文件失败: ' + err.message });
    }
  }
);

// POST /api/filemanager/delete/:id - 批量删除文件或文件夹
router.post('/delete/:id',
  param('id').isInt(),
  body('items').isArray({ min: 1 }),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;

    const workId = parseInt(req.params.id);
    const { items } = req.body;

    try {
      const { workPath, work } = await getWorkPath(workId);

      const results = [];
      const errors = [];

      for (const item of items) {
        const { path: itemPath } = item;
        const fullPath = safeJoin(workPath, itemPath);

        // 安全检查
        if (!isPathWithinWork(workPath, fullPath)) {
          errors.push({ path: itemPath, error: '非法路径' });
          continue;
        }

        // 检查文件是否存在
        try {
          await fs.access(fullPath);
        } catch {
          errors.push({ path: itemPath, error: '文件不存在' });
          continue;
        }

        try {
          const stat = await fs.stat(fullPath);
          if (stat.isDirectory()) {
            await fs.rm(fullPath, { recursive: true, force: true });
          } else {
            await fs.unlink(fullPath);
          }
          results.push({ path: itemPath, success: true });
        } catch (err) {
          errors.push({ path: itemPath, error: err.message });
        }
      }

      // 刷新memo
      const memo = await refreshWorkMemo(workId, workPath, work);

      res.send({
        success: errors.length === 0,
        results,
        errors,
        memo
      });
    } catch (err) {
      console.error('删除文件失败:', err);
      res.status(500).send({ error: '删除文件失败: ' + err.message });
    }
  }
);

// POST /api/filemanager/upload/:id - 批量上传文件
router.post('/upload/:id',
  param('id').isInt(),
  body('files').isArray({ min: 1 }),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;

    const workId = parseInt(req.params.id);
    const { files, targetFolder = '' } = req.body;

    try {
      const { workPath, work } = await getWorkPath(workId);
      const targetFullPath = safeJoin(workPath, targetFolder);

      // 安全检查
      if (!isPathWithinWork(workPath, targetFullPath)) {
        return res.status(403).send({ error: '非法目标路径' });
      }

      // 确保目标文件夹存在
      try {
        const stat = await fs.stat(targetFullPath);
        if (!stat.isDirectory()) {
          return res.status(400).send({ error: '目标路径不是文件夹' });
        }
      } catch {
        // 文件夹不存在，创建它
        await fs.mkdir(targetFullPath, { recursive: true });
      }

      const results = [];
      const errors = [];

      for (const file of files) {
        const { filename, content } = file;

        // 验证文件名
        if (!filename || typeof filename !== 'string') {
          errors.push({ filename, error: '无效的文件名' });
          continue;
        }

        // 清理文件名中的非法字符
        const safeFilename = path.basename(filename).replace(/[<>:"|?*]/g, '_');
        const fileFullPath = path.join(targetFullPath, safeFilename);

        // 安全检查
        if (!isPathWithinWork(workPath, fileFullPath)) {
          errors.push({ filename, error: '非法文件路径' });
          continue;
        }

        // 检查文件是否已存在
        try {
          await fs.access(fileFullPath);
          errors.push({ filename, error: '文件已存在' });
          continue;
        } catch {
          // 文件不存在，可以继续
        }

        try {
          // 支持base64编码的文件内容
          const fileContent = Buffer.from(content, 'base64');
          await fs.writeFile(fileFullPath, fileContent);
          results.push({ filename: safeFilename, success: true });
        } catch (err) {
          errors.push({ filename, error: err.message });
        }
      }

      // 刷新memo
      const memo = await refreshWorkMemo(workId, workPath, work);

      res.send({
        success: errors.length === 0,
        results,
        errors,
        memo
      });
    } catch (err) {
      console.error('上传文件失败:', err);
      res.status(500).send({ error: '上传文件失败: ' + err.message });
    }
  }
);

export default router;
