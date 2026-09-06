import path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import fs from 'fs';
import os from 'os';
import { genUniqueRandomName } from './utils';
import { noop } from 'lodash';
const tempDir = os.tmpdir();

// 生成一个转码任务的标记字符串，所有
export function genTranscodeTaskIdentifier(workId: number, hashIndex: number, targetBitRate: number): string {
  return `${workId}_${hashIndex}_${targetBitRate}`;
}

// 获得转码输出文件路径，m4a
export function genTranscodeOutputPath(workId: number, hashIndex: number, targetBitRate: number, transcodeOutputDirectory: string): string {
  const transcodeName = `${workId}_${hashIndex}_${targetBitRate}.m4a`; // default to aac
  return path.join(transcodeOutputDirectory, transcodeName);
}

// 获取临时转码输出文件路径，m4a
export function genTranscodeTempOutputPath(transcodeTempOutputDirectory: string): string {
  const transcodeTempName = genUniqueRandomName() + '.m4a';
  return path.join(transcodeTempOutputDirectory, transcodeTempName);
}

type ProgressCallbackParam = {"frames": number; "currentFps": number; "currentKbps": number; "targetSize": number; "timemark": string; "percent": number; };
// 封装转码为异步函数
export function convertAudioToM4a(
  inputFile: string, 
  outputFile: string, 
  bitRate=128,
  onProgress: (progress: ProgressCallbackParam) => void = noop
) {
    return new Promise<void>((resolve, reject) => {
      console.log(`transcode(bitRate:${bitRate}kb/s) start`);
      console.log(` input: `, inputFile);
      console.log(` temp output: `, outputFile);
      ffmpeg(inputFile)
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
            // progress like {"frames":null,"currentFps":null,"currentKbps":0,"targetSize":0,"timemark":"00:02:11.58","percent":60.87035700630925}
            onProgress(progress);
          }
        })
        .on('error', (err: Error) => {
          console.error(`转换失败: ${err.message}`);
          reject(err);
        })
        .run();
    });
  }

// 获取文件夹中的文件列表及其最后访问时间
function getFilesWithAccessTime(folder: string): { file: string; lastAccessTime: number; isFile: boolean }[] {
  const files = fs.readdirSync(folder);
  return files.map((file) => {
    const filePath = path.join(folder, file);
    const stats = fs.statSync(filePath);
    return {
      file: file,
      lastAccessTime: stats.atimeMs, // 文件的最后访问时间
      isFile: stats.isFile(),
    };
  }).filter(item => item.isFile); // 只保留文件，过滤掉文件夹
}

// 删除最近未访问的文件
export function deleteOldFiles(folder: string, maxFiles: number): void {
  console.warn(`清理转码缓存, maxFiles = ${maxFiles}, folder = ${folder}`);
  const files = getFilesWithAccessTime(folder);

  // 按最后访问时间排序（最早的排在前面）
  files.sort((a, b) => a.lastAccessTime - b.lastAccessTime);

  // 计算需要删除的文件数量
  const filesToDelete = Math.max(0, files.length - maxFiles);

  // 删除最早访问的文件
  for (let i = 0; i < filesToDelete; i++) {
    const filePath = path.join(folder, files[i].file);
    try {
      fs.unlinkSync(filePath);
    } catch(err) {
      console.log(`Deleted file failed: ${files[i].file}`, err);
    }
    console.log(`Deleted file: ${files[i].file}`);
  }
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
// 获取音频文件时长
function getAudioDuration(inputPath: string) {
  return new Promise<number>((resolve, reject) => {
    ffmpeg.ffprobe(inputPath, (err: unknown, metadata: unknown) => {
      if (err) {
        reject(err as Error);
      } else {
        resolve((metadata as { format: { duration: number } }).format.duration);
      }
    });
  });
}

// 生成临时文件夹路径
function generateTempDirPath() {
  let tempPath;
  do {
    tempPath = path.join(tempDir, `temp_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`);
  } while (fs.existsSync(tempPath));
  
  return tempPath;
}

// 递归删除文件夹
function deleteDirRecursive(dirPath: string): void {
  if (fs.existsSync(dirPath)) {
    const files = fs.readdirSync(dirPath);
    files.forEach(file => {
      const filePath = path.join(dirPath, file);
      if (fs.statSync(filePath).isDirectory()) {
        deleteDirRecursive(filePath);
      } else {
        fs.unlinkSync(filePath);
      }
    });
    fs.rmdirSync(dirPath);
  }
}

// 原始的 calculateLUFS 函数
export async function calculateLUFS(inputPath: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    // 构建基础命令
    const command = ffmpeg(inputPath)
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
function parseEbur128Summary(stderr: string): LoudnormLikeResult {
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

// 只读版整段测量: ebur128 filter, 不输出归一化音频
export async function calculateLUFSReadOnly(inputPath: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const command = ffmpeg(inputPath)
      .audioFilters('ebur128=framelog=quiet:peak=sample+true')
      .format("null")
      .output('-');

    // 捕获FFmpeg输出(quiet 模式没有逐帧日志, 只有结束时的汇总, 无需 console.log 转发)
    let stderr = '';
    command.on('stderr', (line: string) => {
      stderr += line + '\n';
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

// 整段测量方式: loudnorm(默认, 即原 calculateLUFSSplit 的行为) 或 ebur128 只读版
export type LufsMeasureMode = 'loudnorm' | 'ebur128';

// calculateLUFSSplitWithOption: 分段抽每段中间 10s → 拼接 → 用 mode 指定的整段测量方式计算响度。
//   mode='loudnorm' 等价于原 calculateLUFSSplit; mode='ebur128' 即 calculateLUFSSplitReadOnly
export async function calculateLUFSSplitWithOption(inputPath: string, mode: LufsMeasureMode = 'loudnorm'): Promise<number> {
  console.log('calculate lufs with: ', mode, inputPath);
  // 短音频回退、拼接后测量都走同一个整段测量函数, 保证与 mode 一致
  const measureWhole = mode === 'ebur128' ? calculateLUFSReadOnly : calculateLUFS;
  // 创建临时文件夹
  const tempDir = generateTempDirPath();
  fs.mkdirSync(tempDir);
  
  try {
    // 获取音频时长
    const duration = await getAudioDuration(inputPath);

    const one_hour_audio_duration = 60 * 60;
    const half_hour_audio_duration = 30 * 60;
 
    // 对于超过5分钟的音频，采用切分方法计算
    const splitInterval = duration < half_hour_audio_duration 
    ? 30 
    : (
      duration < one_hour_audio_duration 
      ? 60 
      : 120
    ); 
    const splitCountThreshold = 4;
    const middlePickInterval = 10;
    // 计算需要提取的区间数量
    const intervalCount = Math.ceil(duration / splitInterval);

    // 对于短于5分钟的音频，使用原始计算方法
    if (intervalCount < splitCountThreshold) {
      return measureWhole(inputPath);
    } else {
      const tempFiles = [];
      
      // 提取每个区间的10秒音频
      for (let i = 0; i < intervalCount; i++) {
        //       |<-----------splitInteval------------->|
        //                     |<------>|
        //                          ^
        //                          |-------- middlePickInterval
        const startSeconds = i * splitInterval;
        const startSecond = startSeconds + (splitInterval - middlePickInterval) / 2;
        const endSecond = startSeconds + (splitInterval + middlePickInterval) / 2;
        
        // 确保不超过音频总时长
        const actualStart = Math.min(startSecond, duration - 10);
        const actualEnd = Math.min(endSecond, duration);

        console.log(`split segments ${i}: ${actualStart.toFixed(2)} - ${actualEnd.toFixed(2)}`);
        
        if (actualEnd > actualStart) {
          const tempFile = path.join(tempDir, `segment_${i}.wav`);
          tempFiles.push(tempFile);
          
          // 提取音频片段
          await new Promise<void>((resolve, reject) => {
            ffmpeg(inputPath)
              .inputOptions(['-ss', actualStart.toString()])
              .inputOptions(['-t', (actualEnd - actualStart).toString()])
              .output(tempFile)
              .on('end', () => resolve())
              .on('error', reject)
              .run();
          });
        }
      }
      
      // 如果没有提取到任何片段，使用原始方法
      if (tempFiles.length === 0) {
        return measureWhole(inputPath);
      }
      
      // 创建文件列表文件，用于ffmpeg拼接
      const fileListPath = path.join(tempDir, 'filelist.txt');
      const fileListContent = tempFiles.map(file => `file '${file}'`).join('\n');
      fs.writeFileSync(fileListPath, fileListContent);
      
      // 拼接音频片段
      const concatenatedFile = path.join(tempDir, 'concatenated.wav');
      
      await new Promise<void>((resolve, reject) => {
        ffmpeg()
          .input(fileListPath)
          .inputOptions(['-f', 'concat'])
          .inputOptions(['-safe', '0'])
          .output(concatenatedFile)
          .on('end', () => resolve())
          .on('error', reject)
          .run();
      });
      
      // 对拼接后的音频计算响度(按 mode 选择 loudnorm 或 ebur128 只读)
      const result = await measureWhole(concatenatedFile);
      
      return result;
    }
  } catch (error) {
    // 如果获取时长失败，使用原始方法
    console.error('获取音频时长失败，使用原始计算方法:', error);
    return measureWhole(inputPath);
  } finally {
    // 清理临时文件夹
    try {
      deleteDirRecursive(tempDir);
    } catch (cleanupError) {
      console.error('清理临时文件失败:', cleanupError);
    }
  }
}

// calculateLUFSSplitReadOnly: 切分取中段拼接后, 用 ebur128 只读测量
// (等于 calculateLUFSSplitWithOption(inputPath, 'ebur128'))
export async function calculateLUFSSplitReadOnly(inputPath: string): Promise<number> {
  return calculateLUFSSplitWithOption(inputPath, 'ebur128');
}

// 从数组中均匀采样m个元素
function uniformSample<T>(arr: Array<T>, m: number): Array<T> {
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
    
    const command = ffmpeg(inputPath)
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