const { spawnSync } = require('child_process');
const { getAudioWaveform } = require('../../src/filesystem/audioWaveform');

// 用法: node --require ./scripts/ts-runtime.js scripts/waveform/diag-lr.js [音频文件]
const FILE = process.argv[2] || '/Users/number17/Codes/hermes/kikoeru-workspace/test-data/VoiceWorkSync/RJ01435884/正篇/音轨0序章 有了个没有血缘关系的妹妹！.wav';

(async () => {
  // 1) 我们算出的 L/R
  const w = await getAudioWaveform(FILE, { sampleRate: 16000, bucketDurationSec: 0.05, channels: 2 });
  const b0 = Math.floor(133 / 0.05), b1 = Math.floor(135 / 0.05);
  console.log('=== getAudioWaveform around 133-135s ===');
  for (let i = b0; i <= b1; i += 2) {
    console.log(i, (i * 0.05).toFixed(2) + 's',
      'L=', w.peaks[0][i].toFixed(1), 'R=', w.peaks[1][i].toFixed(1),
      '| rmsL=', w.rms[0][i].toFixed(1), 'rmsR=', w.rms[1][i].toFixed(1));
  }
  let meanL = 0, meanR = 0, diff = 0;
  for (let i = 0; i < w.buckets; i++) { meanL += w.peaks[0][i]; meanR += w.peaks[1][i]; }
  meanL /= w.buckets; meanR /= w.buckets;
  let cov = 0, vL = 0, vR = 0;
  for (let i = 0; i < w.buckets; i++) {
    const dl = w.peaks[0][i] - meanL, dr = w.peaks[1][i] - meanR;
    cov += dl * dr; vL += dl * dl; vR += dr * dr;
    if (Math.abs(w.peaks[0][i] - w.peaks[1][i]) > 3) diff++;
  }
  console.log('corr(L,R) over all buckets =', (cov / Math.sqrt(vL * vR)).toFixed(4), ' |L-R|>3dB =', diff, '/', w.buckets);

  // 2) 直接用 ffmpeg 取原始 PCM，独立统计 133-135s 每声道 RMS/peak
  const res = spawnSync('ffmpeg', ['-v', 'error', '-ss', '133', '-t', '2', '-i', FILE, '-ac', '2', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 1024 * 1024 * 64 });
  if (res.status !== 0) { console.log('ffmpeg fail', res.stderr.toString()); return; }
  const buf = res.stdout;
  const frames = buf.length / 4;
  let lSum = 0, rSum = 0, lPeak = 0, rPeak = 0, diffFrames = 0;
  let sameCount = 0;
  for (let f = 0; f < frames; f++) {
    const l = buf.readInt16LE(f * 4) / 32768;
    const r = buf.readInt16LE(f * 4 + 2) / 32768;
    lSum += l * l; rSum += r * r;
    if (Math.abs(l) > lPeak) lPeak = Math.abs(l);
    if (Math.abs(r) > rPeak) rPeak = Math.abs(r);
    if (l === r) sameCount++;
  }
  const toDb = (v) => (20 * Math.log10(Math.max(v, 1e-12))).toFixed(1);
  console.log('=== raw PCM 133-135s (独立) ===');
  console.log('L rms=', toDb(Math.sqrt(lSum / frames)), 'dB  peak=', toDb(lPeak), 'dB');
  console.log('R rms=', toDb(Math.sqrt(rSum / frames)), 'dB  peak=', toDb(rPeak), 'dB');
  console.log('完全相同样本数 =', sameCount, '/', frames, '(' + (100 * sameCount / frames).toFixed(1) + '%)');
})().catch((e) => { console.error(e); process.exit(1); });
