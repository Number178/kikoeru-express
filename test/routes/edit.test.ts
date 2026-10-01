import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest, request } from '../helpers/http';
import { createSineWav, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';

const ffmpegAvailable = hasFfmpeg();

describe('edit 作品编辑', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('POST /edit/work/:id 改标题', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'BeforeEdit', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/' + seeded.workId, 'POST', { title: 'AfterEdit' });
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);

    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    assert.equal((detail.body as { title?: string }).title, 'AfterEdit');
  });

  it('POST /edit/work/:id 非整数 id 返回 400', async () => {
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/abc', 'POST', { title: 'x' });
    assert.equal(res.status, 400);
  });

  it('POST /edit/img/:id 非 jpeg 返回 500', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ImgWork', duration: 2 });
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('not an image')], { type: 'text/plain' }), 'a.txt');
    const res = await request(app.baseUrl + '/api/edit/img/' + seeded.workId, { method: 'POST', body: form });
    assert.equal(res.status, 500);
    assert.match(res.text, /jpeg/);
  });

  it('POST /edit/work/:id 更新 tags/vas/circle', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'MetaEdit', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/work/' + seeded.workId, 'POST', {
      title: 'MetaEdited',
      tags: [{ id: 0, name: 'custom-tag' }],
      vas: [{ id: 0, name: 'custom-va' }],
      circle: { id: 0, name: 'custom-circle' },
    });
    assert.equal(res.status, 200);

    const detail = await getJson(app.baseUrl + '/api/work/' + seeded.workId);
    const body = detail.body as {
      title?: string;
      tags?: Array<{ name: string }>;
      vas?: Array<{ name: string }>;
      circle?: { name?: string };
    };
    assert.equal(body.title, 'MetaEdited');
    assert.ok((body.tags || []).some((t) => t.name === 'custom-tag'), '应包含自定义标签');
    assert.ok((body.vas || []).some((v) => v.name === 'custom-va'), '应包含自定义声优');
    assert.equal(body.circle?.name, 'custom-circle');
  });

  it('POST /edit/recover/img/:id 无原始封面时返回 success:false', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'RecoverCover', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/edit/recover/img/' + seeded.workId, 'POST', {});
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, false);
  });
});
