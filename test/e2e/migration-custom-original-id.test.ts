/**
 * 数据修复迁移：自定义作品(CC)历史上 original_work_id 恒为 0，
 * 会让 staticMetadata 的多语言关联与 advanceSearch 把所有 CC 作品当成同一原始作品。
 * 这里验证回填迁移把 0 的 original_work_id 改成作品自身 id，且正常的翻译关联不受影响。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { knex } from '../../src/database/db';
import { initDatabase } from '../../src/database/init';

const requireMigration = createRequire(__filename);
const migration = requireMigration(
  path.join(__dirname, '../../src/database/migrations/20261017120000_fix_custom_work_original_id.js'),
) as { up: (k: Knex) => Promise<void> };

async function insertWork(circleId: number, title: string, originalWorkId: number): Promise<number> {
  const [id] = await knex('t_work').insert({
    root_folder: 'test',
    dir: 'migration-' + title,
    title,
    circle_id: circleId,
    lyric_status: '',
    original_work_id: originalWorkId,
    track_max_seq: 0,
  });
  return id as number;
}

describe('迁移：回填自定义作品的 original_work_id', () => {
  before(async () => { await initDatabase(); });
  after(async () => { await knex.destroy(); });

  it('0 回填为自身 id，翻译关联保持不变', async () => {
    const [circleId] = await knex('t_circle').insert({ name: 'migration-circle' });
    // 模拟旧数据：自定义作品入库时 original_work_id 写成了 0
    const ccId = await insertWork(circleId, 'CC-work', 0);
    // 自定义作品的翻译版：original_work_id 指向 CC 本体
    const translationId = await insertWork(circleId, 'CC-translation', ccId);
    // 普通作品：original_work_id 指向自身
    const normalId = await insertWork(circleId, 'normal-work', 1234567);

    await migration.up(knex);

    const rows = await knex('t_work')
      .select('id', 'original_work_id')
      .whereIn('id', [ccId, translationId, normalId]);
    const byId = new Map(rows.map((row) => [row.id, row.original_work_id]));
    assert.equal(byId.get(ccId), ccId, 'CC 作品应回填为自身 id');
    assert.equal(byId.get(translationId), ccId, '翻译作品的关联不应被改动');
    assert.equal(byId.get(normalId), 1234567, '已有原始作品 id 不应被改动');
  });
});
