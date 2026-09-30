import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeAudioWaveform,
  decodeAudioWaveform,
  isEncodedAudioWaveform,
  WAVEFORM_VERSION,
  WAVEFORM_HEADER_BYTES,
} from '../../src/filesystem/waveformCodec';
import type { AudioWaveform } from '../../src/filesystem/audioWaveform';

function sampleWaveform(): AudioWaveform {
  const channels = 2;
  const buckets = 4;
  return {
    durationSec: 0.2,
    sampleRate: 44100,
    channels,
    buckets,
    bucketDurationSec: 0.05,
    bucketSizeSamples: 2205,
    peaks: [[-3, -10, -30, -60], [-6, -20, -40, -80]],
    rms: [[-6, -15, -35, -70], [-9, -25, -45, -90]],
    posPeaks: [[-3, -12, -30, -60], [-5, -18, -40, -75]],
    negPeaks: [[-4, -14, -32, -62], [-7, -22, -42, -85]],
  };
}

describe('waveformCodec (KWAV v4)', () => {
  it('编码头字段正确', () => {
    const buf = encodeAudioWaveform(sampleWaveform());
    assert.equal(buf.toString('ascii', 0, 4), 'KWAV');
    assert.equal(buf.readUInt8(4), WAVEFORM_VERSION);
    assert.equal(buf.readUInt8(7), 2);
    assert.equal(buf.readUInt32LE(16), 44100);
    assert.equal(buf.readUInt32LE(24), 4);
    assert.equal(buf.length, WAVEFORM_HEADER_BYTES + 2 * 4 * 4);
  });

  it('roundtrip 在 8bit 量化误差内一致', () => {
    const src = sampleWaveform();
    const dec = decodeAudioWaveform(encodeAudioWaveform(src));
    assert.equal(dec.channels, src.channels);
    assert.equal(dec.buckets, src.buckets);
    assert.ok(Math.abs(dec.peaks[0][0] - src.peaks[0][0]) < 0.5);
    assert.ok(Math.abs(dec.negPeaks[1][3] - src.negPeaks[1][3]) < 0.5);
  });

  it('includePosNeg=false 时少两个块且 flags 不含 bit2', () => {
    const buf = encodeAudioWaveform(sampleWaveform(), { includePosNeg: false });
    assert.equal(buf.readUInt8(5) & 0x04, 0);
    assert.equal(buf.length, WAVEFORM_HEADER_BYTES + 2 * 4 * 2);
    assert.equal(decodeAudioWaveform(buf).posPeaks.length, 0);
  });

  it('isEncodedAudioWaveform 判别', () => {
    assert.equal(isEncodedAudioWaveform(encodeAudioWaveform(sampleWaveform())), true);
    assert.equal(isEncodedAudioWaveform(Buffer.from('nope')), false);
  });
});
