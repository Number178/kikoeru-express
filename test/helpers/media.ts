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

/**
 * 执行 ffmpeg 生成 fixture。
 * 失败时把 ffmpeg 的 stderr 一并带进异常：execFileSync 默认只抛 "Command failed"，
 * 不带上 stderr 的话 filter/编码问题（如旧版 ffmpeg 的 amerge 布局问题）完全没法排查。
 */
function runFfmpeg(args: string[]): void {
  try {
    execFileSync('ffmpeg', args);
  } catch (err) {
    // 保留原始异常对象（栈/属性），只把 stderr 拼进 message 后原样抛出。
    const e = err as Error & { stderr?: Buffer };
    const detail = e.stderr && e.stderr.length ? e.stderr.toString().trim() : e.message;
    e.message = 'ffmpeg fixture 生成失败: ' + detail;
    throw e;
  }
}

/** 生成单声道正弦波 wav */
export function createSineWav(durationSec = 2, freq = 440): MediaFixture {
  const workDir = newWorkDir();
  const relPath = 'track.wav';
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, relPath);
  runFfmpeg([
    '-y',
    '-f', 'lavfi',
    '-i', 'sine=frequency=' + freq + ':duration=' + durationSec,
    '-ac', '1',
    '-ar', '44100',
    absPath,
  ]);
  return { workDir, relPath, absPath, ext: '.wav' };
}

/** 生成单声道正弦波 flac（用于验证 .flac 的 content-type 分支） */
export function createFlac(durationSec = 2, freq = 440): MediaFixture {
  const workDir = newWorkDir();
  const relPath = 'track.flac';
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, relPath);
  runFfmpeg([
    '-y',
    '-f', 'lavfi',
    '-i', 'sine=frequency=' + freq + ':duration=' + durationSec,
    '-ac', '1',
    '-ar', '44100',
    '-f', 'flac',
    absPath,
  ]);
  return { workDir, relPath, absPath, ext: '.flac' };
}

/** 生成左右声道不同频率的立体声 wav（用于验证 L/R 差异） */
export function createStereoWav(durationSec = 2, leftFreq = 440, rightFreq = 880): MediaFixture {
  const workDir = newWorkDir();
  const relPath = 'track-stereo.wav';
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  fs.mkdirSync(absDir, { recursive: true });
  const absPath = path.join(absDir, relPath);
  // 每个 amerge 输入显式声明 mono 布局：ffmpeg 4.4（Ubuntu 22.04）下 volume 的输出
  // channel layout 可能为空，amerge 会因拿不到布局直接失败。
  runFfmpeg([
    '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=' + leftFreq + ':duration=' + durationSec,
    '-f', 'lavfi', '-i', 'sine=frequency=' + rightFreq + ':duration=' + durationSec,
    '-filter_complex', '[0:a]volume=1.0,aformat=channel_layouts=mono[l];[1:a]volume=0.25,aformat=channel_layouts=mono[r];[l][r]amerge=inputs=2[a]',
    '-map', '[a]',
    '-ac', '2',
    '-ar', '44100',
    absPath,
  ]);
  return { workDir, relPath, absPath, ext: '.wav' };
}
