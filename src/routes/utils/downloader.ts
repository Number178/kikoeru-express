// 断点续传下载功能


const fs = require('fs');
const path = require('path');
const axios = require('../../scraper/axios'); // 数据请求
const { EventEmitter } = require('events');
const { CancelToken } = require('axios');

class ResilientDownloader extends EventEmitter {
  constructor(options: any = {}) {
    super();
    this.tempDir = options.tempDir || './downloads/temp';
    this.maxRetries = options.maxRetries || 10; // 最大重试次数
    this.retryDelay = options.retryDelay || 60000; // 1分钟重试延迟
    // this.chunkSize = options.chunkSize || 5 * 1024 * 1024; // 5MB分块
    this.timeout = options.timeout || 300000; // 5分钟超时
    this.taskInfo = options.taskInfo;

    if (!this.taskInfo) {
        throw new Error("missiong taskInfo ...");
    }
    
    // 创建临时目录
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  /**
   * 主下载方法
   * @param {string} url 下载URL
   * @param {string} outputPath 最终输出路径
   * @param {string} tempFileName 临时文件名（可选）
   */
  async download(url, outputPath, tempFileName = null) {
    const tempFile = tempFileName || this._generateTempName(url);
    const tempFilePath = path.join(this.tempDir, tempFile);
    
    console.log(`开始下载: ${url}`);
    console.log(`临时文件: ${tempFilePath}`);
    console.log(`输出文件: ${outputPath}`);

    let attempt = 0;
    let lastError = null;

    while (attempt <= this.maxRetries && !this.taskInfo.stop) {
      try {
        attempt++;
        
        if (attempt > 1) {
          console.log(`第 ${attempt} 次重试下载...`);
          this.emit('retry', { attempt, url, tempFilePath });
        }

        await this._downloadWithResume(url, tempFilePath);
        
        // 下载完成，移动文件到最终位置
        fs.renameSync(tempFilePath, outputPath);
        console.log(`下载完成: ${outputPath}`);
        this.emit('complete', { url, outputPath, tempFilePath });
        return;

      } catch (error) {
        lastError = error;
        console.error(`下载尝试 ${attempt} 失败:`, error.message);

        if (attempt <= this.maxRetries 
          && !this.taskInfo.stop /** 如果任务已经终止的话，说明异常是因为cancelToken终止的，此时不需要重试下载了 */
        ) {
          console.log(`等待 ${this.retryDelay / 1000} 秒后重试...`);
          this.emit('error', { error, attempt, url, tempFilePath });
          await this._wait(this.retryDelay);
        }
      }
    }

    // 所有重试都失败
    const finalError = new Error(`下载失败，经过 ${this.maxRetries} 次重试后仍无法完成: ${lastError.message}`);
    this.emit('failed', { error: finalError, url, tempFilePath });
    throw finalError;
  }

  /**
   * 带断点续传的下载实现
   */
  async _downloadWithResume(url, tempFilePath) {
    // 获取已下载的字节数
    const existingSize = this._getExistingSize(tempFilePath);
    let startByte = existingSize;
    
    console.log(`当前已下载: ${this._formatBytes(existingSize)}`);

    // 检查服务器是否支持范围请求
    let supportsRange = true;
    try {
      const headResponse = await axios.head(url, { timeout: this.timeout });
      supportsRange = headResponse.headers['accept-ranges'] === 'bytes';
    } catch (error) {
      console.log('HEAD请求失败，假设服务器支持范围请求');
    }

    if (!supportsRange && existingSize > 0) {
      console.log('服务器不支持断点续传，重新开始下载');
      fs.unlinkSync(tempFilePath);
      startByte = 0;
    }

    const writer = fs.createWriteStream(tempFilePath, {
      flags: startByte > 0 ? 'a' : 'w', // 追加或新建
    });

    let downloadedBytes = startByte;
    let totalSize = null;

    try {
      const headers = {};
      if (supportsRange && startByte > 0) {
        headers['Range'] = `bytes=${startByte}-`;
      }

      // 创建一个 CancelToken source，用于中断axios流
      const cancelTokenSource = CancelToken.source();

      const response = await axios({
        method: 'GET',
        url: url,
        responseType: 'stream',
        headers: headers,
        timeout: this.timeout,
        // 优化TCP连接
        httpAgent: new (require('http') as any).Agent({ keepAlive: true }),
        httpsAgent: new (require('https') as any).Agent({ keepAlive: true }),
        cancelToken: cancelTokenSource.token, // 关联取消令牌
      });

      // 获取文件总大小
      const contentRange = response.headers['content-range'];
      if (contentRange) {
        totalSize = parseInt(contentRange.split('/')[1]);
      } else {
        totalSize = parseInt(response.headers['content-length']) || null;
      }

      console.log(`文件总大小: ${totalSize ? this._formatBytes(totalSize) : '未知'}`);
      this.emit('progress', { downloaded: downloadedBytes, total: totalSize });

      return new Promise<void>((resolve, reject) => {
        let lastProgressUpdate = Date.now();
        
        response.data.on('data', (chunk) => {
          downloadedBytes += chunk.length;

          if (this.taskInfo.stop) {
            cancelTokenSource.cancel('canceled by task stop event');
            return;
          }
          
          // 限制进度更新频率（每秒最多4次）
          const now = Date.now();
          if (now - lastProgressUpdate > 250) {
            const progress = totalSize ? (downloadedBytes / totalSize * 100).toFixed(1) : '未知';
            console.log(`下载进度: ${this._formatBytes(downloadedBytes)} / ${totalSize ? this._formatBytes(totalSize) : '未知'} (${progress}%)`);
            this.emit('progress', { 
              downloaded: downloadedBytes, 
              total: totalSize,
              percentage: totalSize ? (downloadedBytes / totalSize * 100) : null
            });
            lastProgressUpdate = now;
          }
        });

        response.data.on('end', () => {
          writer.end();
          console.log('数据流结束');
        });

        writer.on('finish', () => {
          console.log('文件写入完成');
          resolve();
        });

        writer.on('error', (err) => {
          console.error('文件写入错误:', err);
          reject(new Error(`文件写入失败: ${err.message}`));
        });

        response.data.on('error', (err) => {
          console.error('数据流错误:', err);
          reject(new Error(`下载流错误: ${err.message}`));
        });

        // 管道数据传输
        response.data.pipe(writer);
      });

    } catch (error) {
      writer.destroy();
      throw error;
    }
  }

  /**
   * 获取已存在的文件大小
   */
  _getExistingSize(filePath) {
    try {
      if (fs.existsSync(filePath)) {
        const stats = fs.statSync(filePath);
        return stats.size;
      }
    } catch (error) {
      console.warn('获取文件大小失败:', error.message);
    }
    return 0;
  }

  /**
   * 生成临时文件名
   */
  _generateTempName(url) {
    const timestamp = Date.now();
    const urlHash = Buffer.from(url).toString('base64').replace(/[^a-zA-Z0-9]/g, '').substring(0, 10);
    return `download_${urlHash}_${timestamp}.tmp`;
  }

  /**
   * 等待函数
   */
  _wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * 格式化字节显示
   */
  _formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  /**
   * 清理临时文件
   */
  cleanup() {
    try {
      const files = fs.readdirSync(this.tempDir);
      const now = Date.now();
      const oneDay = 24 * 60 * 60 * 1000;

      files.forEach(file => {
        if (file.endsWith('.tmp')) {
          const filePath = path.join(this.tempDir, file);
          const stats = fs.statSync(filePath);
          
          // 删除超过1天的临时文件
          if (now - stats.mtime.getTime() > oneDay) {
            fs.unlinkSync(filePath);
            console.log(`清理临时文件: ${file}`);
          }
        }
      });
    } catch (error) {
      console.warn('清理临时文件失败:', error.message);
    }
  }
}

// 使用示例
async function example() {
  const downloader = new ResilientDownloader({
    tempDir: './temp_downloads',
    maxRetries: 5,
    retryDelay: 60000, // 1分钟
    // chunkSize: 10 * 1024 * 1024, // 10MB
    taskInfo: {}, // taskInfo用于中断下载任务
  });

  // 监听事件
  downloader.on('progress', (data) => {
    if (data.percentage) {
      console.log(`进度: ${data.percentage.toFixed(1)}%`);
    }
  });

  downloader.on('retry', (data) => {
    console.log(`第 ${data.attempt} 次重试...`);
  });

  downloader.on('complete', (data) => {
    console.log(`下载完成: ${data.outputPath}`);
  });

  downloader.on('error', (data) => {
    console.error(`下载错误: ${data.error.message}`);
  });

  try {
    await downloader.download(
      'https://example.com/large-file.zip',
      './downloads/large-file.zip'
    );
  } catch (error) {
    console.error('最终下载失败:', error.message);
  }

  // 清理临时文件
  downloader.cleanup();
}

// 导出类
export default ResilientDownloader;
export {};