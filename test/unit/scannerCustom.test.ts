/** 自定义番号(CC)作品入库：processFolder → insertCustomMetadata（纯本地，不涉网）。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { processFolder } from '../../src/filesystem/scannerModules';
import { getProvider } from '../../src/filesystem/backend/registry';
import { waitForWorkScanQueueIdle } from '../../src/filesystem/workScanQueue';
import { knex } from '../../src/database/db';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import type { ScanFolder } from '../../src/filesystem/utils';

describe('scanner 自定义作品入库', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => {
    await waitForWorkScanQueueIdle();
    await app.close();
  });

  it('CC 文件夹被改名入库并带字幕状态；再次扫描走 skipped', async () => {
    const code = 'CC12345678';
    const dir = path.join(TEST_MEDIA_ROOT, code);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'audio.mp3'), 'x');
    fs.writeFileSync(path.join(dir, 'sub.lrc'), '[00:00.00]a');

    const provider = getProvider('test');
    const folder: ScanFolder = { provider, rootFolderName: 'test', relativePath: code, code };
    assert.equal(await processFolder(folder), 'added');

    const row = await knex('t_work').where('root_folder', '=', 'test').first();
    assert.ok(row, '应写入 t_work');
    assert.match(String(row.dir), /^CC\d+$/, '文件夹应被改名为自定义番号');
    assert.equal(row.lyric_status, 'local');
    assert.equal(fs.existsSync(path.join(TEST_MEDIA_ROOT, String(row.dir))), true, '改名后的文件夹应存在');

    const circle = await knex('t_circle').where('id', '=', row.circle_id).first();
    assert.equal(circle.name, '自定义社团');

    // 再次扫描已入库的自定义作品 → skipped
    const renamed: ScanFolder = { provider, rootFolderName: 'test', relativePath: String(row.dir), code: String(row.dir) };
    assert.equal(await processFolder(renamed), 'skipped');
  });

  it('改名失败时放弃入库返回 failed', async () => {
    const code = 'CC87654321';
    const dir = path.join(TEST_MEDIA_ROOT, code);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'audio.mp3'), 'x');

    const base = getProvider('test');
    const failing = Object.create(base) as ScanFolder['provider'];
    (failing as unknown as { rename: () => Promise<void> }).rename = async () => { throw new Error('rename boom'); };

    const folder: ScanFolder = { provider: failing, rootFolderName: 'test', relativePath: code, code };
    assert.equal(await processFolder(folder), 'failed');
  });
});
