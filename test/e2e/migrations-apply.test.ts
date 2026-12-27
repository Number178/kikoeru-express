/**
 * 真实执行迁移链：先用 test/fixtures/legacySchema.ts 建出最旧的基础结构，
 * 再完整跑一遍 knexMigrate('up')，验证 30 个增量迁移都能应用并到达预期结构。
 *
 * 迁移生产上用 KNEX_ENV=upgrade（关闭外键）执行，这里保持一致。
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { knexMigrate } from '../../src/database/knex-migrate';
import { knex } from '../../src/database/db';
import { createLegacySchema } from '../fixtures/legacySchema';

describe('迁移：从最旧 schema 完整应用 up', () => {
  after(async () => { await knex.destroy(); });

  it('30 个增量迁移全部应用并建出预期结构', async () => {
    await createLegacySchema(knex);
    await knex('t_user').insert([
      { name: 'admin', password: 'pw', group: 'administrator' },
      { name: 'user01', password: 'pw', group: 'user' },
    ]);

    const prevEnv = process.env.KNEX_ENV;
    process.env.KNEX_ENV = 'upgrade';
    try {
      await knexMigrate('up', undefined);
    } finally {
      if (prevEnv === undefined) delete process.env.KNEX_ENV;
      else process.env.KNEX_ENV = prevEnv;
    }

    // 后续迁移新建的表
    assert.equal(await knex.schema.hasTable('t_play_histroy'), true);
    assert.equal(await knex.schema.hasTable('t_translate_task'), true);
    assert.equal(await knex.schema.hasTable('t_track'), true);
    assert.equal(await knex.schema.hasTable('t_playlist'), true);
    assert.equal(await knex.schema.hasTable('r_playlist_work'), true);
    // 后续迁移删除的表
    assert.equal(await knex.schema.hasTable('t_favorite'), false);

    // t_work 上后续迁移新增的列
    for (const col of ['created_at', 'updated_at', 'lyric_status', 'original_work_id', 'memo', 'is_custom_meta', 'track_max_seq']) {
      assert.equal(await knex.schema.hasColumn('t_work', col), true, 't_work.' + col + ' 应存在');
    }
    // t_review 上后续迁移新增的列
    assert.equal(await knex.schema.hasColumn('t_review', 'progress'), true);
    // t_user 上后续迁移新增的列及默认值回填
    assert.equal(await knex.schema.hasColumn('t_user', 'allow_file_write'), true);
    const adminRow = await knex('t_user').where('name', '=', 'admin').first();
    const userRow = await knex('t_user').where('name', '=', 'user01').first();
    assert.equal(Boolean(adminRow.allow_file_write), true);
    assert.equal(Boolean(userRow.allow_file_write), false);

    // 最新迁移重建过的视图应含 root_folder
    const info = await knex('staticMetadata').columnInfo();
    assert.ok(Object.keys(info).includes('root_folder'), 'staticMetadata 应含 root_folder');
  });
});
