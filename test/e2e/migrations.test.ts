/**
 * 迁移登记基准：本仓库的迁移是「增量脚本」，增量脚本假设旧版本 schema 已建好基础表，
 * 因此无法在真正空库上从头执行（会在 20210213224539_alter_t_va 处因 t_va 不存在而失败）。
 * 这里在空库上验证迁移集合本身：skipAll 能把全部迁移文件登记为已执行，且 up 幂等。
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { knexMigrate } from '../../src/database/knex-migrate';
import { knex } from '../../src/database/db';

const MIGRATION_DIR = path.join(__dirname, '../../src/database/migrations');
const files = fs.readdirSync(MIGRATION_DIR).filter((f) => /^\d+_.+\.js$/.test(f)).sort();

describe('迁移：空库登记与幂等', () => {
  after(async () => { await knex.destroy(); });

  it('空库 skipAll 登记全部迁移文件', async () => {
    await knexMigrate('skipAll', undefined);
    const rows = await knex('knex_migrations').select('name');
    assert.equal(rows.length, files.length, '登记条数应等于迁移文件数');

    const storedStamps = rows.map((r) => String(r.name).slice(0, 14)).sort();
    const fileStamps = files.map((f) => f.slice(0, 14)).sort();
    assert.deepEqual(storedStamps, fileStamps, '登记的时间戳集合应与文件一致');
  });

  it('全部登记后 up 为幂等空操作', async () => {
    await knexMigrate('up', undefined);
    const rows = await knex('knex_migrations').select('name');
    assert.equal(rows.length, files.length);
  });

  it('迁移文件名唯一且按时间递增', () => {
    assert.equal(new Set(files).size, files.length);
    const stamps = files.map((f) => f.slice(0, 14));
    assert.deepEqual(stamps, stamps.slice().sort());
  });
});
