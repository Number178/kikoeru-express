/** 用 ffmpeg 现场生成小音频 fixture（不要提交二进制）。 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

export interface MediaFixture {
  workDir: string;
  relPath: string;
  absPath: string;
  ext: string;
}

let workSeq = 0;

function newWorkDir(): string {
  workSeq += 1;
  return 'work-' + workSeq + '-' + Date.now().toString(36);
}

export function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** 生成单声道正弦波 wav */
export function createSineWav(durationSec = 2, freq = 440): MediaFixture {
  const workDir = newWorkDir();
  const relPath = 'track.wav';
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, relPath);
  execFileSync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'sine=frequency=' + freq + ':duration=' + durationSec,
    '-ac', '1',
    '-ar', '44100',
    absPath,
  ], { stdio: 'ignore' });
  return { workDir, relPath, absPath, ext: '.wav' };
}

/** 生成单声道正弦波 flac（用于验证 .flac 的 content-type 分支） */
export function createFlac(durationSec = 2, freq = 440): MediaFixture {
  const workDir = newWorkDir();
  const relPath = 'track.flac';
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, relPath);
  execFileSync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'sine=frequency=' + freq + ':duration=' + durationSec,
    '-ac', '1',
    '-ar', '44100',
    '-f', 'flac',
    absPath,
  ], { stdio: 'ignore' });
  return { workDir, relPath, absPath, ext: '.flac' };
}

/** 生成左右声道不同频率的立体声 wav（用于验证 L/R 差异） */
export function createStereoWav(durationSec = 2, leftFreq = 440, rightFreq = 880): MediaFixture {
  const workDir = newWorkDir();
  const relPath = 'track-stereo.wav';
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, relPath);
  execFileSync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=' + leftFreq + ':duration=' + durationSec,
    '-f', 'lavfi', '-i', 'sine=frequency=' + rightFreq + ':duration=' + durationSec,
    '-filter_complex', '[0:a]volume=1.0[l];[1:a]volume=0.25[r];[l][r]amerge=inputs=2[a]',
    '-map', '[a]',
    '-ac', '2',
    '-ar', '44100',
    absPath,
  ], { stdio: 'ignore' });
  return { workDir, relPath, absPath, ext: '.wav' };
}
