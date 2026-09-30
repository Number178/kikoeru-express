import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';
import { collectSse, eventStates } from '../helpers/sse';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack, getTrackLufs, resetTrackDerived } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('loudnorm 新接口与老接口回归', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('status absent -> start(幂等) -> SSE done -> status ready -> 老接口一致', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    const media = app.baseUrl + '/api/media';
    const suffix = '/calculate/loudnorm';

    const initial = await getJson(media + suffix + '/status/' + workId + '/' + seq);
    assert.equal((initial.body as { state?: string }).state, 'absent');

    const started = await postJson(media + suffix + '/start/' + workId + '/' + seq);
    assert.equal((started.body as { status?: string }).status, 'started');

    const again = await postJson(media + suffix + '/start/' + workId + '/' + seq);
    assert.equal((again.body as { alreadyRunning?: boolean }).alreadyRunning, true);

    const events = await collectSse(media + suffix + '/stream_notify/' + workId + '/' + seq, {
      until: (evs) => eventStates(evs).some((s) => s === 'done' || s === 'failed'),
      timeoutMs: 60000,
    });
    assert.ok(eventStates(events).includes('done'), 'SSE 应以 done 结束');

    const lufs = await getTrackLufs(workId, seq);
    assert.equal(typeof lufs, 'number');
    assert.ok(Number.isFinite(Number(lufs)) && Number(lufs) < 0, 'lufs 应为有限负值');

    const doneStatus = await getJson(media + suffix + '/status/' + workId + '/' + seq);
    assert.equal((doneStatus.body as { ready?: boolean }).ready, true);

    const legacy = await getJson(media + suffix + '/' + workId + '/' + seq);
    assert.equal(legacy.status, 200);
    const legacyBody = legacy.body as { loudnorm?: { input_i?: string }; peakLevels?: unknown[] };
    assert.ok(typeof legacyBody.loudnorm?.input_i === 'string');
    assert.deepEqual(legacyBody.peakLevels, []);
  });

  it('老接口冷计算（清掉 lufs）阻塞返回并落库', async () => {
    const fx = createSineWav(2);
    const { workId, seq } = await seedWorkWithTrack({ workDir: fx.workDir, relPath: fx.relPath, ext: fx.ext, duration: 2 });
    await resetTrackDerived(workId, seq);
    const res = await getJson(app.baseUrl + '/api/media/calculate/loudnorm/' + workId + '/' + seq);
    assert.equal(res.status, 200);
    const body = res.body as { loudnorm?: { input_i?: string } };
    assert.ok(Number.isFinite(Number(body.loudnorm?.input_i)));
    const lufs = await getTrackLufs(workId, seq);
    assert.ok(Number.isFinite(Number(lufs)));
  });
});
