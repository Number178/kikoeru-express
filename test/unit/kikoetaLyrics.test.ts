import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  KIKOETA_LYRIC_SUFFIX,
  isKikoetaLyricPath,
  kikoetaAudioRelPath,
  writeKikoetaLyric,
} from '../../src/filesystem/kikoetaLyrics';
import { isContainLyric } from '../../src/filesystem/utils';
import { initProviders, resolveWork } from '../../src/filesystem/backend/registry';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

let seq = 0;

/** 建一个作品目录并放入假音轨（回写只做 lstat，不需要真实音频） */
function makeWorkDir(audioRelPath = 'track.mp3'): { dir: string; absDir: string; absAudio: string } {
  seq += 1;
  const dir = 'wb-unit-' + seq + '-' + Date.now().toString(36);
  const absDir = path.join(TEST_MEDIA_ROOT, dir);
  const absAudio = path.join(absDir, audioRelPath);
  fs.mkdirSync(path.dirname(absAudio), { recursive: true });
  fs.writeFileSync(absAudio, 'fake audio');
  return { dir, absDir, absAudio };
}

function tempFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

describe('kikoetaLyrics 路径工具', () => {
  it('识别并剥离 .kikoeta.lrc 后缀（大小写不敏感）', () => {
    assert.equal(isKikoetaLyricPath('a/b/track.mp3' + KIKOETA_LYRIC_SUFFIX), true);
    assert.equal(isKikoetaLyricPath('track.mp3.KIKOETA.LRC'), true);
    assert.equal(isKikoetaLyricPath('track.mp3.lrc'), false);
    assert.equal(kikoetaAudioRelPath('a/track.mp3' + KIKOETA_LYRIC_SUFFIX), 'a/track.mp3');
    assert.equal(kikoetaAudioRelPath('a/track.mp3'), 'a/track.mp3');
  });
});

describe('writeKikoetaLyric', () => {
  it('在音轨旁写入歌词，重复相同内容视为成功', async () => {
    const { absDir, absAudio } = makeWorkDir();
    const relPath = 'track.mp3' + KIKOETA_LYRIC_SUFFIX;
    const content = '[00:01.00]hello\n[00:02.00]world\n';

    assert.equal(await writeKikoetaLyric(absDir, relPath, content), 'created');
    assert.equal(fs.readFileSync(absAudio + KIKOETA_LYRIC_SUFFIX, 'utf8'), content);
    assert.deepEqual(tempFiles(absDir), [], '临时文件应被清理');

    assert.equal(await writeKikoetaLyric(absDir, relPath, content), 'unchanged');
  });

  it('同名文件内容不同时抛 EEXIST 且不覆盖原文', async () => {
    const { absDir, absAudio } = makeWorkDir();
    const relPath = 'track.mp3' + KIKOETA_LYRIC_SUFFIX;
    fs.writeFileSync(absAudio + KIKOETA_LYRIC_SUFFIX, 'old lyric');

    await assert.rejects(
      writeKikoetaLyric(absDir, relPath, 'new lyric'),
      (err: { code?: string }) => err.code === 'EEXIST',
    );
    assert.equal(fs.readFileSync(absAudio + KIKOETA_LYRIC_SUFFIX, 'utf8'), 'old lyric');
  });

  it('支持子目录中的音轨', async () => {
    const { absDir, absAudio } = makeWorkDir('sub/dir/track.mp3');
    const relPath = 'sub/dir/track.mp3' + KIKOETA_LYRIC_SUFFIX;
    assert.equal(await writeKikoetaLyric(absDir, relPath, 'x'), 'created');
    assert.equal(fs.readFileSync(absAudio + KIKOETA_LYRIC_SUFFIX, 'utf8'), 'x');
  });

  it('音轨不存在或不是普通文件时抛 ENOENT', async () => {
    const { absDir } = makeWorkDir();
    await assert.rejects(
      writeKikoetaLyric(absDir, 'missing.mp3' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'ENOENT',
    );

    fs.mkdirSync(path.join(absDir, 'folder.mp3'));
    await assert.rejects(
      writeKikoetaLyric(absDir, 'folder.mp3' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'ENOENT',
    );
  });

  it('路径穿越或后缀不符时抛 EINVAL', async () => {
    const { absDir } = makeWorkDir();
    await assert.rejects(
      writeKikoetaLyric(absDir, '../escape.mp3' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'EINVAL',
    );
    await assert.rejects(
      writeKikoetaLyric(absDir, 'track.mp3', 'x'),
      (err: { code?: string }) => err.code === 'EINVAL',
    );
  });
});

describe('isContainLyric 与回写歌词', () => {
  before(async () => { await initProviders(); });

  it('只有 .kikoeta.lrc 时不视为本地字幕，加入普通 lrc 后才算', async () => {
    const { dir, absDir } = makeWorkDir();
    fs.writeFileSync(path.join(absDir, 'track.mp3' + KIKOETA_LYRIC_SUFFIX), 'ai lyric');
    const loc = resolveWork({ root_folder: 'test', dir });
    assert.equal(await isContainLyric(loc), false);

    fs.writeFileSync(path.join(absDir, 'track.lrc'), 'local lyric');
    assert.equal(await isContainLyric(loc), true);
  });
});
