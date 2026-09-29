/**
 * waveformCodec.ts —— 方案 B 波形数据的紧凑二进制编解码（KWAV v4）。
 *
 * 布局（little-endian）:
 *   0   magic               4B  "KWAV"
 *   4   version             u8  = 4
 *   5   flags               u8  bit0=peaks, bit1=rms, bit2=pos/neg（有符号包络）
 *   6   quantBits           u8  = 8
 *   7   channels            u8  1 或 2
 *   8   durationSec         f64
 *   16  sampleRate          u32
 *   20  bucketSizeSamples   u32  （每桶每声道样本数/帧数）
 *   24  buckets             u32
 *   28  dbFloor             f32
 *   32  dbCeil              f32
 *   36  reserved            u32
 *   40  peaks               u8[channels * buckets]
 *   +   rms                 u8[channels * buckets]
 *   +   posPeaks            u8[channels * buckets]   （bit2）
 *   +   negPeaks            u8[channels * buckets]   （bit2）
 *
 * 每个数组都是「声道优先」: arr[c * buckets + i]。
 * 有符号包络用于画真实波形：pos 向上、neg 向下，基线为 0。
 *
 * 时间<->桶映射（整数样本数，避免浮点边界错位）:
 *   i   = floor(t * sampleRate / bucketSizeSamples)
 *   t_i = i * bucketSizeSamples / sampleRate
 *   db  = dbFloor + (byte / 255) * (dbCeil - dbFloor)
 */

import { AudioWaveform } from './audioWaveform';

export const WAVEFORM_MAGIC_STR = 'KWAV';
export const WAVEFORM_VERSION = 4;
export const WAVEFORM_HEADER_BYTES = 40;

const FLAG_PEAKS = 0x01;
const FLAG_RMS = 0x02;
const FLAG_POSNEG = 0x04;
const QUANT_BITS = 8;
const DEFAULT_DB_FLOOR = -100;
const DEFAULT_DB_CEIL = 0;

export interface WaveformEncodeOptions {
  dbFloor?: number;
  dbCeil?: number;
  /** 是否写入有符号正负包络（默认 true） */
  includePosNeg?: boolean;
}

export function encodeAudioWaveform(waveform: AudioWaveform, options: WaveformEncodeOptions = {}): Buffer {
  const dbFloor = options.dbFloor === undefined ? DEFAULT_DB_FLOOR : options.dbFloor;
  const dbCeil = options.dbCeil === undefined ? DEFAULT_DB_CEIL : options.dbCeil;
  const span = dbCeil - dbFloor || 1;
  const buckets = waveform.buckets;
  const channels = waveform.channels;
  const includePosNeg = options.includePosNeg !== false
    && Array.isArray(waveform.posPeaks) && waveform.posPeaks.length === channels;

  const flags = FLAG_PEAKS | FLAG_RMS | (includePosNeg ? FLAG_POSNEG : 0);
  const blocks = includePosNeg ? 4 : 2;

  const header = Buffer.alloc(WAVEFORM_HEADER_BYTES);
  header.write(WAVEFORM_MAGIC_STR, 0, 'ascii');
  header.writeUInt8(WAVEFORM_VERSION, 4);
  header.writeUInt8(flags, 5);
  header.writeUInt8(QUANT_BITS, 6);
  header.writeUInt8(channels, 7);
  header.writeDoubleLE(waveform.durationSec, 8);
  header.writeUInt32LE(waveform.sampleRate >>> 0, 16);
  header.writeUInt32LE(waveform.bucketSizeSamples >>> 0, 20);
  header.writeUInt32LE(buckets >>> 0, 24);
  header.writeFloatLE(dbFloor, 28);
  header.writeFloatLE(dbCeil, 32);
  header.writeUInt32LE(0, 36);

  const data = Buffer.alloc(channels * buckets * blocks);
  const quant = (db: number): number => {
    let n = Math.round(((db - dbFloor) / span) * 255);
    if (n < 0) n = 0;
    else if (n > 255) n = 255;
    return n;
  };
  let off = 0;
  for (let c = 0; c < channels; c++) for (let i = 0; i < buckets; i++) data[off++] = quant(waveform.peaks[c][i]);
  for (let c = 0; c < channels; c++) for (let i = 0; i < buckets; i++) data[off++] = quant(waveform.rms[c][i]);
  if (includePosNeg) {
    for (let c = 0; c < channels; c++) for (let i = 0; i < buckets; i++) data[off++] = quant(waveform.posPeaks[c][i]);
    for (let c = 0; c < channels; c++) for (let i = 0; i < buckets; i++) data[off++] = quant(waveform.negPeaks[c][i]);
  }

  return Buffer.concat([header, data]);
}

export function decodeAudioWaveform(buffer: Buffer): AudioWaveform {
  if (buffer.length < WAVEFORM_HEADER_BYTES) throw new Error('waveform buffer too small');
  if (buffer.toString('ascii', 0, 4) !== WAVEFORM_MAGIC_STR) throw new Error('bad waveform magic');
  const version = buffer.readUInt8(4);
  if (version !== WAVEFORM_VERSION) throw new Error('unsupported waveform version: ' + version);

  const flags = buffer.readUInt8(5);
  const channels = buffer.readUInt8(7) || 1;
  const durationSec = buffer.readDoubleLE(8);
  const sampleRate = buffer.readUInt32LE(16);
  const bucketSizeSamples = buffer.readUInt32LE(20);
  const buckets = buffer.readUInt32LE(24);
  const dbFloor = buffer.readFloatLE(28);
  const dbCeil = buffer.readFloatLE(32);
  const bucketDurationSec = sampleRate > 0 ? bucketSizeSamples / sampleRate : 0;

  const span = dbCeil - dbFloor;
  const dequant = (q: number): number => dbFloor + (q / 255) * span;

  let offset = WAVEFORM_HEADER_BYTES;
  const readBlocks = (): number[][] => {
    const out: number[][] = [];
    for (let c = 0; c < channels; c++) {
      const arr: number[] = [];
      for (let i = 0; i < buckets; i++) arr.push(dequant(buffer[offset + i]));
      offset += buckets;
      out.push(arr);
    }
    return out;
  };

  const peaks = (flags & FLAG_PEAKS) ? readBlocks() : [];
  const rms = (flags & FLAG_RMS) ? readBlocks() : [];
  const posPeaks = (flags & FLAG_POSNEG) ? readBlocks() : [];
  const negPeaks = (flags & FLAG_POSNEG) ? readBlocks() : [];

  return {
    durationSec, sampleRate, channels, buckets, bucketDurationSec, bucketSizeSamples,
    peaks, rms, posPeaks, negPeaks,
  };
}

export function isEncodedAudioWaveform(buffer: Buffer): boolean {
  return buffer.length >= WAVEFORM_HEADER_BYTES && buffer.toString('ascii', 0, 4) === WAVEFORM_MAGIC_STR;
}
