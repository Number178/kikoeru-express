/** translate 路由补充覆盖：未知媒体库、非法 track、删除不存在任务、lrc 文件缺失、openlist 下载直链。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { openlistMock } from '../helpers/openlistMock';
import { getJson, jsonRequest, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { initProviders } from '../../src/filesystem/backend/registry';
import { config } from '../../src/config';

describe('translate 补充覆盖', { skip: hasFfmpeg() ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  let mock: MockServer;
  before(async () => { app = await startTestApp(); mock = await startMockServer(openlistMock); });
  after(async () => { await mock.close(); await app.close(); });
  const base = () => app.baseUrl + '/api/lyric';

  it('PUT 未知媒体库 500', async () => {
    const orphan = await seedWorkWithTrack({ workDir: 'tx-orphan', relPath: 'x.wav', ext: '.wav', duration: 1, rootFolder: 'missing-root', title: 'TxOrphan' });
    assert.equal((await jsonRequest(base() + '/translate/' + orphan.workId + '/0', 'PUT', {})).status, 500);
  });

  it('PUT 非法 track index 走 catch 500', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TxBadIdx', duration: 2 });
    assert.equal((await jsonRequest(base() + '/translate/' + seeded.workId + '/99', 'PUT', {})).status, 500);
  });

  it('DELETE 不存在的任务走 catch 500', async () => {
    assert.equal((await jsonRequest(base() + '/translate/999999', 'DELETE', {})).status, 500);
  });

  it('lrc：SUCCESS 任务但歌词文件缺失返回 404', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TxLrcMissing', duration: 2 });
    const created = await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;
    const acquired = await jsonRequest(base() + '/translate/acquire', 'POST', { worker_name: 'w-lrc' });
    const secret = (acquired.body as { secret: string }).secret;
    const finished = await jsonRequest(base() + '/translate/finish', 'POST', { id: taskId, secret, success: true, lrc_content: '[00:00.00]x' });
    assert.equal(finished.status, 200);
    fs.rmSync(path.join(config.lyricFolderDir, `${taskId}.lrc`), { force: true });

    assert.equal((await getJson(base() + '/translate/lrc?id=' + taskId)).status, 404);
  });

  it('download：openlist 任务 302 直链', async () => {
    const olFolder = {
      name: 'ol-lyric-' + Date.now().toString(36),
      type: 'openlist' as const,
      url: mock.url,
      basePath: '/',
      username: 'u',
      password: 'p',
    };
    config.rootFolders.push(olFolder);
    await initProviders();
    try {
      const olWork = await seedWorkWithTrack({ workDir: 'RJ500001', relPath: 'a.mp3', ext: '.mp3', duration: 1, rootFolder: olFolder.name, title: 'TxOl' });
      const created = await jsonRequest(base() + '/translate/' + olWork.workId + '/0', 'PUT', {});
      assert.equal(created.status, 200);
      const taskId = (created.body as { id: number }).id;
      const acquired = await jsonRequest(base() + '/translate/acquire', 'POST', { worker_name: 'w-ol' });
      const secret = (acquired.body as { secret: string }).secret;

      const res = await request(base() + '/translate/download?id=' + taskId + '&secret=' + secret, { redirect: 'manual' });
      assert.equal(res.status, 302);
      assert.match(String(res.headers.get('location')), /\/d\/a\.mp3$/);
    } finally {
      config.rootFolders = config.rootFolders.filter((rf) => rf.name !== olFolder.name);
      await initProviders();
    }
  });
});
