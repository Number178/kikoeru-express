/**
 * LUFS 计算实现注册表（被测对象）。
 *
 * 说明:
 *  - 这里"懒加载"服务器里的真实实现 —— dist/src/filesystem/audioProcessor.js，
 *    保证测的是线上同一份代码。修改 src 后记得在仓库根目录执行 npm run build。
 *  - 之后新增/优化实现时，只需往 IMPLEMENTATIONS 数组里 push 一项，即可自动参与速度对比。
 */
import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';

/** loudnorm print_format=json 的输出（单遍模式，字段均为字符串）；ebur128 只读版字段结构相同，归一化字段为空 */
export interface LoudnormReport {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  output_i: string;
  output_tp: string;
  output_lra: string;
  output_thresh: string;
  normalization_type: string;
  target_offset: string;
}

export type LufsMeasureMode = 'loudnorm' | 'ebur128';

export interface LufsImplementation {
  id: string;
  description: string;
  run: (inputPath: string) => Promise<LoudnormReport>;
}

interface ServerAudioProcessor {
  calculateLUFS(inputPath: string): Promise<LoudnormReport>;
  calculateLUFSReadOnly(inputPath: string): Promise<LoudnormReport>;
  calculateLUFSSplitWithOption(inputPath: string, mode?: LufsMeasureMode): Promise<LoudnormReport>;
  calculateLUFSSplitReadOnly(inputPath: string): Promise<LoudnormReport>;
}

/** 服务器编译产物相对本文件（out/）的路径: bench/out/../../dist/... */
export const SERVER_MODULE_PATH = path.resolve(__dirname, '../../dist/src/filesystem/audioProcessor.js');

const nodeRequire = createRequire(__filename); // 注意: CommonJS 编译目标下顶层不能用名字 'require'
let cachedModule: ServerAudioProcessor | null = null;

/** 懒加载服务器实现（首次 require 会连带初始化 config，属正常现象） */
export function loadServerAudioProcessor(): ServerAudioProcessor {
  if (!cachedModule) {
    if (!fs.existsSync(SERVER_MODULE_PATH)) {
      throw new Error(
        `找不到服务器实现模块: ${SERVER_MODULE_PATH}\n请在仓库根目录执行 npm run build 生成 dist 后再运行本 demo。`
      );
    }
    cachedModule = nodeRequire(SERVER_MODULE_PATH) as ServerAudioProcessor;
  }
  return cachedModule;
}

export function serverModuleInfo(): { path: string; mtime: string } {
  loadServerAudioProcessor();
  const st = fs.statSync(SERVER_MODULE_PATH);
  return { path: SERVER_MODULE_PATH, mtime: new Date(st.mtimeMs).toISOString() };
}

// ─────────────────────────────────────────────────────────────
// 被测实现注册表：往里加一项，基准测试就会自动多一行。
// 四个对照组合:
//   1. 整段 loudnorm(带输出/两遍处理)        —— calculateLUFS
//   2. 整段 ebur128 只读统计                  —— calculateLUFSReadOnly
//   3. 切分抽中段+拼接 + loudnorm            —— calculateLUFSSplitWithOption('loudnorm')，即原 calculateLUFSSplit
//   4. 切分抽中段+拼接 + ebur128 只读        —— calculateLUFSSplitWithOption('ebur128')，即 calculateLUFSSplitReadOnly
// ─────────────────────────────────────────────────────────────
export const IMPLEMENTATIONS: LufsImplementation[] = [
  {
    id: 'calculateLUFS',
    description: '整段 loudnorm(print_format=json)，从 stderr 解析 JSON —— 基准',
    run: (p) => loadServerAudioProcessor().calculateLUFS(p),
  },
  {
    id: 'calculateLUFSReadOnly',
    description: '整段 ebur128(framelog=quiet) 只读统计，解析汇总 I/LRA/TruePeak',
    run: (p) => loadServerAudioProcessor().calculateLUFSReadOnly(p),
  },
  {
    id: 'calculateLUFSSplitWithOption(loudnorm)',
    description: 'ffprobe→按区间只抽每段中间10s→拼接→loudnorm（原 calculateLUFSSplit；<90s 回退整段）',
    run: (p) => loadServerAudioProcessor().calculateLUFSSplitWithOption(p, 'loudnorm'),
  },
  {
    id: 'calculateLUFSSplitWithOption(ebur128)',
    description: '同左但拼接后用 ebur128 只读测量（即 calculateLUFSSplitReadOnly）',
    run: (p) => loadServerAudioProcessor().calculateLUFSSplitWithOption(p, 'ebur128'),
  },
  // 之后新增的实现示例：
  // {
  //   id: 'calculateLUFSNative',
  //   description: '例如: 新的优化实现(整段 libebur128 直算等)',
  //   run: async (p) => { ... },
  // },
];
