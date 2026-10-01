/** KnexStorage（迁移存储）：建表、写/读/删迁移记录、表不存在时 executed 返回空。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import KnexStorage from '../../src/database/storage';
import { knex } from '../../src/database/db';

describe('KnexStorage', () => {
  it('缺少 connection 抛错', () => {
    assert.throws(() => new KnexStorage({ connection: undefined as never }), /connection/);
  });

  it('ensureTable 建表，logMigration / migrations / unlogMigration / getCurrentBatch', async () => {
    const table = 'storage_test_' + Date.now().toString(36);
    const storage = new KnexStorage({ connection: knex });
    storage.tableName = table;
    try {
      await storage.ensureTable(); // 表不存在 → createTable
      await storage.logMigration('m1'); // 内部调用 getCurrentBatch
      const rows = await storage.migrations();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].name, 'm1');
      await storage.unlogMigration('m1');
      assert.equal((await storage.migrations()).length, 0);
    } finally {
      await knex.schema.dropTableIfExists(table);
    }
  });

  it('executed：表不存在时返回空数组', async () => {
    const storage = new KnexStorage({ connection: knex });
    storage.tableName = 'no_such_table_xyz_' + Date.now().toString(36);
    assert.deepEqual(await storage.executed(), []);
  });

  it('ensureTable：非「表不存在」错误原样抛出', async () => {
    const err = new Error('ensure boom');
    const fake: unknown = () => ({ count: () => Promise.reject(err) });
    const storage = new KnexStorage({ connection: fake as never });
    await assert.rejects(storage.ensureTable(), /ensure boom/);
  });

  it('executed：非「表不存在」错误原样抛出', async () => {
    const err = new Error('executed boom');
    const fake: unknown = () => ({ orderBy: () => ({ pluck: () => Promise.reject(err) }) });
    const storage = new KnexStorage({ connection: fake as never });
    await assert.rejects(storage.executed(), /executed boom/);
  });
});
