/**
 * 迁移回滚：从最旧 schema 完整 up 之后，再按逆序执行每个迁移的 down，
 * 验证回滚链同样可用（down 未被 knexMigrate 暴露，这里直接调用各迁移模块的 exports.down）。
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { knexMigrate } from '../../src/database/knex-migrate';
import { knex } from '../../src/database/db';
import { createLegacySchema } from '../fixtures/legacySchema';

const MIGRATION_DIR = path.join(__dirname, '../../src/database/migrations');
const files = fs.readdirSync(MIGRATION_DIR).filter((f) => /^\d+_.+\.js$/.test(f)).sort();
const requireMigration = createRequire(__filename);

describe('迁移：从最旧 schema 回滚 down', () => {
  after(async () => { await knex.destroy(); });

  it('up 之后按逆序 down 可回退到结构被清理', async () => {
    await createLegacySchema(knex);
    const prevEnv = process.env.KNEX_ENV;
    process.env.KNEX_ENV = 'upgrade';
    try {
      await knexMigrate('up', undefined);

      // sqlite 下重建基础表时，若 staticMetadata 视图仍引用它，RENAME 会报错；
      // 真机回滚是在单连接顺序执行，这里用同一事务 + legacy_alter_table 模拟同一效果。
      await knex.transaction(async (trx) => {
        await trx.raw('PRAGMA legacy_alter_table = ON');
        for (const file of [...files].reverse()) {
          const mod = requireMigration(path.join(MIGRATION_DIR, file)) as { down?: (k: Knex) => Promise<void> };
          if (typeof mod.down === 'function') await mod.down(trx);
        }
      });
    } finally {
      if (prevEnv === undefined) delete process.env.KNEX_ENV;
      else process.env.KNEX_ENV = prevEnv;
    }

    // 后续迁移新建的表应被回滚掉
    assert.equal(await knex.schema.hasTable('t_track'), false);
    assert.equal(await knex.schema.hasTable('t_playlist'), false);
    assert.equal(await knex.schema.hasTable('r_playlist_work'), false);
    assert.equal(await knex.schema.hasTable('t_play_histroy'), false);
    assert.equal(await knex.schema.hasTable('t_translate_task'), false);
    // 基础表 t_work 仍在
    assert.equal(await knex.schema.hasTable('t_work'), true);
    // 注意：create_t_review 的 up 在「基础表已存在」时会跳过，但 down 无条件 DROP，
    // 因此从本基线完整回滚后 t_review 会被删掉（迁移自身的不对称，不是测试目标）。
    assert.equal(await knex.schema.hasTable('t_review'), false);
    // 后续迁移加的列应被移除
    assert.equal(await knex.schema.hasColumn('t_work', 'is_custom_meta'), false);
    assert.equal(await knex.schema.hasColumn('t_user', 'allow_file_write'), false);
  });
});
