import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { seedWorkWithTrack } from '../helpers/db';
import { fixDatabase, knex, updateUserReview } from '../../src/database/db';

/**
 * 复现旧库 t_review.work_id 为 varchar 的情况：
 * JS number 绑定到 TEXT 列会写成 "123.0"，与旧值 "123" 形成两个主键。
 * 新代码应在启动 fixDatabase 时合并，并在后续 update 中始终使用无小数 work_id。
 */
describe('t_review 旧版 work_id 修复', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('合并 "123" / "123.0" 并用 canonical work_id 更新', async () => {
    const seeded = await seedWorkWithTrack({
      workDir: 'legacy-review-workid',
      relPath: 'a.wav',
      ext: '.wav',
      duration: 1,
      title: 'LegacyReviewWorkId',
    });
    const workId = String(seeded.workId);

    await knex.raw('PRAGMA foreign_keys = OFF');
    await knex.raw('DROP TABLE t_review');
    await knex.raw(`CREATE TABLE t_review (
      user_name varchar(255) NOT NULL,
      work_id varchar(255) NOT NULL,
      rating INTEGER,
      review_text varchar(255),
      created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
      progress varchar(255),
      PRIMARY KEY (user_name, work_id)
    )`);
    await knex.raw('PRAGMA foreign_keys = ON');

    await knex('t_review').insert([
      {
        user_name: 'admin',
        work_id: workId,
        rating: 5,
        progress: 'marked',
        updated_at: '2026-01-01 00:00:00',
      },
      {
        user_name: 'admin',
        work_id: workId + '.0',
        rating: null,
        progress: 'listening',
        updated_at: '2026-02-01 00:00:00',
      },
    ]);

    await fixDatabase();

    const rows = await knex('t_review').where({ user_name: 'admin' }).whereIn('work_id', [workId, workId + '.0']);
    assert.equal(rows.length, 1, '应合并为一行');
    assert.equal(rows[0].work_id, workId, '应使用无小数的 canonical work_id');
    assert.equal(rows[0].progress, 'listening', '应保留较新的进度');
    assert.equal(rows[0].rating, 5, '应保留旧行的评分');

    await updateUserReview('admin', seeded.workId, null, '', 'listened', false, true);
    const afterUpdate = await knex('t_review').where({ user_name: 'admin' }).whereIn('work_id', [workId, workId + '.0']);
    assert.equal(afterUpdate.length, 1, '更新不应产生新的 .0 行');
    assert.equal(afterUpdate[0].work_id, workId);
    assert.equal(afterUpdate[0].progress, 'listened');
  });
});
