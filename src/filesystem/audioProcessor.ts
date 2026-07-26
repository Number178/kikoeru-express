// @ts-nocheck

import path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import fs from 'fs';
import { genUniqueRandomName } from './utils';

// 生成一个转码任务的标记字符串，所有
function genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate) {
  return `${workId}_${hashIndex}_${targetBitRate}`;
}

// 获得转码输出文件路径，m4a
function genTranscodeOutputPath(workId, hashIndex, targetBitRate, transcodeOutputDirectory) {
  const transcodeName = `${workId}_${hashIndex}_${targetBitRate}.m4a`; // default to aac
  return path.join(transcodeOutputDirectory, transcodeName);
}

// 获取临时转码输出文件路径，m4a
function genTranscodeTempOutputPath(transcodeTempOutputDirectory) {
  const transcodeTempName = genUniqueRandomName() + '.m4a';
  return path.join(transcodeTempOutputDirectory, transcodeTempName);
}

// 封装转码为异步函数
function convertAudioToM4a(inputFile: any, outputFile: any, bitRate=128, onProgress: any=null) {
    return new Promise<void>((resolve: any, reject: any) => {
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
        .on('progress', (progress) => {
          console.log(` transcoding progress: ${JSON.stringify(progress)}`);
          if (onProgress) {
            // progress like {"frames":null,"currentFps":null,"currentKbps":0,"targetSize":0,"timemark":"00:02:11.58","percent":60.87035700630925}
            onProgress(progress);
          }
        })
        .on('error', (err) => {
          console.error(`转换失败: ${err.message}`);
          reject(err);
        })
        .run();
    });
  }

// 获取文件夹中的文件列表及其最后访问时间
function getFilesWithAccessTime(folder) {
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
function deleteOldFiles(folder, maxFiles) {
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
function getAudioDuration(inputPath: any) {
  return new Promise<any>((resolve: any, reject: any) => {
    ffmpeg.ffprobe(inputPath, (err, metadata) => {
      if (err) {
        reject(err);
      } else {
        resolve(metadata.format.duration);
      }
    });
  });
}

// 生成临时文件路径
function generateTempFilePath() {
  const tempDir = require('os').tmpdir();
  const fs = require('fs');
  const path = require('path');
  
  let tempPath;
  do {
    tempPath = path.join(tempDir, `temp_${Date.now()}_${Math.random().toString(36).substr(2, 9)}.wav`);
  } while (fs.existsSync(tempPath));
  
  return tempPath;
}

// 生成临时文件夹路径
function generateTempDirPath() {
  const tempDir = require('os').tmpdir();
  const fs = require('fs');
  const path = require('path');
  
  let tempPath;
  do {
    tempPath = path.join(tempDir, `temp_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`);
  } while (fs.existsSync(tempPath));
  
  return tempPath;
}

// 递归删除文件夹
function deleteDirRecursive(dirPath) {
  const fs = require('fs');
  const path = require('path');
  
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
async function calculateLUFS(inputPath: any) {
  return new Promise<any>((resolve: any, reject: any) => {
    // 构建基础命令
    const command = ffmpeg(inputPath)
      .audioFilters('loudnorm=print_format=json')
      .format("null")
      .output('-');

    // 捕获FFmpeg输出
    let stderr = '';
    command.on('stderr', (line) => {
      console.log(line);
      stderr += line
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

// 优化后的 calculateLUFSSplit 函数
async function calculateLUFSSplit(inputPath) {
  // 创建临时文件夹
  const fs = require('fs');
  const path = require('path');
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
    const splitCountThreshold = 4
    const middlePickInterval = 10;
    // 计算需要提取的区间数量
    const intervalCount = Math.ceil(duration / splitInterval);

    // 对于短于5分钟的音频，使用原始计算方法
    if (intervalCount < splitCountThreshold) {
      return calculateLUFS(inputPath);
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
          await new Promise<void>((resolve: any, reject: any) => {
            ffmpeg(inputPath)
              .inputOptions('-ss', actualStart.toString())
              .inputOptions('-t', (actualEnd - actualStart).toString())
              .output(tempFile)
              .on('end', resolve)
              .on('error', reject)
              .run();
          });
        }
      }
      
      // 如果没有提取到任何片段，使用原始方法
      if (tempFiles.length === 0) {
        return calculateLUFS(inputPath);
      }
      
      // 创建文件列表文件，用于ffmpeg拼接
      const fileListPath = path.join(tempDir, 'filelist.txt');
      const fileListContent = tempFiles.map(file => `file '${file}'`).join('\n');
      fs.writeFileSync(fileListPath, fileListContent);
      
      // 拼接音频片段
      const concatenatedFile = path.join(tempDir, 'concatenated.wav');
      
      await new Promise<void>((resolve: any, reject: any) => {
        ffmpeg()
          .input(fileListPath)
          .inputOptions('-f', 'concat')
          .inputOptions('-safe', '0')
          .output(concatenatedFile)
          .on('end', resolve)
          .on('error', reject)
          .run();
      });
      
      // 对拼接后的音频计算loudnorm
      const result = await calculateLUFS(concatenatedFile);
      
      return result;
    }
  } catch (error) {
    // 如果获取时长失败，使用原始方法
    console.error('获取音频时长失败，使用原始计算方法:', error);
    return calculateLUFS(inputPath);
  } finally {
    // 清理临时文件夹
    try {
      deleteDirRecursive(tempDir);
    } catch (cleanupError) {
      console.error('清理临时文件失败:', cleanupError);
    }
  }
}

function uniformSample(arr, m) {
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

function maxSample(arr, m) {
  if (m >= arr.length) return [...arr]; // 如果m≥n直接返回副本
  const step = (arr.length - 1) / (m - 1); // 计算理论间隔
  return Array.from({ length: m }, (_, i) => {
    const start = Math.round(i * step);
    const end = Math.min(Math.round(i * (step + 1)), arr.lengty)

    let maxTuple = arr[start];
    for (let i = start; i < end; ++i) {
      if (arr[i].peakLevel > maxTuple.peakLevel) {
        maxTuple = arr[i];
      }
    }
    return maxTuple;
    // const index = Math.round(i * step); // 四舍五入到最近索引
    // return arr[index];
  });
}

// return [{pts_time: 10.0, Peak_level: -37.3}, ...]
async function getAudioPeaks(inputPath: any, frameInterval = 20) {
  return new Promise<any>((resolve: any, reject: any) => {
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

      const datas = []; // [{pts_time: 10.0, Peak_level: -37.3}, ...]
      command.on('stderr', (line) => {
        // console.log(line); // 电平统计的这个日志太多了，给他关掉
        if (!line.includes("Parsed_ametadata")) {
          return;
        }

        let match = null;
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
          reject(new Error('解析电平水平失败'))
          return;
        }

        let retDatas = datas.filter(e => (isFinite(e.ptsTime) && isFinite(e.peakLevel)))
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

export {
  genTranscodeTaskIdentifier,
  genTranscodeOutputPath,
  genTranscodeTempOutputPath,
  convertAudioToM4a,
  deleteOldFiles,
  calculateLUFS,
  calculateLUFSSplit,
  getAudioPeaks,
};

export {};
