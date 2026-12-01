import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('media 歌词链路', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /media/query-lrc 与 check-lrc', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'LrcWork', duration: 2 });
    const query = await getJson(app.baseUrl + '/api/media/query-lrc/' + seeded.workId + '/0');
    assert.equal(query.status, 200);
    assert.equal((query.body as { result?: boolean }).result, true);
    assert.ok(Array.isArray((query.body as { lyricList?: unknown[] }).lyricList));

    const check = await getJson(app.baseUrl + '/api/media/check-lrc/' + seeded.workId + '/0');
    assert.equal(check.status, 200);
  });

  it('GET /media/fetch-lrc 读取真实 lrc 文件', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'FetchLrcWork', duration: 2 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'lyric.lrc'), '[00:00.00]hello\n[00:01.00]world\n');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'lyric.lrc', ext: '.lrc', fileType: 'text' });

    const res = await getJson(app.baseUrl + '/api/media/fetch-lrc/' + seeded.workId + '/1/0');
    assert.equal(res.status, 200);
    const body = res.body as { result?: boolean; lrc?: unknown[] };
    assert.equal(body.result, true);
    assert.ok(Array.isArray(body.lrc) && body.lrc.length >= 1, '应解析出歌词行');
  });

  it('POST /media/save-lrc 写入 vtt；非受支持的歌词扩展名返回 400', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'SaveLrcWork', duration: 2 });

    const bad = await jsonRequest(app.baseUrl + '/api/media/save-lrc/' + seeded.workId, 'POST', { writePath: 'lyric.mp3', lrc: [] });
    assert.equal(bad.status, 400);

    const ok = await jsonRequest(app.baseUrl + '/api/media/save-lrc/' + seeded.workId, 'POST', {
      writePath: 'lyric.vtt',
      lrc: [{ time: 0, timeEnd: 1000, text: 'hello' }],
    });
    assert.equal(ok.status, 200);
    assert.equal((ok.body as { result?: boolean }).result, true);
    assert.ok(fs.existsSync(path.join(path.dirname(fx.absPath), 'lyric.vtt')));
  });
});
