import ffmpeg from 'fluent-ffmpeg';
import { getSourceUserAgent } from './backend/sourceUserAgent';
import { getAudioFileDuration } from './utils';
import { noop } from 'lodash';

/**
 * 网盘直链（如百度网盘）会校验 User-Agent，UA 不对时 ffmpeg/ffprobe 直接 403。
 * 返回需要附加到**输入**上的参数；本地路径或无需鉴权的地址返回空数组。
 */
export function sourceInputOptions(source: string): string[] {
  const options: string[] = [];

  // http(s) 直链：网盘/CDN 冷缓存或并发时偶发连不上（实测约 12% 的请求直接 ETIMEDOUT，
  // 同样的 range 立刻重试就成功）。这几个选项让 ffmpeg 自己在连接层重试，而不是直接失败。
  if (/^https?:\/\//i.test(source)) {
    options.push(
      '-reconnect', '1',
      '-reconnect_on_network_error', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
    );
  }

  const userAgent = getSourceUserAgent(source);
  if (userAgent) options.push('-user_agent', userAgent);
  return options;
}

/** 等价于 ffmpeg(source)，但会为网盘直链自动补上鉴权 UA */
function ffmpegRead(source: string) {
  const command = ffmpeg(source);
  const options = sourceInputOptions(source);
  if (options.length > 0) command.inputOptions(options);
  return command;
}

// 生成一个转码任务的标记字符串，所有
export function genTranscodeTaskIdentifier(workId: number, hashIndex: number, targetBitRate: number): string {
  return `${workId}_${hashIndex}_${targetBitRate}`;
}


// fluent-ffmpeg 的进度回调字段。percent 我们不采用它给出的值（见 convertAudioToM4a）
type ProgressCallbackParam = {"frames": number; "currentFps": number; "currentKbps": number; "targetSize": number; "timemark": string; "percent"?: number; };

/** 把 ffmpeg 的 timemark（形如 "00:12:34.56"）解析为秒 */
export function timemarkToSeconds(timemark: string): number {
  const parts = String(timemark).split(':');
  if (parts.length !== 3) return NaN;
  const [h, m, s] = parts.map(Number);
  if ([h, m, s].some((v) => isNaN(v))) return NaN;
  return h * 3600 + m * 60 + s;
}
// 封装转码为异步函数
export async function convertAudioToM4a(
  inputFile: string, 
  outputFile: string, 
  bitRate=128,
  onProgress: (progress: ProgressCallbackParam) => void = noop
) {
    // 进度百分比由我们自己算，完全不使用 fluent-ffmpeg 的 progress.percent：
    // 后者的计算依赖 fluent-ffmpeg 内部对输入的一次 ffprobe，而那次 probe 不会带上我们设置的
    // 输入选项，远程直链（如百度需要 pan.baidu.com UA）会 probe 失败 → percent 永远缺失。
    // 这里先用自己那条（带 UA 的）ffprobe 取一次时长即可。
    const sourceDurationSec = await getAudioFileDuration(inputFile);
    console.log(` transcode source duration = ${sourceDurationSec}s`);

    return new Promise<void>((resolve, reject) => {
      console.log(`transcode(bitRate:${bitRate}kb/s) start`);
      console.log(` input: `, inputFile);
      console.log(` temp output: `, outputFile);

      // 网盘直链需要特定 UA（百度要求 pan.baidu.com），否则 403 sign error；
      // http(s) 输入还会带上连接层重试选项（见 sourceInputOptions）
      const inputOptions = sourceInputOptions(inputFile);
      if (inputOptions.length > 0) {
        console.log(` input options: `, inputOptions.join(' '));
      }

      const command = ffmpeg(inputFile);
      if (inputOptions.length > 0) {
        command.inputOptions(inputOptions);
      }

      command
        .audioCodec("aac") // 指定音频编码为 AAC
        .format('ipod')
        .audioBitrate(bitRate)
        .noVideo() // 禁止输出视频流
        .output(outputFile)
        .outputOptions([
          "-movflags frag_keyframe+empty_moov", // 这些选项将 MP4 文件拆分为多个片段，并将元数据（moov）放在文件开头，使其适合流式传输，否则ffmpeg无法直接写入流内，导致转码失败
        ])
        .on('end', () => {
          console.log('transcode finished');
          resolve();
        })
        .on('progress', (progress: ProgressCallbackParam) => {
          console.log(` transcoding progress: ${JSON.stringify(progress)}`);
          if (onProgress) {
            // 统一用自己的时长 + timemark 计算百分比（忽略 fluent-ffmpeg 给出的 percent）
            const seconds = timemarkToSeconds(progress.timemark);
            const percent = (sourceDurationSec > 0 && Number.isFinite(seconds) && seconds >= 0)
              ? Math.min(100, (seconds / sourceDurationSec) * 100)
              : undefined;

            onProgress({ ...progress, percent });
          }
        })
        .on('error', (err: Error) => {
          console.error(`转换失败: ${err.message}`);
          reject(err);
        })
        .run();
    });
  }


/**
 * 计算音频LUFS值
 * @param {string} inputPath 输入文件路径
 * @returns {Promise<Object>} 包含响度数据的JSON对象
 * {
      "input_i": "-8.11", // lufs
      "input_tp": "1.24",
      "input_lra": "14.50",
      "input_thresh": "-18.95",
      "output_i": "-22.65",
      "output_tp": "-10.21",
      "output_lra": "10.60",
      "output_thresh": "-33.14",
      "normalization_type": "dynamic",
      "target_offset": "-1.35"
    }
 */
// 原始的 calculateLUFS 函数
export async function calculateLUFS(inputPath: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    // 构建基础命令
    const command = ffmpegRead(inputPath)
      .audioFilters('loudnorm=print_format=json')
      .format("null")
      .output('-');

    // 捕获FFmpeg输出
    let stderr = '';
    command.on('stderr', (line: string) => {
      console.log(line);
      stderr += line;
    });

    command.on('end', () => {
      try {
        // 从stderr中提取JSON数据
        const jsonStart = stderr.indexOf('{');
        const jsonEnd = stderr.lastIndexOf('}') + 1;
        const jsonString = stderr.slice(jsonStart, jsonEnd);
        const result = JSON.parse(jsonString);
        
        resolve(result);
      } catch (e) {
        reject(new Error(`解析失败: ${e.message}\n原始输出: ${stderr}`));
      }
    });

    command.on('error', reject);
    command.run();
  });
}

// ─────────────────────────────────────────────────────────────
// 只读版整段测量(ebur128): 单遍解码统计响度(EBU R128 / ITU-R BS.1770),
// 不做归一化音频输出 —— 相比 loudnorm(print_format=json) 通常快 4~6 倍。
// 返回字段结构与 calculateLUFS 一致, 便于上层直接使用;
// output_* / normalization_type / target_offset 属于归一化相关字段, 只读模式没有, 置空字符串。
// 注意: ebur128 汇总按 1 位小数打印, 与 loudnorm 的 2 位小数相比约有 ±0.05~0.1 LU 的显示差。
// ─────────────────────────────────────────────────────────────
interface LoudnormLikeResult {
  input_i: string; input_tp: string; input_lra: string; input_thresh: string;
  output_i: string; output_tp: string; output_lra: string; output_thresh: string;
  normalization_type: string; target_offset: string;
}

// 从 ebur128 filter 结束时的 stderr 汇总里解析 I / Threshold / LRA / True peak
export function parseEbur128Summary(stderr: string): LoudnormLikeResult {
  const numFmt = (raw: string | undefined): string => {
    if (raw === undefined) return '';
    const v = parseFloat(raw);
    return Number.isFinite(v) ? v.toFixed(2) : '';
  };
  const grab = (re: RegExp): string | undefined => {
    const m = stderr.match(re);
    return m ? m[1] : undefined;
  };

  // 按行跟踪 Sample peak / True peak 小节, 取 True peak(对应 loudnorm 的 input_tp)
  let section = '';
  let samplePeak: string | undefined;
  let truePeak: string | undefined;
  for (const line of stderr.split('\n')) {
    const t = line.trim();
    if (t === 'Sample peak:') { section = 'sample'; continue; }
    if (t === 'True peak:') { section = 'true'; continue; }
    const pm = /^Peak:\s+(-?\d+(?:\.\d+)?|-inf|inf|nan)\s+dBFS/.exec(t);
    if (pm) {
      if (section === 'sample') samplePeak = pm[1];
      else if (section === 'true') truePeak = pm[1];
    }
  }

  const I = grab(/(?:^|\n)\s*I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/);
  if (I === undefined) {
    throw new Error('ebur128 输出里找不到 Integrated loudness (I:)');
  }
  // 第一个 Threshold 是整体响度的绝对门限(对应 loudnorm input_thresh)
  const threshold = grab(/(?:^|\n)\s*Threshold:\s+(-?\d+(?:\.\d+)?)\s+LUFS/);
  const lra = grab(/(?:^|\n)\s*LRA:\s+(-?\d+(?:\.\d+)?)\s+LU/);

  return {
    input_i: numFmt(I),
    input_tp: numFmt(truePeak ?? samplePeak),
    input_lra: numFmt(lra),
    input_thresh: numFmt(threshold),
    output_i: '', output_tp: '', output_lra: '', output_thresh: '',
    normalization_type: '', target_offset: '',
  };
}

/**
 * 单次 ebur128 只读测量。
 * peakMode: 'sample+true'（同时统计 sample / true peak）或 'sample'（仅 sample peak）。
 * onProgress 百分比用「自己 probe 的时长 + ffmpeg timemark」算，与 convertAudioToM4a 同思路
 * （fluent-ffmpeg 自带的 percent 依赖它内部 probe，远程直链缺 UA 会拿不到）。
 */
function runEbur128(
  inputPath: string,
  peakMode: string,
  durationSec: number | undefined,
  onProgress: ((percent: number) => void) | undefined,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const command = ffmpegRead(inputPath)
      // 不能用 framelog=quiet：ffmpeg 4.4（Ubuntu 22.04）会因此触发 ebur128 输出 pad
      // 重配失败（Error reinitializing filters! Failed to inject frame...），去掉后
      // 4.4 与 8.x 都正常。代价是每 ~100ms 多一行进度日志，下面的 stderr 只留尾部即可。
      .audioFilters('ebur128=peak=' + peakMode)
      .format("null")
      .output('-');

    let lastReportAt = 0;
    if (onProgress) {
      command.on('progress', (progress: ProgressCallbackParam) => {
        const dur = durationSec;
        if (!(typeof dur === 'number' && dur > 0)) return;
        const seconds = timemarkToSeconds(progress.timemark);
        if (!Number.isFinite(seconds) || seconds < 0) return;
        const now = Date.now();
        if (now - lastReportAt < 250) return;
        lastReportAt = now;
        onProgress(Math.min(99, Math.floor((seconds / dur) * 100)));
      });
    }

    // 捕获 FFmpeg 输出（不转发到 console）。去掉 framelog=quiet 后 ebur128 会周期性
    // 输出进度行；只保留尾部，够 parseEbur128Summary 读结尾的汇总即可，避免长音频占内存。
    const STDERR_KEEP_BYTES = 512 * 1024;
    let stderr = '';
    command.on('stderr', (line: string) => {
      stderr += line + '\n';
      if (stderr.length > STDERR_KEEP_BYTES * 2) stderr = stderr.slice(-STDERR_KEEP_BYTES);
    });

    command.on('end', () => {
      try {
        const result = parseEbur128Summary(stderr);
        resolve(result as unknown as number); // 实际 resolve 的是 loudnorm 同结构对象
      } catch (e) {
        reject(new Error(`解析失败: ${(e as Error).message}\n原始输出: ${stderr}`));
      }
    });

    command.on('error', reject);
    command.run();
  });
}

/**
 * ffmpeg 4.4（Ubuntu 22.04 默认）等旧版本开启 true peak 后，ebur128 输出 pad 的
 * channel layout 无法配置，报 "Error reinitializing filters! Failed to inject frame..."，
 * 即 ffmpeg ticket #9723。命中该特征时回退到只统计 sample peak。
 */
const EBUR128_TRUE_PEAK_UNSUPPORTED = /reinitializing filters|inject frame into filter network|Failed to configure output pad/i;

// 只读版整段测量: ebur128 filter, 不输出归一化音频。
// 默认同时统计 sample + true peak（input_tp 取 true peak）；旧版 ffmpeg 不可用时自动回退 peak=sample。
export async function calculateLUFSReadOnly(
  inputPath: string,
  options: { onProgress?: (percent: number) => void; durationSec?: number } = {},
): Promise<number> {
  const { onProgress } = options;
  let durationSec = options.durationSec;
  if (onProgress && !(typeof durationSec === 'number' && durationSec > 0)) {
    const probed = await getAudioFileDuration(inputPath);
    durationSec = Number.isFinite(probed) && probed > 0 ? probed : undefined;
  }
  try {
    return await runEbur128(inputPath, 'sample+true', durationSec, onProgress);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!EBUR128_TRUE_PEAK_UNSUPPORTED.test(msg)) throw e;
    console.warn('ebur128 true peak 不可用，回退 peak=sample：' + msg.split('\n')[0]);
    return await runEbur128(inputPath, 'sample', durationSec, onProgress);
  }
}

// 从数组中均匀采样m个元素
export function uniformSample<T>(arr: Array<T>, m: number): Array<T> {
  if (m >= arr.length) return [...arr]; // 如果m≥n直接返回副本
  const step = (arr.length - 1) / (m - 1); // 计算理论间隔
  return Array.from({ length: m }, (_, i) => {
    // const start = Math.round(i * step);
    // const end = Math.min(Math.round(i * (step + 1)), arr.lengty)

    // let maxTuple = 
    const index = Math.round(i * step); // 四舍五入到最近索引
    return arr[index];
  });
}

// return [{pts_time: 10.0, Peak_level: -37.3}, ...]
export async function getAudioPeaks(inputPath: string, frameInterval = 20): Promise<Array<{ ptsTime: number; peakLevel: number }>> {
  return new Promise<Array<{ ptsTime: number; peakLevel: number }>>((resolve, reject) => {
    const ptsTimeRegex = /frame:\d+\s*pts:\d+\s*pts_time:([\d.]+)/;
    const peakLeveRegex = /lavfi.astats.Overall.Peak_level=([-\d.inf]+)/;
    
    const command = ffmpegRead(inputPath)
      .complexFilter([
        {
          filter: 'astats',
          options: { metadata: 1, reset: 1 },
          outputs: 'astats'
        },
        {
          filter: 'aselect',
          options: { expr: `not(mod(n,${frameInterval}))` },
          inputs: 'astats',
          outputs: 'aselect'
        },
        {
          filter: 'ametadata',
          options: { mode: 'print', key: 'lavfi.astats.Overall.Peak_level' },
          inputs: 'aselect'
        }
      ])
      .outputOptions('-f', 'null')
      .output('-');

      const datas: Array<{ ptsTime: number; peakLevel: number | null }> = []; // [{pts_time: 10.0, Peak_level: -37.3}, ...]
      command.on('stderr', (line: string) => {
        // console.log(line); // 电平统计的这个日志太多了，给他关掉
        if (!line.includes("Parsed_ametadata")) {
          return;
        }

        let match: RegExpExecArray;
        if ((match = ptsTimeRegex.exec(line)) !== null) {
          datas.push({
            ptsTime: parseFloat(match[1]),
            peakLevel: null,
          });
        }
        if ((match = peakLeveRegex.exec(line)) !== null && datas.length > 0) {
          const last = datas[datas.length - 1];
          const level = parseFloat(match[1]);
          if (isFinite(level)) {
            last.peakLevel = level;
          } else {
            datas.pop();
          }
        }
      });

      command.on('end', () => {
        if (datas.length <= 0) {
          reject(new Error('解析电平水平失败'));
          return;
        }

        let retDatas = datas.filter(e => (isFinite(e.ptsTime) && isFinite(e.peakLevel)));
        // 只保留最终有限个数据
        const maxSamples = 200;
        if (retDatas.length > maxSamples) {
          // retDatas = maxSample(retDatas, maxSamples);
          retDatas = uniformSample(retDatas, maxSamples);
        }
        resolve(retDatas);
      });
      command.on('error', reject);
      command.run();
  });
}