/** initDatabase 的「版本升级」分支：配置版本落后时执行 applyFix + 迁移 + migrateConfigVersion。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { initDatabase } from '../../src/database/init';
import { config } from '../../src/config';
import { knex } from '../../src/database/db';
import pjson from '../../package.json';

describe('initDatabase 升级路径', () => {
  before(async () => { await initDatabase(); });
  after(async () => { await knex.destroy(); });

  it('配置版本落后时走升级迁移并更新 config.version', async () => {
    config.version = '0.0.1';
    await initDatabase();
    assert.equal(config.version, pjson.version, 'config.version 应被 migrateConfigVersion 更新到当前版本');
  });

  it('config.version 落在 v0.5.1 ~ v0.5.3 时执行 fixMigrations', async () => {
    config.version = '0.5.2';
    await initDatabase();
    assert.equal(config.version, pjson.version);
  });

  it('音频缓存目录缺失时 initDatabase 自动创建', async () => {
    fs.rmSync(config.audioCacheFolderDir, { recursive: true, force: true });
    await initDatabase();
    assert.ok(fs.existsSync(config.audioCacheFolderDir), '应重新创建音频缓存目录');
  });
});
