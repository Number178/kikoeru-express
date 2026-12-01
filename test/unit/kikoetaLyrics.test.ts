import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  KIKOETA_LYRIC_FOLDER,
  KIKOETA_LYRIC_SUFFIX,
  isKikoetaLyricPath,
  kikoetaLyricRelPath,
  kikoetaSourceName,
  writeKikoetaLyric,
} from '../../src/filesystem/kikoetaLyrics';
import { isContainLyric, isContainWritebackLyric } from '../../src/filesystem/utils';
import { initProviders, resolveWork } from '../../src/filesystem/backend/registry';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

let seq = 0;

/** 建一个作品目录并放入假音轨（回写只做路径校验，不需要真实音频） */
function makeWorkDir(audioRelPath = 'track.mp3'): { dir: string; absDir: string; absAudio: string } {
  seq += 1;
  const dir = 'wb-unit-' + seq + '-' + Date.now().toString(36);
  const absDir = path.join(TEST_MEDIA_ROOT, dir);
  const absAudio = path.join(absDir, audioRelPath);
  fs.mkdirSync(path.dirname(absAudio), { recursive: true });
  fs.writeFileSync(absAudio, 'fake audio');
  return { dir, absDir, absAudio };
}

function lyricPath(dir: string, name = 'track'): string {
  return path.join(dir, KIKOETA_LYRIC_FOLDER, name + KIKOETA_LYRIC_SUFFIX);
}

function tempFiles(dir: string): string[] {
  const lyricDir = path.join(dir, KIKOETA_LYRIC_FOLDER);
  return fs.existsSync(lyricDir)
    ? fs.readdirSync(lyricDir).filter((name) => name.endsWith('.tmp'))
    : [];
}

describe('kikoetaLyrics 路径工具', () => {
  it('只识别 kikoeta.lrc/<源文件名>.kikoeta.lrc（大小写不敏感）', () => {
    assert.equal(isKikoetaLyricPath('kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX), true);
    assert.equal(isKikoetaLyricPath('KIKOETA.LRC/TRACK.KIKOETA.LRC'), true);
    assert.equal(isKikoetaLyricPath('track.mp3' + KIKOETA_LYRIC_SUFFIX), false);
    assert.equal(isKikoetaLyricPath('kikoeta.lrc/sub/track' + KIKOETA_LYRIC_SUFFIX), false);
    assert.equal(isKikoetaLyricPath('other.lrc/track' + KIKOETA_LYRIC_SUFFIX), false);
    assert.equal(isKikoetaLyricPath('/kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX), false);
    assert.equal(isKikoetaLyricPath('C:/kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX), false);
    assert.equal(isKikoetaLyricPath('kikoeta.lrc'), false);
    assert.equal(isKikoetaLyricPath('kikoeta.lrc/.kikoeta.lrc'), false);

    assert.equal(isKikoetaLyricPath('kikoeta.lrc\\track' + KIKOETA_LYRIC_SUFFIX), true);

    assert.equal(kikoetaSourceName('kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX), 'track');
    assert.equal(kikoetaSourceName('KIKOETA.LRC/Track' + KIKOETA_LYRIC_SUFFIX), 'Track');
    assert.equal(kikoetaSourceName('plain.mp3'), 'plain.mp3');
  });

  it('由音轨路径生成回写路径（去掉扩展名、扁平放进 kikoeta.lrc）', () => {
    assert.equal(kikoetaLyricRelPath('track.mp3'), 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX);
    assert.equal(kikoetaLyricRelPath('sub/dir/track.mp3'), 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX);
    assert.equal(kikoetaLyricRelPath('no-extension'), 'kikoeta.lrc/no-extension' + KIKOETA_LYRIC_SUFFIX);
  });
});

describe('writeKikoetaLyric', () => {
  it('写入 kikoeta.lrc 文件夹，重复相同内容视为成功', async () => {
    const { absDir } = makeWorkDir();
    const relPath = 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX;
    const content = '[00:01.00]hello\n[00:02.00]world\n';

    assert.equal(await writeKikoetaLyric(absDir, relPath, content), 'created');
    assert.equal(fs.readFileSync(lyricPath(absDir), 'utf8'), content);
    assert.deepEqual(tempFiles(absDir), [], '临时文件应被清理');

    assert.equal(await writeKikoetaLyric(absDir, relPath, content), 'unchanged');
  });

  it('同名文件内容不同时抛 EEXIST 且不覆盖原文', async () => {
    const { absDir } = makeWorkDir();
    const relPath = 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX;
    fs.mkdirSync(path.join(absDir, KIKOETA_LYRIC_FOLDER), { recursive: true });
    fs.writeFileSync(lyricPath(absDir), 'old lyric');

    await assert.rejects(
      writeKikoetaLyric(absDir, relPath, 'new lyric'),
      (err: { code?: string }) => err.code === 'EEXIST',
    );
    assert.equal(fs.readFileSync(lyricPath(absDir), 'utf8'), 'old lyric');
  });

  it('同名内容长度不同也按冲突处理', async () => {
    const { absDir } = makeWorkDir();
    fs.mkdirSync(path.join(absDir, KIKOETA_LYRIC_FOLDER), { recursive: true });
    fs.writeFileSync(lyricPath(absDir), 'short');
    await assert.rejects(
      writeKikoetaLyric(absDir, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'a much longer lyric'),
      (err: { code?: string }) => err.code === 'EEXIST',
    );
  });

  it('内容按 UTF-8 原样落盘（BOM/CRLF/NUL/CJK/emoji）', async () => {
    const { absDir } = makeWorkDir();
    const name = '日本語🎵';
    const content = '\uFEFF[00:00.00]你好\r\n[00:01.00]🎵\u0000tail\n';
    assert.equal(
      await writeKikoetaLyric(absDir, `kikoeta.lrc/${name}` + KIKOETA_LYRIC_SUFFIX, content),
      'created',
    );
    assert.deepEqual(
      fs.readFileSync(path.join(absDir, KIKOETA_LYRIC_FOLDER, name + KIKOETA_LYRIC_SUFFIX)),
      Buffer.from(content, 'utf8'),
    );
  });

  it('kikoeta.lrc 指向作品外时拒绝写入', async () => {
    const { absDir } = makeWorkDir();
    const outside = fs.mkdtempSync(path.join(TEST_MEDIA_ROOT, 'wb-outside-'));
    try {
      fs.symlinkSync(outside, path.join(absDir, KIKOETA_LYRIC_FOLDER), 'junction');
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(code ?? '')) return; // 平台不支持符号链接
      throw err;
    }
    await assert.rejects(
      writeKikoetaLyric(absDir, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'EINVAL',
    );
    assert.equal(fs.existsSync(path.join(outside, 'track' + KIKOETA_LYRIC_SUFFIX)), false);
  });

  it('目标位置被同名文件夹占用时按冲突处理', async () => {
    const { absDir } = makeWorkDir();
    fs.mkdirSync(lyricPath(absDir), { recursive: true });
    await assert.rejects(
      writeKikoetaLyric(absDir, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'EEXIST',
    );
  });

  it('作品目录不存在时抛 ENOENT', async () => {
    const missing = path.join(TEST_MEDIA_ROOT, 'wb-missing-' + Date.now().toString(36));
    await assert.rejects(
      writeKikoetaLyric(missing, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'ENOENT',
    );
  });

  it('临时文件清理失败时仍返回写入结果，只记录日志', async () => {
    const { absDir } = makeWorkDir();
    const originalUnlink = fs.promises.unlink;
    const originalError = console.error;
    const logged: unknown[][] = [];
    fs.promises.unlink = (async () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }) as typeof fs.promises.unlink;
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      assert.equal(
        await writeKikoetaLyric(absDir, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'x'),
        'created',
      );
    } finally {
      fs.promises.unlink = originalUnlink;
      console.error = originalError;
    }
    assert.equal(logged.length, 1);
    assert.equal(fs.readFileSync(lyricPath(absDir), 'utf8'), 'x');
  });

  it('子目录音轨也扁平写入同一个 kikoeta.lrc 文件夹', async () => {
    const { absDir } = makeWorkDir('sub/dir/track.mp3');
    assert.equal(await writeKikoetaLyric(absDir, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'x'), 'created');
    assert.equal(fs.readFileSync(lyricPath(absDir), 'utf8'), 'x');
  });

  it('kikoeta.lrc 被普通文件占用时抛 ENOTDIR', async () => {
    const { absDir } = makeWorkDir();
    fs.writeFileSync(path.join(absDir, KIKOETA_LYRIC_FOLDER), 'not a folder');
    await assert.rejects(
      writeKikoetaLyric(absDir, 'kikoeta.lrc/track' + KIKOETA_LYRIC_SUFFIX, 'x'),
      (err: { code?: string }) => err.code === 'ENOTDIR',
    );
  });

  it('路径穿越、嵌套目录或后缀不符时抛 EINVAL', async () => {
    const { absDir } = makeWorkDir();
    const invalid = [
      '../escape' + KIKOETA_LYRIC_SUFFIX,
      'kikoeta.lrc/sub/track' + KIKOETA_LYRIC_SUFFIX,
      'other.lrc/track' + KIKOETA_LYRIC_SUFFIX,
      'track.mp3' + KIKOETA_LYRIC_SUFFIX,
      'track.mp3',
    ];
    for (const relPath of invalid) {
      await assert.rejects(
        writeKikoetaLyric(absDir, relPath, 'x'),
        (err: { code?: string }) => err.code === 'EINVAL',
        relPath,
      );
    }
  });
});

describe('歌词状态识别与回写文件夹', () => {
  before(async () => { await initProviders(); });

  it('只有 kikoeta.lrc 文件夹时不算本地字幕，但算回传歌词', async () => {
    const { dir, absDir } = makeWorkDir();
    fs.mkdirSync(path.join(absDir, KIKOETA_LYRIC_FOLDER));
    fs.writeFileSync(lyricPath(absDir), 'ai lyric');
    const loc = resolveWork({ root_folder: 'test', dir });
    assert.equal(await isContainLyric(loc), false);
    assert.equal(await isContainWritebackLyric(loc), true);

    fs.writeFileSync(path.join(absDir, 'track.lrc'), 'local lyric');
    assert.equal(await isContainLyric(loc), true);
  });

  it('没有 kikoeta.lrc 文件夹时不算回传歌词', async () => {
    const { dir } = makeWorkDir();
    const loc = resolveWork({ root_folder: 'test', dir });
    assert.equal(await isContainWritebackLyric(loc), false);
  });
});
