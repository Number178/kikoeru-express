/**
 * 迁移脚本里「真实升级路径没走到」的守卫/数据分支：
 *  - create_t_review：t_review 不存在时的建表分支
 *  - fill_va_uuid：有 t_va 数据时的 up/down 迁移
 *  - fix_title_redundant_chars：标题带「円/日元」时的清洗
 *  - fix_view_userMetatdata：up/down 的视图删除/重建
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { createRequire } from 'node:module';
import { createLegacySchema } from '../fixtures/legacySchema';
import { knex } from '../../src/database/db';

const requireHere = createRequire(__filename);
const MIGRATION_DIR = path.join(__dirname, '../../src/database/migrations');
const load = (file: string): { up: (k: unknown) => Promise<void>; down: (k: unknown) => Promise<void> } =>
  requireHere(path.join(MIGRATION_DIR, file));

describe('迁移脚本守卫/数据分支', () => {
  before(async () => { await createLegacySchema(knex); });
  after(async () => { await knex.destroy(); });

  it('create_t_review：t_review 不存在时建表，再跑跳过', async () => {
    const mod = load('20210106013350_create_t_review.js');
    await knex.schema.dropTableIfExists('t_review');
    await mod.up(knex);
    assert.equal(await knex.schema.hasTable('t_review'), true);
    await mod.up(knex); // 已存在 → 跳过
    assert.equal(await knex.schema.hasTable('t_review'), true);
  });

  it('fill_va_uuid：有 t_va 数据时 up 写 UUID、down 写回整数', async () => {
    const mod = load('20210213233544_fill_va_uuid.js');
    // 该迁移前有 alter_t_va 把 t_va.id 改成字符串；这里直接建同形状的表
    await knex.schema.dropTableIfExists('r_va_work');
    await knex.schema.dropTableIfExists('t_va');
    await knex.schema.createTable('t_va', (t) => { t.string('id').primary(); t.string('name'); });
    await knex.schema.createTable('r_va_work', (t) => { t.string('va_id'); t.integer('work_id'); });
    await knex('t_va').insert({ id: 'old-id', name: 'VA One' });
    await mod.up(knex);
    const upRow = await knex('t_va').where('name', '=', 'VA One').first();
    assert.match(String(upRow.id), /^[0-9a-f-]{36}$/, 'up 后 id 应为 UUID');

    await mod.down(knex);
    const downRow = await knex('t_va').where('name', '=', 'VA One').first();
    assert.ok(Number.isFinite(Number(downRow.id)), 'down 后 id 应为数字');
  });

  it('fix_title_redundant_chars：去掉标题结尾的 円/日元', async () => {
    const mod = load('20210301141407_fix_title_redundant_chars.js');
    const [circleId] = await knex('t_circle').insert({ name: 'guard-circle' });
    const [workId] = await knex('t_work').insert({
      root_folder: 'test', dir: 'guard', title: 'Test円', circle_id: circleId, nsfw: 0,
      release: '2020-01-01', dl_count: 0, price: 0, review_count: 0, rate_count: 0,
      rate_average_2dp: 0, rate_count_detail: '[]',
    });
    await mod.up(knex);
    const row = await knex('t_work').where('id', '=', workId).first();
    assert.equal(row.title, 'Test');
  });

  it('fix_view_userMetatdata：up 删视图、down 重建视图', async () => {
    const mod = load('20210304101412_fix_view_userMetatdata.js');
    await knex.raw('CREATE VIEW IF NOT EXISTS userMetadata AS SELECT 1 AS id');
    await mod.up(knex); // DROP VIEW IF EXISTS
    await mod.down(knex); // DROP + CREATE 复杂视图（SQLite 不校验依赖）
    const view = await knex.raw("SELECT name FROM sqlite_master WHERE type='view' AND name='userMetadata'");
    assert.equal(view.length, 1, 'down 后应重建 userMetadata 视图');
  });
});
