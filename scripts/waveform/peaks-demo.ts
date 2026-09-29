/**
 * peaks-demo.ts —— 以 getAudioPeaks 为中心的最小可视化 demo。
 *
 * 目标:
 *   为单个音频文件调用 src/filesystem/audioProcessor.ts 里的 getAudioPeaks，
 *   产出 peaks 数据（JSON）以及一张用 peaks 画出的波形图（PNG），方便肉眼查看效果。
 *
 * 运行方式（无需先跑 tsc，node 直接执行 Typescript）:
 *   npm run peaks:demo -- <音频文件> [选项]
 *   node --require ./scripts/ts-runtime.js scripts/waveform/peaks-demo.ts <音频文件> [选项]
 *
 * 说明:
 *   - PNG 用 Node 内置 zlib 手写编码，不引入任何图像库，方便后续把这段渲染逻辑
 *     抽成服务端 / 前端可复用的模块。
 *   - getAudioPeaks 返回的 peakLevel 是 dBFS，这里转成线性幅度并按最大值归一化。
 */

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

interface Peak {
  ptsTime: number;
  peakLevel: number;
}

type RGB = [number, number, number];

const AUDIO_EXTS = ['.m4a', '.mp3', '.wav', '.flac', '.ogg', '.opus', '.aac'];

const BG: RGB = [15, 23, 42];
const GRID: RGB = [30, 41, 59];
const CENTER_LINE: RGB = [71, 85, 105];
const LOW_COLOR: RGB = [34, 211, 238];
const HIGH_COLOR: RGB = [251, 191, 36];

function mix(a: RGB, b: RGB, t: number): RGB {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

class Canvas {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;

  constructor(width: number, height: number, background: RGB) {
    this.width = width;
    this.height = height;
    this.data = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      this.data[i * 3] = background[0];
      this.data[i * 3 + 1] = background[1];
      this.data[i * 3 + 2] = background[2];
    }
  }

  set(x: number, y: number, color: RGB): void {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return;
    const i = (y * this.width + x) * 3;
    this.data[i] = color[0];
    this.data[i + 1] = color[1];
    this.data[i + 2] = color[2];
  }

  /** 在 x 列画一条从 y0 到 y1 的竖线（闭区间） */
  column(x: number, y0: number, y1: number, color: RGB): void {
    const top = Math.max(0, Math.min(this.height - 1, Math.round(Math.min(y0, y1))));
    const bottom = Math.max(0, Math.min(this.height - 1, Math.round(Math.max(y0, y1))));
    for (let y = top; y <= bottom; y++) this.set(x, y, color);
  }

  hLine(y: number, color: RGB): void {
    for (let x = 0; x < this.width; x++) this.set(x, y, color);
  }
}

// ── 最小 PNG 编码器（只用 Node 内置 zlib）──
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width: number, height: number, rgb: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: truecolor RGB
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // 每行滤波类型: None
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 把 getAudioPeaks 的结果画成波形图。
 * peakLevel 是 dBFS，先转成线性幅度 10^(dB/20)，再按整段最大值归一化，
 * 这样最响处接近满幅，动态起伏一目了然。
 */
export function renderPeaksToPng(peaks: Peak[], options: { width: number; height: number }): Buffer {
  const width = options.width;
  const height = options.height;
  const canvas = new Canvas(width, height, BG);
  const marginY = Math.max(4, Math.round(height * 0.12));
  const centerY = height / 2;
  const halfUsable = (height - marginY * 2) / 2;

  // 背景网格线（0 / 25% / 50% / 75% / 100%）
  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const y = Math.round(marginY + (height - marginY * 2) * fraction);
    canvas.hLine(y, fraction === 0.5 ? CENTER_LINE : GRID);
  }

  const amplitudes = peaks.map((p) => Math.pow(10, p.peakLevel / 20));
  let maxAmplitude = 1e-9;
  for (const amplitude of amplitudes) {
    if (amplitude > maxAmplitude) maxAmplitude = amplitude;
  }

  for (let x = 0; x < width; x++) {
    const position = peaks.length === 1 ? 0 : (x / (width - 1)) * (peaks.length - 1);
    const index0 = Math.floor(position);
    const index1 = Math.min(peaks.length - 1, index0 + 1);
    const t = position - index0;
    const amplitude = amplitudes[index0] * (1 - t) + amplitudes[index1] * t;
    const normalized = Math.min(1, amplitude / maxAmplitude);
    const halfHeight = normalized * halfUsable;
    // 越响越暖色，弱音偏青色
    canvas.column(x, centerY - halfHeight, centerY + halfHeight, mix(LOW_COLOR, HIGH_COLOR, Math.pow(normalized, 0.6)));
  }

  canvas.hLine(Math.round(centerY), CENTER_LINE);
  return encodePng(width, height, canvas.data);
}

// ── CLI ──
interface Options {
  input: string;
  interval: number;
  outDir: string;
  width: number;
  height: number;
  help: boolean;
}

function usage(): void {
  console.log('用法: npm run peaks:demo -- <音频文件> [选项]');
  console.log('      node --require ./scripts/ts-runtime.js scripts/waveform/peaks-demo.ts <音频文件> [选项]');
  console.log('');
  console.log('选项:');
  console.log('  -i, --interval <N>  getAudioPeaks 的 frameInterval，默认 20');
  console.log('  -o, --outdir <DIR>  输出目录，默认 scripts/out');
  console.log('  -w, --width <N>     图片宽度，默认按采样数自适应');
  console.log('      --height <N>    图片高度，默认 240');
  console.log('  -h, --help          显示帮助');
  console.log('');
  console.log('不传音频文件时，会自动选用 sqlite/transcode 下的第一个音频作为示例。');
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    input: '',
    interval: 20,
    outDir: '',
    width: 0,
    height: 240,
    help: false,
  };
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '-i' || arg === '--interval') {
      options.interval = parseInt(argv[++i], 10);
    } else if (arg === '-o' || arg === '--outdir') {
      options.outDir = argv[++i];
    } else if (arg === '-w' || arg === '--width') {
      options.width = parseInt(argv[++i], 10);
    } else if (arg === '--height') {
      options.height = parseInt(argv[++i], 10);
    } else if (arg.startsWith('-')) {
      throw new Error('未知参数: ' + arg);
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length > 0) options.input = positionals[0];
  if (!Number.isFinite(options.interval) || options.interval < 1) {
    throw new Error('--interval 必须是 >= 1 的整数');
  }
  if (!Number.isFinite(options.height) || options.height < 20) {
    throw new Error('--height 必须是 >= 20 的整数');
  }
  if (options.width !== 0 && (!Number.isFinite(options.width) || options.width < 20)) {
    throw new Error('--width 必须是 >= 20 的整数');
  }
  return options;
}

function findDefaultAudio(repoRoot: string): string | null {
  const dir = path.join(repoRoot, 'sqlite', 'transcode');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((name) => AUDIO_EXTS.includes(path.extname(name).toLowerCase()))
    .sort();
  return files.length > 0 ? path.join(dir, files[0]) : null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    usage();
    return;
  }

  const inputPath = options.input
    ? path.resolve(process.cwd(), options.input)
    : findDefaultAudio(repoRoot);

  if (!inputPath) {
    usage();
    throw new Error('找不到音频文件，请显式传入一个音频路径');
  }
  if (!fs.existsSync(inputPath) || !fs.statSync(inputPath).isFile()) {
    throw new Error('音频文件不存在: ' + inputPath);
  }

  const outDir = options.outDir
    ? path.resolve(process.cwd(), options.outDir)
    : path.join(__dirname, 'out');
  fs.mkdirSync(outDir, { recursive: true });

  // 延迟到真正要用时才加载 audioProcessor：避免 --help / 参数报错时也去初始化 config。
  // 这里用 require 而不是 import()，因为项目源文件是 CJS 语义（package.json type=commonjs），
  // ts-runtime.js 已在 require 层注册了 .ts 处理，扩展名省略也能正确解析。
  const { getAudioPeaks } = require('../../src/filesystem/audioProcessor') as typeof import('../../src/filesystem/audioProcessor');

  console.log('[peaks-demo] 输入音频 : ' + inputPath);
  console.log('[peaks-demo] frameInterval = ' + options.interval);

  const startedAt = Date.now();
  const peaks = await getAudioPeaks(inputPath, options.interval);
  const elapsedMs = Date.now() - startedAt;

  if (peaks.length === 0) {
    throw new Error('getAudioPeaks 没有返回任何数据');
  }

  const levels = peaks.map((p) => p.peakLevel);
  const minLevel = Math.min.apply(null, levels);
  const maxLevel = Math.max.apply(null, levels);
  const durationSec = peaks[peaks.length - 1].ptsTime;
  const baseName = path.basename(inputPath, path.extname(inputPath));

  const jsonPath = path.join(outDir, baseName + '.peaks.json');
  const pngPath = path.join(outDir, baseName + '.peaks.png');

  const jsonPayload = {
    source: inputPath,
    frameInterval: options.interval,
    generatedAt: new Date().toISOString(),
    count: peaks.length,
    durationSec,
    minPeakLevel: minLevel,
    maxPeakLevel: maxLevel,
    peaks,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(jsonPayload, null, 2));

  const sampleCount = peaks.length;
  const width = options.width || Math.min(2400, Math.max(640, sampleCount * 4));
  const png = renderPeaksToPng(peaks, { width, height: options.height });
  fs.writeFileSync(pngPath, png);

  console.log('[peaks-demo] 采样点   : ' + sampleCount + ' 个（' + elapsedMs + ' ms）');
  console.log('[peaks-demo] 时间范围 : 0 ~ ' + durationSec.toFixed(1) + ' s');
  console.log('[peaks-demo] 电平范围 : ' + minLevel.toFixed(1) + ' ~ ' + maxLevel.toFixed(1) + ' dBFS');
  console.log('[peaks-demo] 图片尺寸 : ' + width + ' x ' + options.height);
  console.log('[peaks-demo] 已输出 JSON: ' + jsonPath);
  console.log('[peaks-demo] 已输出 PNG : ' + pngPath + ' (' + formatBytes(png.length) + ')');
}

main().catch((error) => {
  console.error('[peaks-demo] 失败: ' + (error && error.message ? error.message : error));
  process.exitCode = 1;
});
