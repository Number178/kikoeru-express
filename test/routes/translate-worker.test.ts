import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest, getBinary } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('translate worker 全链路', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('acquire -> status -> download -> finish -> lrc -> delete', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'WorkerWork', duration: 2 });
    const base = app.baseUrl + '/api/lyric';

    const created = await jsonRequest(base + '/translate/' + seeded.workId + '/0', 'PUT', {});
    assert.equal(created.status, 200);
    const taskId = (created.body as { id?: number }).id;
    assert.ok(typeof taskId === 'number', '应返回任务 id');

    const acquired = await jsonRequest(base + '/translate/acquire', 'POST', { worker_name: 'w1' });
    assert.equal(acquired.status, 200);
    const acq = acquired.body as { id?: number; secret?: string; audio_ext?: string };
    assert.equal(acq.id, taskId);
    assert.ok(acq.secret, '应返回 secret');
    assert.equal(acq.audio_ext, '.wav');

    const status = await jsonRequest(base + '/translate/status', 'POST', {
      id: String(taskId), secret: acq.secret, worker_status: 'transcribing 50%',
    });
    assert.equal(status.status, 200);
    assert.equal((status.body as { success?: boolean }).success, true);

    const download = await getBinary(base + '/translate/download?id=' + taskId + '&secret=' + acq.secret);
    assert.equal(download.status, 200);
    assert.equal(download.buffer.length, fs.statSync(fx.absPath).size);

    const lrc = '[00:00.00]hi\n';
    const finish = await jsonRequest(base + '/translate/finish', 'POST', {
      id: taskId, secret: acq.secret, success: true, lrc_content: lrc,
    });
    assert.equal(finish.status, 200);

    const got = await getJson(base + '/translate/lrc?id=' + taskId);
    assert.equal(got.status, 200);
    assert.equal((got.body as { lrcContent?: string }).lrcContent, lrc);

    // 已成功，secret 被清空，再 finish 匹配不到 TRASCRIPTING 任务
    const again = await jsonRequest(base + '/translate/finish', 'POST', {
      id: taskId, secret: acq.secret, success: true, lrc_content: '',
    });
    assert.equal(again.status, 404);

    const deleted = await jsonRequest(base + '/translate/' + taskId, 'DELETE', {});
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body as { result?: string }).result, 'success');
  });

  it('失败分支：未完成时 lrc 404、错误 secret 404、finish 失败置 ERROR', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'WorkerFail', duration: 2 });
    const base = app.baseUrl + '/api/lyric';

    const created = await jsonRequest(base + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;

    const beforeAcquire = await getJson(base + '/translate/lrc?id=' + taskId);
    assert.equal(beforeAcquire.status, 404);

    const acquired = await jsonRequest(base + '/translate/acquire', 'POST', { worker_name: 'w2' });
    const secret = (acquired.body as { secret: string }).secret;

    const wrongSecret = await jsonRequest(base + '/translate/finish', 'POST', {
      id: taskId, secret: 'wrong-secret', success: true, lrc_content: 'x',
    });
    assert.equal(wrongSecret.status, 404);

    const finishFail = await jsonRequest(base + '/translate/finish', 'POST', {
      id: taskId, secret, success: false, lrc_content: '',
    });
    assert.equal(finishFail.status, 200);

    const lrcAfterFail = await getJson(base + '/translate/lrc?id=' + taskId);
    assert.equal(lrcAfterFail.status, 404);

    await jsonRequest(base + '/translate/' + taskId, 'DELETE', {});
  });
});
