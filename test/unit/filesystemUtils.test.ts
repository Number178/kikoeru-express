/** filesystem/utils 的纯工具与迁移辅助函数单元测试。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { createSineWav } from '../helpers/media';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import {
  scanFolderToLocation,
  tryMatchWorkCodeFromTopPath,
  getMaxAudioFileFolderForExtensions,
  saveCoverImageToDisk,
  migrateDurationsFromMemo,
  getFolderList,
  isWorkFolderName,
  matchWorkCode,
  toTree,
  naturalSortTree,
  assignImportantPathFlag,
  audioLyricMatchLevel,
  getTrackList,
  scanWorkDurations,
} from '../../src/filesystem/utils';
import type { ScanFolder } from '../../src/filesystem/utils';
import { resolveWork } from '../../src/filesystem/backend/registry';
import * as trackStore from '../../src/database/trackStore';

type TreeNodeArg = Parameters<typeof getMaxAudioFileFolderForExtensions>[0];

function fakeProvider(entries: Array<{ name: string; relPath: string; isDir: boolean }>): ScanFolder['provider'] {
  return {
    name: 'test',
    writable: false,
    list: async (current: string) => (current === '' ? entries : []),
  } as unknown as ScanFolder['provider'];
}

describe('filesystem/utils', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('scanFolderToLocation 由 ScanFolder 构造 WorkLocation', () => {
    const provider = fakeProvider([]);
    const loc = scanFolderToLocation({ provider, rootFolderName: 'test', relativePath: 'a/RJ000001', code: 'RJ000001' });
    assert.equal(loc.provider, provider);
    assert.equal(loc.rootFolderName, 'test');
    assert.equal(loc.workRelPath, 'a/RJ000001');
    assert.equal(loc.writable, false);
  });

  it('isWorkFolderName / matchWorkCode', () => {
    assert.equal(isWorkFolderName('xxxRJ123456yyy'), true);
    assert.equal(isWorkFolderName('no-code-here'), false);
    assert.equal(matchWorkCode('xxxRJ123456yyy'), 'RJ123456');
    assert.equal(matchWorkCode('no-code-here'), null);
  });

  it('tryMatchWorkCodeFromTopPath 返回第一个命中番号及其上级路径', () => {
    assert.deepEqual(tryMatchWorkCodeFromTopPath('a/b/RJ123456/c'), { code: 'RJ123456', codeFolderPath: 'a/b/RJ123456' });
    assert.deepEqual(tryMatchWorkCodeFromTopPath('CC12345678'), { code: 'CC12345678', codeFolderPath: 'CC12345678' });
    assert.equal(tryMatchWorkCodeFromTopPath('a/b/c'), null);
  });

  it('getFolderList 识别作品目录并把番号规范到 6/8 位', async () => {
    const provider = fakeProvider([
      { name: 'RJ123456', relPath: 'RJ123456', isDir: true },
      { name: 'RJ12345', relPath: 'RJ12345', isDir: true },
      { name: 'RJ1234567', relPath: 'RJ1234567', isDir: true },
      { name: 'RJ12345678', relPath: 'RJ12345678', isDir: true },
      { name: 'not-a-work', relPath: 'not-a-work', isDir: true },
    ]);
    const found: ScanFolder[] = [];
    for await (const folder of getFolderList(provider)) found.push(folder);

    assert.deepEqual(found.map((f) => f.code), ['RJ123456', 'RJ012345', 'RJ01234567', 'RJ12345678']);
    assert.equal(found[0].rootFolderName, 'test');
    assert.equal(found[0].relativePath, 'RJ123456');
  });

  it('getMaxAudioFileFolderForExtensions 处理 off / 非法配置 / count / time', () => {
    const tree = [
      { type: 'audio', title: 'root.mp3', subtitle: null, duration: 5 },
      {
        type: 'folder', title: 'sub', children: [
          { type: 'audio', title: 'a.mp3', subtitle: 'sub', duration: 10 },
          { type: 'audio', title: 'b.flac', subtitle: 'sub', duration: 20 },
        ],
      },
    ] as unknown as TreeNodeArg;

    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'off'), []);
    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'invalid'), []);
    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'badmode:mp3'), []);
    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'count:('), []);
    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'count:mp3|flac'), ['sub']);
    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'time:mp3'), ['sub']);
    assert.deepEqual(getMaxAudioFileFolderForExtensions(tree, 'time:flac'), ['sub']);
  });

  it('saveCoverImageToDisk 写入封面文件', async () => {
    const buffer = Buffer.from([1, 2, 3, 4]);
    await saveCoverImageToDisk(buffer, 'RJ999999', 'main');
    const file = path.join(config.coverFolderDir, 'RJ999999_img_main.jpg');
    assert.ok(fs.existsSync(file));
    assert.deepEqual(fs.readFileSync(file), buffer);
  });

  it('migrateDurationsFromMemo 只迁移未变且缺时长的音频', async () => {
    const seeded = await seedWorkWithTrack({ workDir: 'mig-' + Date.now().toString(36), relPath: 'a.mp3', ext: '.mp3', duration: 5, title: 'Migrate' });
    await seedTrackRow({ workId: seeded.workId, seq: 1, relPath: 'b.txt', ext: '.txt', fileType: 'text', duration: null });
    await seedTrackRow({ workId: seeded.workId, seq: 2, relPath: 'c.mp3', ext: '.mp3', fileType: 'audio', duration: 10 });

    await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ duration: null, mtime: 123 });
    await knex('t_track').where({ work_id: seeded.workId, seq: 1 }).update({ mtime: 123 });
    await knex('t_track').where({ work_id: seeded.workId, seq: 2 }).update({ mtime: 123 });

    const migrated = await migrateDurationsFromMemo(seeded.workId, {
      duration: { 'a.mp3': 42, 'b.txt': 9, 'c.mp3': 7 },
      mtime: { 'a.mp3': 123, 'b.txt': 123, 'c.mp3': 123 },
    });
    assert.equal(migrated, 1, '只应迁移缺时长的 a.mp3');
    assert.equal((await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).first()).duration, 42);
    assert.equal((await knex('t_track').where({ work_id: seeded.workId, seq: 2 }).first()).duration, 10, '已有时长不应被覆盖');

    // mtime 不一致 → 不迁移
    await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ duration: null });
    assert.equal(await migrateDurationsFromMemo(seeded.workId, { duration: { 'a.mp3': 7 }, mtime: { 'a.mp3': 999 } }), 0);
    // 没有可迁移的 memo 时长
    assert.equal(await migrateDurationsFromMemo(seeded.workId, {}), 0);
  });

  it('toTree / naturalSortTree 生成 folder/text/image/other/audio 节点', () => {
    type TreeTrack = { title: string; subtitle: string | null; hash: string; seq: number; relPath: string; ext: string; duration?: number };
    const tracks: TreeTrack[] = [
      { title: 'a.mp3', subtitle: null, hash: '1/0', seq: 0, relPath: 'a.mp3', ext: '.mp3', duration: 1 },
      { title: 'l.lrc', subtitle: null, hash: '1/1', seq: 1, relPath: 'l.lrc', ext: '.lrc' },
      { title: 'p.jpg', subtitle: null, hash: '1/2', seq: 2, relPath: 'p.jpg', ext: '.jpg' },
      { title: 'd.pdf', subtitle: null, hash: '1/3', seq: 3, relPath: 'd.pdf', ext: '.pdf' },
      { title: 'b.mp3', subtitle: 'sub', hash: '1/4', seq: 4, relPath: 'sub/b.mp3', ext: '.mp3', duration: 2 },
    ];
    const tree = toTree(tracks as Parameters<typeof toTree>[0], 'WorkTitle', 'dir', 'test');
    const serialized = JSON.stringify(tree);
    for (const type of ['folder', 'text', 'image', 'other', 'audio']) {
      assert.ok(serialized.includes('"' + type + '"'), type + ' 节点应存在');
    }
    naturalSortTree(tree);
    assert.ok(Array.isArray(tree));
  });

  it('assignImportantPathFlag 标记重要文件夹，空路径直接返回', () => {
    const tree = [{ type: 'folder', title: 'sub', children: [{ type: 'audio', title: 'a.mp3' }] }];
    assignImportantPathFlag(tree as Parameters<typeof assignImportantPathFlag>[0], ['sub']);
    assert.equal((tree[0] as { important?: boolean }).important, true);
    assignImportantPathFlag(tree as Parameters<typeof assignImportantPathFlag>[0], []);
  });

  it('audioLyricMatchLevel 各匹配分支', () => {
    assert.equal(audioLyricMatchLevel('a', 'a'), 0);
    assert.equal(audioLyricMatchLevel('a_se', 'a'), 1);
    assert.equal(audioLyricMatchLevel('aあり', 'aなし'), 1);
    assert.equal(audioLyricMatchLevel('a1', 'a2'), -1);
    assert.equal(audioLyricMatchLevel('track', 'trackx'), 2);
  });

  it('scanWorkDurations 探测失败登记为 failed', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'ProbeFail', duration: 2 });
    fs.rmSync(fx.absPath, { force: true });
    await knex('t_track').where({ work_id: seeded.workId, seq: 0 }).update({ duration: null, duration_probe_mtime: -1 });

    const loc = resolveWork({ root_folder: 'test', dir: fx.workDir }) as unknown as Parameters<typeof scanWorkDurations>[0];
    const rows = await trackStore.getTrackRows(seeded.workId);
    const res = await scanWorkDurations(loc, rows, 1);
    assert.equal(res.scanned, 1);
    assert.equal(res.failed, 1);
  });

  it('getTrackList 在无 t_track 行时从磁盘补种', async () => {
    const fx = createSineWav(2);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'SeedTracks', duration: 2 });
    await knex('t_track').where({ work_id: seeded.workId }).del();

    const loc = resolveWork({ root_folder: 'test', dir: fx.workDir }) as unknown as Parameters<typeof getTrackList>[1];
    const tracks = await getTrackList(seeded.workId, loc);
    assert.ok(tracks.length >= 1, '应从磁盘补种出 track');
    assert.equal(tracks[0].title, fx.relPath);
  });
});
