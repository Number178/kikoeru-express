/** 统一任务路由 /api/media/task/:task/... 的分发、参数校验与 result 未就绪行为。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { waveformRegistry } from '../../src/routes/media-process';

describe('统一任务路由分发', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });
  const media = () => app.baseUrl + '/api/media';

  it('未知任务类型：status/start/stream_notify/result 均 404', async () => {
    assert.equal((await getJson(media() + '/task/nope/status/1/0')).status, 404);
    assert.equal((await postJson(media() + '/task/nope/start/1/0')).status, 404);
    assert.equal((await getJson(media() + '/task/nope/stream_notify/1/0')).status, 404);
    assert.equal((await getJson(media() + '/task/nope/result/1/0')).status, 404);
  });

  it(':id / :seq 非整数返回 400', async () => {
    assert.equal((await getJson(media() + '/task/waveform/status/abc/0')).status, 400);
    assert.equal((await getJson(media() + '/task/waveform/status/1/abc')).status, 400);
  });

  it('未知 track：四个动作均 404', async () => {
    assert.equal((await getJson(media() + '/task/loudnorm/status/999999/0')).status, 404);
    assert.equal((await postJson(media() + '/task/loudnorm/start/999999/0')).status, 404);
    assert.equal((await getJson(media() + '/task/loudnorm/stream_notify/999999/0')).status, 404);
    assert.equal((await getJson(media() + '/task/loudnorm/result/999999/0')).status, 404);
  });

  it('未就绪时 result 404，status 回显 task 且 state=absent', async () => {
    const { workId, seq } = await seedWorkWithTrack({
      workDir: 'task-dispatch-' + Date.now().toString(36),
      relPath: 'a.mp3',
      ext: '.mp3',
      duration: 1,
      title: 'TaskDispatch',
    });
    for (const name of ['transcode', 'loudnorm', 'waveform']) {
      const q = name === 'transcode' ? '?bitRate=128' : '';
      const status = await getJson(media() + '/task/' + name + '/status/' + workId + '/' + seq + q);
      assert.equal(status.status, 200);
      assert.equal((status.body as { task?: string }).task, name);
      assert.equal((status.body as { state?: string }).state, 'absent');
      assert.equal((await getJson(media() + '/task/' + name + '/result/' + workId + '/' + seq + q)).status, 404);
    }
  });

  it('result?wait=1 超过 waitMs 返回 503', async () => {
    const { workId, seq } = await seedWorkWithTrack({
      workDir: 'task-wait-timeout-' + Date.now().toString(36),
      relPath: 'a.mp3',
      ext: '.mp3',
      duration: 1,
      title: 'TaskWaitTimeout',
    });
    const original = waveformRegistry.getActive;
    (waveformRegistry as unknown as { getActive: () => unknown }).getActive = () => ({
      info: { state: 'running', percent: 0, updatedAt: Date.now() },
      promise: new Promise(() => { /* 永不结束，用于触发等待超时 */ }),
    });
    try {
      const res = await getJson(media() + '/task/waveform/result/' + workId + '/' + seq + '?wait=1&waitMs=20');
      assert.equal(res.status, 503);
      assert.match((res.body as { error?: string }).error ?? '', /超时/);
    } finally {
      (waveformRegistry as unknown as { getActive: unknown }).getActive = original;
    }
  });
});
