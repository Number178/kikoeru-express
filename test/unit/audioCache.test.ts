import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  workCacheDir,
  transcodeDir,
  waveformDir,
  genTranscodeOutputPath,
  genWaveformPath,
  relativeWaveformPath,
  deleteTrackCacheFiles,
  deleteOldTranscodeFiles,
} from '../../src/filesystem/audioCache';

describe('audioCache 路径与清理', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kikoeru-audiocache-'));

  it('路径生成', () => {
    assert.equal(workCacheDir(root, 123), path.join(root, '123'));
    assert.equal(transcodeDir(root, 1), path.join(root, '1', 'transcode'));
    assert.equal(waveformDir(root, 1), path.join(root, '1', 'waveform'));
    assert.equal(genTranscodeOutputPath(root, 1, 2, 128), path.join(root, '1', 'transcode', '2_128.m4a'));
    assert.equal(genWaveformPath(root, 1, 2), path.join(root, '1', 'waveform', '2.kwav'));
    assert.equal(relativeWaveformPath(1, 2), '1/waveform/2.kwav');
  });

  it('deleteTrackCacheFiles 只删该 seq 的 kwav / transcode', () => {
    const wfDir = waveformDir(root, 9);
    const td = transcodeDir(root, 9);
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(td, { recursive: true });
    for (const f of ['0.kwav', '0.kwav.tmp', '1.kwav']) fs.writeFileSync(path.join(wfDir, f), 'x');
    for (const f of ['0_128.m4a', '0_320.m4a', '1_128.m4a', '0_128.txt']) fs.writeFileSync(path.join(td, f), 'x');

    deleteTrackCacheFiles(root, 9, 0);

    assert.equal(fs.existsSync(path.join(wfDir, '0.kwav')), false);
    assert.equal(fs.existsSync(path.join(wfDir, '0.kwav.tmp')), false);
    assert.equal(fs.existsSync(path.join(wfDir, '1.kwav')), true);
    assert.equal(fs.existsSync(path.join(td, '0_128.m4a')), false);
    assert.equal(fs.existsSync(path.join(td, '0_320.m4a')), false);
    assert.equal(fs.existsSync(path.join(td, '0_128.txt')), true, '非 m4a 不删');
    assert.equal(fs.existsSync(path.join(td, '1_128.m4a')), true);
  });

  it('deleteOldTranscodeFiles 按 maxFiles 保留最新', () => {
    const td = transcodeDir(root, 55);
    fs.mkdirSync(td, { recursive: true });
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(td, 'a' + i + '_128.m4a'), 'x');

    deleteOldTranscodeFiles(root, 2);

    const all: string[] = [];
    for (const work of fs.readdirSync(root)) {
      const dir = path.join(root, work, 'transcode');
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.m4a')) all.push(f);
    }
    assert.equal(all.length, 2);
  });

  after(() => { fs.rmSync(root, { recursive: true, force: true }); });
});
