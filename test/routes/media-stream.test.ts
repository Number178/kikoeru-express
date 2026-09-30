import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getBinary } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('media stream / download', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /stream/:id/:index 返回音频原文件', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'StreamWork', duration: 2 });
    const res = await getBinary(app.baseUrl + '/api/media/stream/' + seeded.workId + '/0');
    assert.equal(res.status, 200);
    assert.ok(String(res.headers.get('content-type')).startsWith('audio/'), 'content-type=' + res.headers.get('content-type'));
    assert.equal(res.buffer.length, fs.statSync(fx.absPath).size);
  });

  it('GET /download/:id/:index 作为附件下载', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'DownloadWork', duration: 2 });
    const res = await getBinary(app.baseUrl + '/api/media/download/' + seeded.workId + '/0');
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-disposition')), /attachment/);
    assert.equal(res.buffer.length, fs.statSync(fx.absPath).size);
  });

  it('未知作品返回 500（当前实现：找不到作品会走错误中间件）', async () => {
    const res = await getBinary(app.baseUrl + '/api/media/stream/999999/0');
    assert.equal(res.status, 500);
  });
});
