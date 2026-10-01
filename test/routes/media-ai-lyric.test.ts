import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { config } from '../../src/config';

const ffmpegAvailable = hasFfmpeg();

describe('media AI 歌词与 download', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('AI 任务成功后 query-lrc 展示 AI 条目，fetch-lrc?ai=1 读取内容', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'AiLyricWork', duration: 2 });
    const lyricBase = app.baseUrl + '/api/lyric';

    const created = await jsonRequest(lyricBase + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;
    const acquired = await jsonRequest(lyricBase + '/translate/acquire', 'POST', { worker_name: 'w-ai' });
    const secret = (acquired.body as { secret: string }).secret;
    const lrcText = '# AI 歌词\n[00:00.00]hello ai\n';
    const finish = await jsonRequest(lyricBase + '/translate/finish', 'POST', {
      id: taskId, secret, success: true, lrc_content: lrcText,
    });
    assert.equal(finish.status, 200);

    const query = await getJson(app.baseUrl + '/api/media/query-lrc/' + seeded.workId + '/0');
    assert.equal(query.status, 200);
    const list = (query.body as { lyricList?: Array<{ hash: string; isAI: boolean }> }).lyricList || [];
    const aiEntry = list.find((x) => x.hash === String(taskId));
    assert.ok(aiEntry, 'query-lrc 应包含 AI 歌词条目');
    assert.equal(aiEntry.isAI, true);

    const fetched = await getJson(app.baseUrl + '/api/media/fetch-lrc/' + seeded.workId + '/' + taskId + '/1');
    assert.equal(fetched.status, 200);
    assert.equal((fetched.body as { result?: boolean }).result, true);
    assert.ok(Array.isArray((fetched.body as { lrc?: unknown[] }).lrc));
  });

  it('download 本地返回文件；offload 打开时 302', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'DownloadWork', duration: 2 });

    const dl = await request(app.baseUrl + '/api/media/download/' + seeded.workId + '/0');
    assert.equal(dl.status, 200);
    assert.match(String(dl.headers.get('content-disposition')), /attachment/);

    const prevMedia = config.offloadMedia;
    const prevPath = config.offloadDownloadPath;
    try {
      config.offloadMedia = true;
      config.offloadDownloadPath = '/offload-dl';
      const res = await request(app.baseUrl + '/api/media/download/' + seeded.workId + '/0', { redirect: 'manual' });
      assert.equal(res.status, 302);
      assert.ok(String(res.headers.get('location')).startsWith('/offload-dl/'));
    } finally {
      config.offloadMedia = prevMedia;
      config.offloadDownloadPath = prevPath;
    }
  });

  it('translate/download 本地返回文件', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'AiDownload', duration: 2 });
    const lyricBase = app.baseUrl + '/api/lyric';
    const created = await jsonRequest(lyricBase + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;
    const acquired = await jsonRequest(lyricBase + '/translate/acquire', 'POST', { worker_name: 'w-dl' });
    const secret = (acquired.body as { secret: string }).secret;

    const dl = await request(lyricBase + '/translate/download?id=' + taskId + '&secret=' + secret);
    assert.equal(dl.status, 200);
    assert.equal(Buffer.byteLength(dl.text, 'binary') >= 0, true);
  });
});
