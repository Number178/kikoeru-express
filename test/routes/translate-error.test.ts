import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('translate 错误分支', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });
  const base = () => app.baseUrl + '/api/lyric';

  // 注意：PUT /translate/:id/:index 对未知作品会在内层 catch 里访问 work.root_folder
  // 触发未处理 rejection（NODE_ENV=test 下会 exit(1) 干掉进程），因此这里不做该用例。
  // 见本次调查记录的 translate.ts bug。

  it('acquire 缺 worker_name 返回 400', async () => {
    const res = await jsonRequest(base() + '/translate/acquire', 'POST', {});
    assert.equal(res.status, 400);
  });

  it('status 错误 secret 返回 success:false', async () => {
    const res = await jsonRequest(base() + '/translate/status', 'POST', { id: '1', secret: 'x', worker_status: 'y' });
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, false);
  });

  it('download 未知任务 404', async () => {
    const res = await getJson(base() + '/translate/download?id=999999&secret=x');
    assert.equal(res.status, 404);
  });

  it('finish 缺 lrc_content 返回 400', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'FinishBad', duration: 2 });
    const created = await jsonRequest(base() + '/translate/' + seeded.workId + '/0', 'PUT', {});
    const taskId = (created.body as { id: number }).id;
    const acquired = await jsonRequest(base() + '/translate/acquire', 'POST', { worker_name: 'w-bad' });
    const secret = (acquired.body as { secret: string }).secret;
    const res = await jsonRequest(base() + '/translate/finish', 'POST', { id: taskId, secret, success: true });
    assert.equal(res.status, 400);
    await jsonRequest(base() + '/translate/' + taskId, 'DELETE', {});
  });
});
