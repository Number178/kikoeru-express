import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { staticMetadataViewSql, rebuildStaticMetadataView } from '../../src/database/views';
import { knex } from '../../src/database/db';

describe('staticMetadata 视图', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('SQL 含关键字段', () => {
    const sql = staticMetadataViewSql();
    assert.ok(sql.includes('CREATE VIEW staticMetadata'));
    assert.ok(sql.includes('total_duration'));
    assert.ok(sql.includes('FROM t_track'));
  });

  it('rebuildStaticMetadataView 可重建且可查询', async () => {
    await rebuildStaticMetadataView(knex);
    const rows = await knex('staticMetadata').select('total_duration').limit(1);
    assert.ok(Array.isArray(rows));
  });
});
