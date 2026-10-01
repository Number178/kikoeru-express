import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest } from '../helpers/http';
import { createSineWav, createFlac, hasFfmpeg } from '../helpers/media';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';
import { knex } from '../../src/database/db';

const ffmpegAvailable = hasFfmpeg();

async function attachTagAndVa(workId: number): Promise<{ tagId: number; vaId: string }> {
  const [tagId] = await knex('t_tag').insert({ name: 'cov-tag-' + workId });
  await knex('r_tag_work').insert({ tag_id: tagId, work_id: workId });
  const vaId = 'cov-va-' + workId;
  await knex('t_va').insert({ id: vaId, name: 'cov-va-' + workId });
  await knex('r_va_work').insert({ va_id: vaId, work_id: workId });
  return { tagId, vaId };
}

describe('查询分支与媒体细节', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('tag/va 详情与按 tag/va 取作品', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'MetaRelWork', duration: 2 });
    const { tagId, vaId } = await attachTagAndVa(seeded.workId);

    const tag = await getJson(app.baseUrl + '/api/tags/' + tagId);
    assert.equal(tag.status, 200);
    assert.equal(typeof (tag.body as { name?: string }).name, 'string');

    const va = await getJson(app.baseUrl + '/api/vas/' + vaId);
    assert.equal(va.status, 200);

    const tagWorks = await getJson(app.baseUrl + '/api/tags/' + tagId + '/works');
    assert.equal(tagWorks.status, 200);
    assert.ok(((tagWorks.body as { pagination?: { totalCount?: number } }).pagination?.totalCount || 0) >= 1);

    const vaWorks = await getJson(app.baseUrl + '/api/vas/' + vaId + '/works');
    assert.equal(vaWorks.status, 200);
  });

  it('review 过滤/排序/进度更新', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'ReviewBranch', duration: 2 });

    for (const filter of ['marked', 'listening', 'listened', 'replay', 'postponed']) {
      const res = await getJson(app.baseUrl + '/api/review?filter=' + filter + '&sort=asc');
      assert.equal(res.status, 200, 'filter=' + filter);
    }

    const prog = await jsonRequest(app.baseUrl + '/api/review?starOnly=false&progressOnly=true', 'PUT', { work_id: seeded.workId, progress: 'listening' });
    assert.equal(prog.status, 200);

    const star = await jsonRequest(app.baseUrl + '/api/review?starOnly=false', 'PUT', { work_id: seeded.workId, rating: 4, review_text: 'x' });
    assert.equal(star.status, 200);
  });

  it('histroy 排序与校验', async () => {
    const asc = await getJson(app.baseUrl + '/api/histroy?sort=asc');
    assert.equal(asc.status, 200);

    const bad = await getJson(app.baseUrl + '/api/histroy?sort=weird');
    assert.equal(bad.status, 400);
  });

  it('高级搜索 CODE 数字/非编号/未知条件分支', async () => {
    const seeded = await seedWorkWithTrack({ ...createSineWav(2), title: 'CodeBranch', duration: 2 });
    const numeric = String(seeded.workId);
    const sets = [
      [{ t: 5, d: numeric }],
      [{ t: 5, d: 'not-a-code' }],
      [{ t: 0, d: 'unknown-cond' }],
    ];
    for (const conditions of sets) {
      const res = await getJson(app.baseUrl + '/api/search?isAdvance=1&keyword=' + encodeURIComponent(JSON.stringify(conditions)));
      assert.equal(res.status, 200, JSON.stringify(conditions));
    }
  });

  it('/works lyric 过滤', async () => {
    for (const lyric of ['local', 'ai', 'local_ai']) {
      const res = await getJson(app.baseUrl + '/api/works?lyric=' + lyric);
      assert.equal(res.status, 200, 'lyric=' + lyric);
    }
  });

  it('stream .flac 走 audio/flac content-type', async () => {
    const fx = createFlac(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'FlacWork', duration: 2 });
    const res = await jsonRequest(app.baseUrl + '/api/media/stream/' + seeded.workId + '/0', 'GET');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/flac');
  });

  it('query-lrc 发现本地歌词文件', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'LocalLrcWork', duration: 2 });
    fs.writeFileSync(path.join(path.dirname(fx.absPath), 'song.lrc'), '[00:00.00]hello');
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'song.lrc', ext: '.lrc', fileType: 'text' });

    const res = await getJson(app.baseUrl + '/api/media/query-lrc/' + seeded.workId + '/0');
    assert.equal(res.status, 200);
    const list = (res.body as { lyricList?: Array<{ title: string; isAI: boolean }> }).lyricList || [];
    assert.ok(list.some((x) => x.title === 'song.lrc' && x.isAI === false), '应发现本地歌词');
  });
});
