/**
 * waveform-bench.ts —— 方案 B（流式 PCM 聚合，固定时间分辨率 + 分声道）的速度/内存基准。
 *
 * 运行: node --require ./scripts/ts-runtime.js scripts/waveform/waveform-bench.ts [音频]
 */
import fs from 'fs';
import path from 'path';
import { getAudioWaveform } from '../../src/filesystem/audioWaveform';
import type { AudioWaveform, AudioWaveformOptions } from '../../src/filesystem/audioWaveform';

const file = process.argv[2] || 'sqlite/transcode/1637033_2_320.m4a';

async function bench(label: string, opts: AudioWaveformOptions): Promise<AudioWaveform> {
  const t0 = Date.now();
  const w = await getAudioWaveform(file, opts);
  const ms = Date.now() - t0;
  const rss = process.memoryUsage().rss / 1024 / 1024;
  const flat: number[] = [];
  for (const ch of w.peaks) for (const v of ch) flat.push(v);
  flat.sort((a, b) => a - b);
  const median = flat[Math.floor(flat.length / 2)];
  console.log(
    label.padEnd(20) +
    String(ms).padStart(6) + ' ms' +
    '  ch=' + w.channels +
    '  buckets=' + String(w.buckets).padStart(5) +
    '  bucket=' + w.bucketDurationSec.toFixed(3) + 's' +
    '  dur=' + w.durationSec.toFixed(1) + 's' +
    '  peakMedian=' + median.toFixed(1) + 'dB' +
    '  rss=' + rss.toFixed(0) + 'MB',
  );
  return w;
}

/** 以固定 -60..0 dB 窗口渲染 PPM（各声道取最大值合并），便于和旧 peaks 图对比 */
function renderPpm(w: AudioWaveform, W: number, H: number): Buffer {
  const header = Buffer.from('P6\n' + W + ' ' + H + '\n255\n', 'ascii');
  const body = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) { body[i * 3] = 15; body[i * 3 + 1] = 23; body[i * 3 + 2] = 42; }
  const cy = H / 2;
  const half = H / 2 - 12;
  const norm = (db: number) => Math.max(0, Math.min(1, (Math.max(-60, db) + 60) / 60));
  for (let x = 0; x < W; x++) {
    const b = Math.min(w.buckets - 1, Math.floor(x * w.buckets / W));
    let peakDb = -100, rmsDb = -100;
    for (let c = 0; c < w.channels; c++) {
      if (w.peaks[c][b] > peakDb) peakDb = w.peaks[c][b];
      if (w.rms[c][b] > rmsDb) rmsDb = w.rms[c][b];
    }
    const ph = norm(peakDb) * half;
    const rh = norm(rmsDb) * half;
    for (let y = Math.floor(cy - ph); y <= Math.ceil(cy + ph); y++) {
      if (y >= 0 && y < H) { const i = (y * W + x) * 3; body[i] = 52; body[i + 1] = 211; body[i + 2] = 153; }
    }
    for (let y = Math.floor(cy - rh); y <= Math.ceil(cy + rh); y++) {
      if (y >= 0 && y < H) { const i = (y * W + x) * 3; body[i] = 125; body[i + 1] = 211; body[i + 2] = 252; }
    }
  }
  return Buffer.concat([header, body]);
}

(async () => {
  console.log('=== getAudioWaveform (固定时间分辨率 + 分声道) on ' + file + ' ===');
  await bench('1ch / 0.05s', { sampleRate: 16000, bucketDurationSec: 0.05, channels: 1 });
  await bench('2ch / 0.05s', { sampleRate: 16000, bucketDurationSec: 0.05, channels: 2 });
  await bench('2ch / 0.02s', { sampleRate: 16000, bucketDurationSec: 0.02, channels: 2 });
  await bench('2ch 8k / 0.05s', { sampleRate: 8000, bucketDurationSec: 0.05, channels: 2 });
  const w = await bench('2ch 16k / 0.05s', { sampleRate: 16000, bucketDurationSec: 0.05, channels: 2 });

  const outDir = path.join(__dirname, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const ppm = path.join(outDir, '1637033_2_320.waveform-pcm.ppm');
  fs.writeFileSync(ppm, renderPpm(w, 1200, 260));
  console.log('wrote ' + ppm);
})().catch((e) => { console.error(e); process.exit(1); });
