/** audioCache 未覆盖分支：临时目录路径、缺失目录、stat/unlink/rmSync 异常与保留数为 0。 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  transcodeTempDir,
  genTranscodeTempOutputPath,
  transcodeDir,
  deleteTrackCacheFiles,
  deleteOldTranscodeFiles,
} from '../../src/filesystem/audioCache';

describe('audioCache 分支补充', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kikoeru-audiocache2-'));

  it('transcodeTempDir / genTranscodeTempOutputPath 路径形态', () => {
    assert.equal(transcodeTempDir(root, 7), path.join(root, '7', 'transcode', 'temp'));
    const p = genTranscodeTempOutputPath(root, 7);
    assert.equal(path.dirname(p), path.join(root, '7', 'transcode', 'temp'));
    assert.match(path.basename(p), /^[0-9a-f]{12}_\d+\.m4a$/);
  });

  it('deleteTrackCacheFiles：transcode 目录不存在时不抛错', () => {
    const wfDir = path.join(root, '21', 'waveform');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, '3.kwav'), 'x');
    assert.doesNotThrow(() => deleteTrackCacheFiles(root, 21, 3));
    assert.equal(fs.existsSync(path.join(wfDir, '3.kwav')), false);
  });

  it('deleteTrackCacheFiles：rmSync 抛错时静默忽略', () => {
    const wfDir = path.join(root, '22', 'waveform');
    const td = path.join(root, '22', 'transcode');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(wfDir, '0.kwav'), 'x');
    fs.writeFileSync(path.join(td, '0_128.m4a'), 'x');

    const original = fs.rmSync;
    (fs as unknown as { rmSync: unknown }).rmSync = () => { throw new Error('rm boom'); };
    try {
      assert.doesNotThrow(() => deleteTrackCacheFiles(root, 22, 0));
    } finally {
      (fs as unknown as { rmSync: unknown }).rmSync = original;
    }
    assert.equal(fs.existsSync(path.join(wfDir, '0.kwav')), true);
    assert.equal(fs.existsSync(path.join(td, '0_128.m4a')), true);
  });

  it('deleteOldTranscodeFiles：根目录不存在 / 作品缺 transcode 目录时静默返回', () => {
    assert.doesNotThrow(() => deleteOldTranscodeFiles(path.join(root, 'no-such-root'), 3));
    const workDir = path.join(root, '30');
    fs.mkdirSync(workDir, { recursive: true });
    assert.doesNotThrow(() => deleteOldTranscodeFiles(root, 3));
  });

  it('deleteOldTranscodeFiles：目录项与保留数为 0 时不误删目录', () => {
    const td = transcodeDir(root, 31);
    fs.mkdirSync(path.join(td, 'looks-like.m4a'), { recursive: true });
    fs.writeFileSync(path.join(td, 'a_128.m4a'), 'x');

    deleteOldTranscodeFiles(root, 0);

    assert.equal(fs.existsSync(path.join(td, 'looks-like.m4a')), true, '目录不应被当作文件删除');
    assert.equal(fs.existsSync(path.join(td, 'a_128.m4a')), false);
  });

  it('deleteOldTranscodeFiles：maxFiles 足够大时不删除任何文件', () => {
    const td = transcodeDir(root, 32);
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(td, 'keep_128.m4a'), 'x');
    deleteOldTranscodeFiles(root, 100);
    assert.equal(fs.existsSync(path.join(td, 'keep_128.m4a')), true);
  });

  it('deleteOldTranscodeFiles：unlink 抛错时记录并继续', () => {
    const td = transcodeDir(root, 33);
    fs.mkdirSync(td, { recursive: true });
    fs.writeFileSync(path.join(td, 'x_128.m4a'), 'x');
    fs.writeFileSync(path.join(td, 'y_128.m4a'), 'x');

    const original = fs.unlinkSync;
    (fs as unknown as { unlinkSync: unknown }).unlinkSync = () => { throw new Error('unlink boom'); };
    try {
      assert.doesNotThrow(() => deleteOldTranscodeFiles(root, 0));
    } finally {
      (fs as unknown as { unlinkSync: unknown }).unlinkSync = original;
    }
    assert.equal(fs.existsSync(path.join(td, 'x_128.m4a')), true);
  });

  after(() => { fs.rmSync(root, { recursive: true, force: true }); });
});
