import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getBinary, getJson, postJson } from '../helpers/http';
import { collectSse, eventStates } from '../helpers/sse';
import { createSineWav, createStereoWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { decodeAudioWaveform } from '../../src/filesystem/waveformCodec';

const ffmpegAvailable = hasFfmpeg();

async function waitWaveformReady(base: string, workId: number, seq: number): Promise<void> {
  await collectSse(base + '/task/waveform/stream_notify/' + workId + '/' + seq, {
    until: (evs) => eventStates(evs).some((s) => s === 'done' || s === 'failed'),
    timeoutMs: 60000,
  });
}

describe('waveform 统一任务接口（start/status/stream_notify/result）', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('result 冷启 404 -> start -> SSE done -> result 200 KWAV，头部正确', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const media = app.baseUrl + '/api/media';
    const task = media + '/task/waveform';

    const cold = await getBinary(task + '/result/' + workId + '/' + seq);
    assert.equal(cold.status, 404);

    const started = await postJson(task + '/start/' + workId + '/' + seq);
    assert.equal(started.status, 200);
    assert.equal((started.body as { status?: string }).status, 'started');

    await waitWaveformReady(media, workId, seq);

    const status = await getJson(task + '/status/' + workId + '/' + seq);
    assert.equal((status.body as { ready?: boolean }).ready, true);

    const warm = await getBinary(task + '/result/' + workId + '/' + seq);
    assert.equal(warm.status, 200);
    assert.equal(warm.headers.get('content-type'), 'application/octet-stream');
    assert.equal(warm.buffer.toString('ascii', 0, 4), 'KWAV');
    const wf = decodeAudioWaveform(warm.buffer);
    assert.equal(wf.channels, 1);
    assert.equal(wf.sampleRate, 44100);
    assert.ok(Math.abs(wf.bucketDurationSec - 0.05) < 1e-6, '基准分辨率应为 0.05s，实际 ' + wf.bucketDurationSec);
    assert.ok(wf.buckets > 10);
    assert.ok(Math.abs(wf.durationSec - 2) < 0.2, '时长应接近 2s，实际 ' + wf.durationSec);
  });

  it('resolution 合并：更粗的分辨率在基准数据上合并返回', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const media = app.baseUrl + '/api/media';
    const task = media + '/task/waveform';
    await postJson(task + '/start/' + workId + '/' + seq);
    await waitWaveformReady(media, workId, seq);
    const base = decodeAudioWaveform((await getBinary(task + '/result/' + workId + '/' + seq)).buffer);
    const coarseRes = await getBinary(task + '/result/' + workId + '/' + seq + '?resolution=0.1');
    assert.equal(coarseRes.status, 200);
    const coarse = decodeAudioWaveform(coarseRes.buffer);
    assert.ok(Math.abs(coarse.bucketDurationSec - 0.1) < 0.03, '粗分辨率约 0.1s，实际 ' + coarse.bucketDurationSec);
    assert.ok(coarse.buckets < base.buckets);
  });

  it('立体声：channels=2，左右包络不同', async () => {
    const fx = createStereoWav(2, 440, 880);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const media = app.baseUrl + '/api/media';
    const task = media + '/task/waveform';
    await postJson(task + '/start/' + workId + '/' + seq);
    await waitWaveformReady(media, workId, seq);
    const wf = decodeAudioWaveform((await getBinary(task + '/result/' + workId + '/' + seq)).buffer);
    assert.equal(wf.channels, 2);
    assert.notDeepEqual(wf.peaks[0], wf.peaks[1]);
  });

  it('result?wait=1 阻塞到计算完成后返回 KWAV', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const task = app.baseUrl + '/api/media/task/waveform';

    await postJson(task + '/start/' + workId + '/' + seq);
    const res = await getBinary(task + '/result/' + workId + '/' + seq + '?wait=1&waitMs=60000');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.buffer.toString('ascii', 0, 4), 'KWAV');
  });
});
