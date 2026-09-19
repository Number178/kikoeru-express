import express from 'express';
const router = express.Router();
import { config } from '../config';
import { cancelBulkWorkScan, enqueueAllWorksForScan, getWorkScanQueueStatus } from '../filesystem/workScanQueue';
import { parseScanScopePayload } from '../filesystem/scanScope';
import type { ScanScopePayload } from '../filesystem/scanScope';
import { knex } from '../database/db';

/**
 * 作品文件扫描队列的状态查询与控制（管理后台展示用）。
 *
 * 队列跑在主进程内存里（见 filesystem/workScanQueue）：
 *  - 单个作品入队来源：入库、查询 tracks 发现缺时长、详情页手动重扫；
 *  - 批量入队来源：「扫描作品内文件变化」按钮 = 全部作品依次入队。
 * 一个任务就是「把这个作品的文件信息扫一遍」：文件清单/mtime + 字幕状态 + 音频时长。
 */

/** 仅 admin 可访问（与 /api/config/admin 同一套判断） */
function isAdmin(req: express.Request & { user?: { name: string, group: string } }): boolean {
  return !config.auth || req.user.name === 'admin';
}

// GET 扫描队列状态
router.get('/work-queue', (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (!isAdmin(req)) {
    res.status(403).send({ error: '只有 admin 账号能查看扫描队列状态.' });
    return;
  }
  res.send(getWorkScanQueueStatus());
});

// POST 扫描作品（等价于管理后台的「扫描作品内文件变化」；body.rootFolders 可限定媒体库，省略=全部）
router.post('/work-queue', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (!isAdmin(req)) {
    res.status(403).send({ error: '只有 admin 账号能启动扫描.' });
    return;
  }
  const body = req.body as ScanScopePayload | undefined;
  try {
    res.send(await enqueueAllWorksForScan(parseScanScopePayload(body)));
  } catch (err) {
    console.error('启动作品文件扫描失败：', err);
    res.status(500).send({ error: `启动作品文件扫描失败：${err.message}` });
  }
});

// POST 取消批量扫描（摘掉队列中还没开始扫的作品，当前作品扫完后停止）
router.post('/work-queue/cancel', (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (!isAdmin(req)) {
    res.status(403).send({ error: '只有 admin 账号能取消扫描.' });
    return;
  }
  res.send(cancelBulkWorkScan());
});

/**
 * GET 统计「所属媒体库已不存在」的作品（root_folder 不在 config.rootFolders 里）。
 *
 * 这类作品在扫描页的媒体库勾选框里根本不存在，所以「清理失效作品数据」要在点击后弹窗询问用户
 * 是否一并清理（见前端 Scanner.vue 的 confirmCleanupOrphanWorks）。
 */
router.get('/orphan-works', async (req: express.Request & { user?: { name: string, group: string } }, res) => {
  if (!isAdmin(req)) {
    res.status(403).send({ error: '只有 admin 账号能查看作品统计.' });
    return;
  }
  try {
    const configuredRootFolders = (config.rootFolders || []).map((rf) => rf.name);
    const rows: Array<{ rootFolder?: string | null; count?: number | string }> = await knex('t_work')
      .select('root_folder as rootFolder')
      .count({ count: 'id' })
      .whereNotIn('root_folder', configuredRootFolders)
      .groupBy('root_folder');

    const libraries: Array<{ name: string; count: number }> = rows
      .map((row) => ({ name: String(row.rootFolder || ''), count: Number(row.count) || 0 }))
      .sort((a, b) => b.count - a.count);
    const total = libraries.reduce((sum, item) => sum + item.count, 0);

    res.send({ total, libraries });
  } catch (err) {
    res.status(500).send({ error: `统计已失效媒体库的作品失败：${err.message}` });
  }
});

export default router;
