/** translate 路由的重复创建 / 批量删除 / 列表 / offload 分支。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { config } from '../../src/config';

const ffmpegAvailable = hasFfmpeg();

describe('translate 分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });
  const base = () => app.baseUrl + '/api/lyric';

  it('PUT 重复创建 / 音频文件不存在 返回 500', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'DupTask', duration: 2 });
    assert.equal((await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {})).status, 200);
    assert.equal((await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {})).status, 500);

    const ghost = await seedWorkWithTrack({
      workDir: 'ghost-tr-' + Date.now().toString(36), relPath: 'a.wav', ext: '.wav', duration: 1, title: 'GhostTr',
    });
    assert.equal((await jsonRequest(base() + '/translate/' + ghost.workId + '/0', 'PUT', {})).status, 500);
  });

  it('GET /translate page=-1 且 work_id 有效时返回全部', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'ListAll', duration: 2 });
    await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const res = await getJson(base() + '/translate?page=-1&work_id=' + seeded.workId + '&status=' + encodeURIComponent('[]'));
    assert.equal(res.status, 200);
    assert.ok(((res.body as { tasks?: unknown[] }).tasks ?? []).length >= 1);
  });

  it('DELETE 批量 idArr 并清空 AI 歌词状态', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 2; i++) {
      const fx = createSineWav(2);
      const seeded = await seedWorkWithTrack({ ...fx, title: 'BatchDel' + i, duration: 2 });
      const created = await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {});
      ids.push((created.body as { id: number }).id);
    }
    const del = await jsonRequest(base() + '/translate/999999', 'DELETE', { idArr: ids });
    assert.equal(del.status, 200);
    assert.equal((del.body as { result?: string }).result, 'success');
  });

  it('redo 支持 idArr 批量', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'RedoBatch', duration: 2 });
    const created = await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;
    const redo = await jsonRequest(base() + '/translate/redo/999999', 'POST', { idArr: [taskId] });
    assert.equal(redo.status, 200);
    assert.equal((redo.body as { counts?: number }).counts, 1);
  });

  it('download 在 offloadMedia 时 302', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'OffloadTr', duration: 2 });
    await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {});

    const acq = await jsonRequest(base() + '/translate/acquire', 'POST', { worker_name: 'of-worker' });
    const task = acq.body as { id: number; secret: string };

    const prevMedia = config.offloadMedia;
    const prevPath = config.offloadDownloadPath;
    try {
      config.offloadMedia = true;
      config.offloadDownloadPath = '/offload-dl';
      const res = await request(base() + '/translate/download?id=' + task.id + '&secret=' + task.secret, { redirect: 'manual' });
      assert.equal(res.status, 302);
      assert.ok(String(res.headers.get('location')).startsWith('/offload-dl/'));
    } finally {
      config.offloadMedia = prevMedia;
      config.offloadDownloadPath = prevPath;
    }
  });
});
