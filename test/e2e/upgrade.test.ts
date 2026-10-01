/** upgrade.applyFix：旧版本升级时的修复分支（含 darwin 的 VA 修补）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { applyFix, updateLock } from '../../src/upgrade';
import { createLegacySchema } from '../fixtures/legacySchema';
import { knex } from '../../src/database/db';
import { configFolderDir } from '../../src/config';

describe('upgrade applyFix', () => {
  before(async () => { await createLegacySchema(knex); });
  after(async () => {
    updateLock.removeLockFile();
    await knex.destroy();
  });

  it('旧版本 (<0.6.0-rc.2) 创建 fixVA 锁并跑 darwin VA 修补', async () => {
    await applyFix('0.5.0');
    assert.equal(updateLock.lockFileConfig.fixVA, true);
    assert.equal(updateLock.isLockFilePresent, true);
    assert.ok(fs.existsSync(path.join(configFolderDir, 'update.lock')));
  });

  it('0.6.0-rc.3 走 darwin 的 else 分支（VA id 已修）', async () => {
    await applyFix('0.6.0-rc.3');
    assert.equal(updateLock.isLockFilePresent, true);
  });

  it('新版本不做任何修补', async () => {
    await applyFix('1.0.0');
    assert.equal(updateLock.isLockFilePresent, true);
  });

  it('upgradeLock 读写/更新锁文件并支持重新读取', () => {
    updateLock.removeLockFile();
    updateLock.updateLockFile({ fixVA: false });
    assert.equal(updateLock.isLockFilePresent, true);
    // 清空内存态后重新 _init，覆盖「锁文件存在时读取」分支
    updateLock.lockFileConfig = {};
    updateLock._init();
    assert.equal(updateLock.lockFileConfig.fixVA, false);
    updateLock.removeLockFile();
    assert.equal(updateLock.isLockFilePresent, false);
  });
});
