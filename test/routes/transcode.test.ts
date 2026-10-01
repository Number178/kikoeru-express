import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, getBinary } from '../helpers/http';
import { collectSse, eventStates } from '../helpers/sse';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { TEST_ROOT } from '../setup/isolate';

const ffmpegAvailable = hasFfmpeg();

describe('transcode 统一任务接口与老接口回归', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('status absent -> start(幂等) -> SSE done -> result/老接口 audio/mp4', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const media = app.baseUrl + '/api/media';
    const task = media + '/task/transcode';
    const q = '?bitRate=128';

    const initial = await getJson(task + '/status/' + workId + '/' + seq + q);
    assert.equal(initial.status, 200);
    assert.equal((initial.body as { state?: string }).state, 'absent');
    assert.equal((initial.body as { task?: string }).task, 'transcode');

    const started = await postJson(task + '/start/' + workId + '/' + seq + q);
    assert.equal(started.status, 200);
    assert.equal((started.body as { status?: string }).status, 'started');

    const again = await postJson(task + '/start/' + workId + '/' + seq + q);
    assert.equal((again.body as { alreadyRunning?: boolean }).alreadyRunning, true);

    const events = await collectSse(task + '/stream_notify/' + workId + '/' + seq + q, {
      until: (evs) => eventStates(evs).some((s) => s === 'done' || s === 'failed'),
      timeoutMs: 60000,
    });
    const states = eventStates(events);
    assert.ok(states.includes('done'), 'SSE 应以 done 结束，实际: ' + states.join(','));

    const done = await getJson(task + '/status/' + workId + '/' + seq + q);
    assert.equal((done.body as { ready?: boolean }).ready, true);

    // 统一 result：产物可直接下载
    const result = await getBinary(task + '/result/' + workId + '/' + seq + q);
    assert.equal(result.status, 200);
    assert.match(String(result.headers.get('content-type')), /audio\/mp4/);
    assert.ok(result.buffer.length > 100);

    const pre = await getJson(media + '/pre-transcode/' + workId + '/' + seq + q);
    assert.equal((pre.body as { ready?: boolean }).ready, true);

    const legacy = await getBinary(media + '/transcode/' + workId + '/' + seq + q);
    assert.equal(legacy.status, 200);
    assert.match(String(legacy.headers.get('content-type')), /audio\/mp4/);
    assert.ok(legacy.buffer.length > 100);

    const probeFile = path.join(TEST_ROOT, 'transcode-download.m4a');
    fs.writeFileSync(probeFile, legacy.buffer);
    const durationRaw = execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', probeFile,
    ]).toString().trim();
    const duration = Number(durationRaw);
    assert.ok(duration > 1.5 && duration < 2.5, '转码产物时长应接近 2s，实际 ' + durationRaw);
  });

  it('result 未就绪 404；未知 track 404', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const task = app.baseUrl + '/api/media/task/transcode';

    assert.equal((await getBinary(task + '/result/' + workId + '/' + seq + '?bitRate=128')).status, 404);
    assert.equal((await getJson(task + '/status/999999/0')).status, 404);
  });

  it('result?wait=1 阻塞到转码完成后返回 m4a', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const task = app.baseUrl + '/api/media/task/transcode';
    const q = '?bitRate=128';

    const started = await postJson(task + '/start/' + workId + '/' + seq + q);
    assert.equal((started.body as { status?: string }).status, 'started');

    const result = await getBinary(task + '/result/' + workId + '/' + seq + q + '&wait=1&waitMs=60000');
    assert.equal(result.status, 200);
    assert.match(String(result.headers.get('content-type')), /audio\/mp4/);
    assert.ok(result.buffer.length > 100);
  });
});
