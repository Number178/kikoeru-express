
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const { genUniqueRandomName } = require('./utils');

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
function convertAudioToM4a(inputFile, outputFile, bitRate=128, onProgress=null) {
    return new Promise((resolve, reject) => {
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
async function calculateLUFS(inputPath) {
  return new Promise((resolve, reject) => {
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
        // resolve({
        //   integrated: parseFloat(result.input_i), // lufs
        //   truePeak: parseFloat(result.input_tp),
        //   lra: parseFloat(result.input_lra),
        //   threshold: parseFloat(result.input_thresh)
        // });
      } catch (e) {
        reject(new Error(`解析失败: ${e.message}\n原始输出: ${stderr}`));
      }
    });

    command.on('error', reject);
    command.run();
  });
}

module.exports = {
  genTranscodeTaskIdentifier,
  genTranscodeOutputPath,
  genTranscodeTempOutputPath,
  convertAudioToM4a,
  deleteOldFiles,
  calculateLUFS,
}
