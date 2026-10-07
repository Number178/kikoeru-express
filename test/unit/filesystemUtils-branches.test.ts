/** filesystem/utils 未覆盖分支：小工具、封面写失败、GBK 改名、scanWorkDurations 探测异常、getTrackList 文件分类、syncWorkTracks 增删、toTree win32。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { createSineWav } from '../helpers/media';
import { seedWorkWithTrack } from '../helpers/db';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import {
  ensureDir,
  genUniqueRandomName,
  parseSafeInt,
  asleep,
  fixGBKShiftJISEncodingBug,
  saveCoverImageToDisk,
  getTrackList,
  syncWorkTracks,
  scanWorkDurations,
  toTree,
  audioLyricMatchLevel,
} from '../../src/filesystem/utils';
import { resolveWork } from '../../src/filesystem/backend/registry';
import * as trackStore from '../../src/database/trackStore';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

describe('filesystem/utils 分支补充', () => {
  let app: TestApp;
  before(async () => {
    app = await startTestApp();
    fs.mkdirSync(config.coverFolderDir, { recursive: true });
  });
  after(async () => { await app.close(); });

  it('ensureDir / genUniqueRandomName / parseSafeInt / asleep', async () => {
    const dir = path.join(TEST_MEDIA_ROOT, 'ensure-dir-test');
    assert.equal(ensureDir(dir), true);
    assert.equal(ensureDir(dir), true);
    const original = fs.mkdirSync;
    (fs as unknown as { mkdirSync: unknown }).mkdirSync = () => { throw new Error('mkdir boom'); };
    try {
      assert.equal(ensureDir(path.join(TEST_MEDIA_ROOT, 'ensure-dir-missing-xyz')), false);
    } finally {
      (fs as unknown as { mkdirSync: unknown }).mkdirSync = original;
    }

    assert.match(genUniqueRandomName(), /^[0-9a-f]{12}_\d+$/);
    assert.equal(parseSafeInt('12'), 12);
    assert.equal(parseSafeInt(123 as unknown as string, 5), 5);
    assert.ok(Number.isNaN(parseSafeInt('abc', 7)));
    await asleep(1);
  });

  it('saveCoverImageToDisk：写回调报错与同步抛出都 reject', async () => {
    const original = fs.writeFile;
    (fs as unknown as { writeFile: unknown }).writeFile =
      (_p: unknown, _b: unknown, cb: (e?: Error) => void) => { cb(new Error('write cb boom')); };
    try {
      await assert.rejects(saveCoverImageToDisk(Buffer.from('x'), 'RJ888888', 'main'), /write cb boom/);
    } finally {
      (fs as unknown as { writeFile: unknown }).writeFile = original;
    }

    (fs as unknown as { writeFile: unknown }).writeFile = () => { throw new Error('write sync boom'); };
    try {
      await assert.rejects(saveCoverImageToDisk(Buffer.from('x'), 'RJ888888', 'main'), /write sync boom/);
    } finally {
      (fs as unknown as { writeFile: unknown }).writeFile = original;
    }
  });

  it('fixGBKShiftJISEncodingBug：递归处理子目录与需改名项', async () => {
    const dir = path.join(TEST_MEDIA_ROOT, 'gbk-fix');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ascii.txt'), 'x');
    fs.writeFileSync(path.join(dir, '\u4e2d.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'x');

    // 名字没变的项不应触发 rename：Windows 上 rename(a, a) 在文件被占用时会报 EPERM
    const originalRename = fs.promises.rename;
    const renamed: string[] = [];
    (fs.promises as unknown as { rename: unknown }).rename = async (from: unknown, to: unknown) => {
      renamed.push(String(from));
      return originalRename.call(fs.promises, from, to);
    };
    try {
      await fixGBKShiftJISEncodingBug(dir);
    } finally {
      (fs.promises as unknown as { rename: unknown }).rename = originalRename;
    }

    assert.equal(fs.existsSync(path.join(dir, 'ascii.txt')), true);
    assert.equal(fs.existsSync(path.join(dir, '\u4e2d.txt')), false, '被改名');
    assert.ok(fs.readdirSync(dir).some((n) => n.endsWith('.txt')));
    // 只有乱码名需要改：ascii.txt / sub / b.txt 名字没变，必须被跳过
    assert.deepEqual(renamed.map((p) => path.basename(p)), ['\u4e2d.txt']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('scanWorkDurations：resolveSource 抛错时记 failed', async () => {
    const fx = createSineWav(1);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'ResolveThrows', duration: 0 });
    await knex('t_track').where({ work_id: seeded.workId }).update({ duration: null, duration_probe_mtime: -1 });

    const rows = await trackStore.getTrackRows(seeded.workId);
    const fakeLoc = {
      provider: { resolveSource: async () => { throw new Error('resolve boom'); } },
      rootFolderName: 'test',
      workRelPath: fx.workDir,
      writable: true,
    } as unknown as Parameters<typeof scanWorkDurations>[0];

    const res = await scanWorkDurations(fakeLoc, rows, 1);
    assert.equal(res.scanned, 1);
    assert.equal(res.failed, 1);
  });

  it('getTrackList：pdf/未知类型/图片/字幕分类并 seed', async () => {
    const fx = createSineWav(1);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'Classify', duration: 0 });
    const workAbsDir = path.dirname(fx.absPath);
    fs.writeFileSync(path.join(workAbsDir, 'doc.pdf'), 'x');
    fs.writeFileSync(path.join(workAbsDir, 'note.foo'), 'x');
    fs.writeFileSync(path.join(workAbsDir, 'pic.jpg'), 'x');
    fs.writeFileSync(path.join(workAbsDir, 'lyric.lrc'), 'x');
    await knex('t_track').where({ work_id: seeded.workId }).del();

    const loc = resolveWork({ root_folder: 'test', dir: fx.workDir }) as unknown as Parameters<typeof getTrackList>[1];
    const tracks = await getTrackList(seeded.workId, loc);
    const exts = tracks.map((t) => t.ext);
    assert.ok(exts.includes('.jpg'), '图片应入库');
    assert.ok(exts.includes('.lrc'), '字幕应入库');
    assert.ok(exts.includes('.pdf'), 'pdf 记为 unknown 仍入库');
    assert.ok(!exts.includes('.foo'), '未知后缀跳过');
  });

  it('syncWorkTracks：新增/属性变更/删除', async () => {
    const fx = createSineWav(1);
    const seeded = await seedWorkWithTrack({ ...fx, title: 'Sync', duration: 1 });
    const workAbsDir = path.dirname(fx.absPath);
    fs.writeFileSync(path.join(workAbsDir, 'added.lrc'), 'x');
    // 改 mtime 触发属性更新分支
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(fx.absPath, past, past);

    const loc = resolveWork({ root_folder: 'test', dir: fx.workDir }) as unknown as Parameters<typeof syncWorkTracks>[1];
    await syncWorkTracks(seeded.workId, loc);
    let rows = await trackStore.getTrackRows(seeded.workId);
    assert.ok(rows.map((r) => r.rel_path).includes('added.lrc'), '新文件应新增');
    assert.ok(rows.map((r) => r.rel_path).includes(fx.relPath), '原文件仍在');

    fs.rmSync(fx.absPath, { force: true });
    await syncWorkTracks(seeded.workId, loc);
    rows = await trackStore.getTrackRows(seeded.workId);
    assert.ok(!rows.map((r) => r.rel_path).includes(fx.relPath), '磁盘消失的文件应删除');
  });

  it('toTree：win32 平台 URL 反斜杠替换分支', () => {
    const origPlatform = process.platform;
    const origMedia = config.offloadMedia;
    const origStream = config.offloadStreamPath;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    config.offloadMedia = true;
    config.offloadStreamPath = 'media\\stream';
    try {
      type TreeTrack = { title: string; subtitle: string | null; hash: string; seq: number; relPath: string; ext: string; duration?: number };
      const tracks: TreeTrack[] = [{ title: 'a.mp3', subtitle: null, hash: '1/0', seq: 0, relPath: 'a.mp3', ext: '.mp3', duration: 1 }];
      const tree = toTree(tracks as unknown as Parameters<typeof toTree>[0], 'T', 'dir', 'test');
      assert.ok(JSON.stringify(tree).includes('a.mp3'));
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
      config.offloadMedia = origMedia;
      config.offloadStreamPath = origStream;
    }
  });

  it('audioLyricMatchLevel：双向相似度返回 3、同长度小编辑距离返回 -1', () => {
    assert.equal(audioLyricMatchLevel('abcdefghij', 'abcdefghijXXXX'), 3);
    assert.equal(audioLyricMatchLevel('abcde', 'abxde'), -1);
    assert.equal(audioLyricMatchLevel('1a', 'a1'), -1);
  });
});
