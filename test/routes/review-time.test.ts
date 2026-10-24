import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';

function localDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

describe('我的进度：review_updated_at 使用实际记录时间', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('SQLite 字符串时间不再显示为请求时刻', async () => {
    const seeded = await seedWorkWithTrack({
      workDir: 'review-time',
      relPath: 'a.wav',
      ext: '.wav',
      duration: 1,
      title: 'ReviewTime',
    });
    const stored = '2026-10-01 12:34:56';
    await knex('t_review').insert({
      user_name: 'admin',
      work_id: seeded.workId,
      rating: 5,
      progress: 'marked',
      updated_at: stored,
    });

    const res = await getJson(app.baseUrl + '/api/review?filter=marked');
    assert.equal(res.status, 200, res.text);
    const works = (res.body as { works: Array<{ id: number; review_updated_at: string }> }).works;
    const row = works.find((w) => w.id === seeded.workId);
    assert.ok(row, '应返回刚创建的评价');
    assert.equal(row.review_updated_at, localDateTime(new Date('2026-10-01T12:34:56Z')));
  });
});
