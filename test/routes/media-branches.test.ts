import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, request, jsonRequest } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';
import { config } from '../../src/config';

const ffmpegAvailable = hasFfmpeg();

describe('media 分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('POST /media/save-lrc 未知作品 500', async () => {
    const res = await request(app.baseUrl + '/api/media/save-lrc/999999', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ writePath: 'a.vtt', lrc: [] }),
    });
    assert.equal(res.status, 500);
  });

  it('stream 文本歌词走字符集分支', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'TextWork', duration: 2 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'lyric.lrc'), '[00:00.00]hello');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'lyric.lrc', ext: '.lrc', fileType: 'text' });

    const res = await request(app.baseUrl + '/api/media/stream/' + seeded.workId + '/1');
    assert.equal(res.status, 200);
    assert.match(res.text, /hello/);
  });

  it('未知 work / track 的歌词与媒体接口返回 500', async () => {
    assert.equal((await getJson(app.baseUrl + '/api/media/query-lrc/999999/0')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/media/check-lrc/999999/0')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/media/fetch-lrc/999999/0/0')).status, 500);

    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'UnknownSeq', duration: 2 });
    assert.equal((await getJson(app.baseUrl + '/api/media/query-lrc/' + seeded.workId + '/99')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/media/check-lrc/' + seeded.workId + '/99')).status, 500);
  });

  it('offloadMedia 打开时 stream 走 302', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'OffloadWork', duration: 2 });
    const prevMedia = config.offloadMedia;
    const prevPath = config.offloadStreamPath;
    try {
      config.offloadMedia = true;
      config.offloadStreamPath = '/offload-stream';
      const res = await request(app.baseUrl + '/api/media/stream/' + seeded.workId + '/0', { redirect: 'manual' });
      assert.equal(res.status, 302);
      assert.ok(String(res.headers.get('location')).startsWith('/offload-stream/'));
    } finally {
      config.offloadMedia = prevMedia;
      config.offloadStreamPath = prevPath;
    }
  });

  it('作品根目录缺失时 stream/download/query-lrc/fetch-lrc/save-lrc 返回 500', async () => {
    const orphan = await seedWorkWithTrack({
      workDir: 'orphan-' + Date.now().toString(36),
      relPath: 'x.wav',
      ext: '.wav',
      duration: 1,
      title: 'OrphanRoot',
      rootFolder: 'missing-root',
    });

    assert.equal((await request(app.baseUrl + '/api/media/stream/' + orphan.workId + '/0')).status, 500);
    assert.equal((await request(app.baseUrl + '/api/media/download/' + orphan.workId + '/0')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/media/query-lrc/' + orphan.workId + '/0')).status, 500);
    assert.equal((await getJson(app.baseUrl + '/api/media/fetch-lrc/' + orphan.workId + '/0/0')).status, 500);
    const save = await jsonRequest(app.baseUrl + '/api/media/save-lrc/' + orphan.workId, 'POST', { writePath: 'a.vtt', lrc: [] });
    assert.equal(save.status, 500);
  });

  it('fetch-lrc 解析 srt/vtt；save-lrc 自动补全 timeEnd', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'SrtWork', duration: 2 });
    fs.writeFileSync(
      path.join(path.dirname(fx.absPath), 'lyric.srt'),
      '1\n00:00:00,000 --> 00:00:01,000\nhello\n\n2\n00:00:01,000 --> 00:00:02,000\nworld\n',
    );
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'lyric.srt', ext: '.srt', fileType: 'text' });

    const srt = await getJson(app.baseUrl + '/api/media/fetch-lrc/' + seeded.workId + '/1/0');
    assert.equal(srt.status, 200);
    const body = srt.body as { lyricExtension?: string; lrc?: unknown[] };
    assert.equal(body.lyricExtension, '.srt');
    assert.ok(Array.isArray(body.lrc) && body.lrc.length === 2);

    const saved = await jsonRequest(app.baseUrl + '/api/media/save-lrc/' + seeded.workId, 'POST', {
      writePath: 'auto.vtt',
      lrc: [
        { time: 0, timeEnd: -1, text: 'a' },
        { time: 1000, timeEnd: -1, text: 'b' },
      ],
    });
    assert.equal(saved.status, 200);
    const vtt = fs.readFileSync(path.join(path.dirname(fx.absPath), 'auto.vtt'), 'utf8');
    assert.match(vtt, /WEBVTT/);
    assert.ok(vtt.includes('a') && vtt.includes('b'));
  });
});
