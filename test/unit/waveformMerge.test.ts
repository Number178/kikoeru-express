import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mergeAudioWaveform, DEFAULT_WAVEFORM_BUCKET_SEC } from '../../src/filesystem/audioWaveform';
import type { AudioWaveform } from '../../src/filesystem/audioWaveform';

function makeWaveform(buckets: number): AudioWaveform {
  const channels = 2;
  const peaks = [0, 1].map(() => Array.from({ length: buckets }, (_, i) => -(i + 1)));
  const rms = [0, 1].map(() => Array.from({ length: buckets }, (_, i) => -10 - i));
  return {
    durationSec: buckets * 0.05,
    sampleRate: 44100,
    channels,
    buckets,
    bucketDurationSec: 0.05,
    bucketSizeSamples: 2205,
    peaks,
    rms,
    posPeaks: peaks,
    negPeaks: peaks,
  };
}

describe('mergeAudioWaveform', () => {
  it('默认基准分辨率是 0.05s', () => {
    assert.equal(DEFAULT_WAVEFORM_BUCKET_SEC, 0.05);
  });

  it('target <= base 时原样返回', () => {
    const wf = makeWaveform(4);
    assert.equal(mergeAudioWaveform(wf, 0.05), wf);
    assert.equal(mergeAudioWaveform(wf, 0.01), wf);
  });

  it('合并到 0.1s：桶数减半，peaks 取组内最大值', () => {
    const merged = mergeAudioWaveform(makeWaveform(4), 0.1);
    assert.equal(merged.bucketDurationSec, 0.1);
    assert.equal(merged.buckets, 2);
    assert.equal(merged.bucketSizeSamples, 2205 * 2);
    // peaks[0] 原为 [-1,-2,-3,-4] -> 两两取最大 [-1,-3]
    assert.deepEqual(merged.peaks[0], [-1, -3]);
    assert.equal(merged.rms[0].length, 2);
  });

  it('合并到 0.2s：ceil(4/4)=1 个桶', () => {
    const merged = mergeAudioWaveform(makeWaveform(4), 0.2);
    assert.equal(merged.buckets, 1);
    assert.equal(merged.bucketDurationSec, 0.2);
  });
});
