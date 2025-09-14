const express = require('express');
const { query, body, param } = require('express-validator');
const router = express.Router();
const { isValidRequest } = require('./utils/validate');
const axios = require('../scraper/axios.js'); // 数据请求
const { CancelToken } = require('axios');
const { config: rootConfig } = require('../config');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { asleep, formatBytes } = require('../filesystem/utils');
const { codeToIdNumber } = require('../filesystem/idConverter.js');
const { config } = require('bluebird');

// map task 
const onGoingTask = new Map();
const mapCodeToTask = new Map();

// 异步处理树形结构
// operator也是一个async函数
// operator(node, path), path is the path of the node, starts with /, like "/somefolder", "/some/path/to/file.txt"
// root, path of the array, like traverseTree([n1, n2], "", ()=>{})
async function traverseTree(treeArr, root, operator) {
  for (const node of treeArr) {
    const pathToNode = path.join(root, node.title);
    await operator(node, pathToNode);

    if (node.type === "folder") {
      await traverseTree(node.children, pathToNode, operator);
    }
  }
}

// 搜索api，番号转换为正式id
// dlCode like RJ123456, VJ12345678
// 发送两次请求，兼容旧版本服务器使用纯id形式的api
async function getWorkMeta(config, dlCode) {
  try {
    const query = config.metaApi.replace("{code_for_the_work}", dlCode);
    const workMetaUrl = `${config.host}${query}`;
    console.log("meta url: ", workMetaUrl);
    const response = await axios.get(workMetaUrl, {
      responseType: "json",
    });
    return response.data;
  } catch (e) {
    console.error("first try get meta failed, try use id instead: ", e);
  }

  if (config.metaApi.includes("workInfo")) {
    const query = config.metaApi
      .replace("workInfo", "work")
      .replace("{code_for_the_work}", codeToIdNumber(dlCode));
    const workMetaUrl = `${config.host}${query}`;
    console.log("another meta url: ", workMetaUrl);
    const response = await axios.get(workMetaUrl, {
      responseType: "json",
    });
    return response.data;
  }
}

// id 必须是目标服务器可识别的id，不能是dl的番号
async function getWorkTracks(config, id) {
  const query = config.trackApi.replace("{code_for_the_work}", id);
  const workTracksUrl = `${config.host}${query}`;
  console.log("tracks url: ", workTracksUrl);

  const response = await axios.get(workTracksUrl, {
    responseType: "json",
  });
  return response.data;
}


/**
 * 限速下载文件
 * @param {string} url - 下载链接
 * @param {string} outputPath - 输出文件路径
 * @param {number} speedLimitKBs - 速度限制 (KB/s)
 * @param {function} onProgress - 进度回调 ({downloaded: bytes, total: bytes, percent: 98, speed: kbs}) => {}
 * @returns {Promise<Object>} 包含下载信息的Promise对象
 */
function downloadFileWithThrottle(url, outputPath, speedLimitKBs, taskInfo, onProgress) {
  return new Promise((resolve, reject) => {
    // 将速度限制转换为字节/毫秒，方便计算
    const speedLimitBytesPerMs = (speedLimitKBs * 1024) / 1000;
    let lastChunkTime = Date.now();
    let downloadedBytes = 0;
    let totalSize = null;

    // 创建一个 CancelToken source，用于中断axios流
    const cancelTokenSource = CancelToken.source();

    axios({
      method: 'get',
      url: url,
      responseType: 'stream',
      cancelToken: cancelTokenSource.token // 关联取消令牌
    })
      .then((response) => {
        totalSize = response.headers['content-length'] ? parseInt(response.headers['content-length']) : null;
        const writer = fs.createWriteStream(outputPath);

        // 监听数据流事件
        response.data.on('data', (chunk) => {
          const now = Date.now();
          const timeElapsed = now - lastChunkTime;
          const chunkSize = chunk.length;
          downloadedBytes += chunkSize;

          // 计算期望的下载时间与实际耗时
          const expectedTime = chunkSize / speedLimitBytesPerMs;
          const actualTime = timeElapsed;

          if (taskInfo.stop) {
            // 终止任务，并释放writer
            cancelTokenSource.cancel('canceled by task stop event');
            return;
          }

          // 如果实际下载比期望的快，则延迟
          if (actualTime < expectedTime) {
            response.data.pause();
            setTimeout(() => {
              response.data.resume();
            }, expectedTime - actualTime);
          }

          lastChunkTime = Date.now();
          writer.write(chunk);

          // 调用进度回调
          if (onProgress && typeof onProgress === 'function') {
            onProgress({
              downloaded: downloadedBytes,
              total: totalSize,
              percent: totalSize ? (downloadedBytes / totalSize * 100) : null,
              speed: speedLimitKBs
            });
          }
        });

        response.data.on('end', () => {
          writer.end(() => {
            // 确保文件完全写入后再resolve
            resolve({
              success: true,
              message: '下载完成',
              filePath: outputPath,
              totalSize: downloadedBytes,
              downloadedBytes: downloadedBytes
            });
          });
        });

        response.data.on('error', (err) => {
          writer.close();
          reject({
            success: false,
            message: '下载流错误',
            error: err,
            downloadedBytes: downloadedBytes
          });
        });

        writer.on('error', (err) => {
          reject({
            success: false,
            message: '文件写入错误',
            error: err,
            downloadedBytes: downloadedBytes
          });
        });

        writer.on('finish', () => {
          // 文件写入完成
          console.log('文件写入完成');
        });
      })
      .catch((error) => {
        reject({
          success: false,
          message: '请求失败',
          error: error
        });
      });
  });
}

// 异步处理树形结构
// operator也是一个async函数
// operator(node, path), path is the path of the node, starts with /, like "/somefolder", "/some/path/to/file.txt"
// root, path of the array, like traverseTree([n1, n2], "", ()=>{})
async function traverseTree(treeArr, root, operator) {
  for (const node of treeArr) {
    const pathToNode = path.join(root, node.title);
    await operator(node, pathToNode);

    if (node.type === "folder") {
      await traverseTree(node.children, pathToNode, operator);
    }
  }
}

async function simulateDownloadTask(taskInfo) {
  console.log("simulate file operations, start");
  const { writeFolderPath, treeTracks } = taskInfo;
  fs.mkdirSync(writeFolderPath, { recursive: true });
  const totalCount = 20;
  for (let i = 0; i < totalCount; ++i) {
    console.log("simulate file operations, count: ", i);
    taskInfo.status = `downloading progress ${i}/${totalCount}`
    await asleep(1000);
    if (taskInfo.stop) {
      const lastStatus = taskInfo.status;
      taskInfo.status = `task is forced stop, last status: ${lastStatus}`;
      taskInfo.finished = true;
      taskInfo.error = true;
      break;
    }
  }

  if (taskInfo.stop) {
    // 任务是在中途终止的，不要改变其他状态，直接退出返回
    return;
  }

  console.log("simulate file operations, end");

  const tempJsonPath = path.join(writeFolderPath, "tracks.json");
  fs.writeFileSync(tempJsonPath, JSON.stringify(treeTracks, null, 2));

  taskInfo.finished = true;
  taskInfo.error = false;
  taskInfo.status = "finished";
}

// 计算所有节点数量、包括叶子节点、树节点
function countAllNode(tracks) {
  let count = 0;
  for (let track of tracks) {
    if (track.type === "folder" && track.children) {
      count += countAllNode(track.children);
    }
    count ++;
  }
  return count;
}

async function realDownloadTask(taskInfo) {
  console.log("real file operations, start");
  const { writeFolderPath, treeTracks } = taskInfo;
  fs.mkdirSync(writeFolderPath, { recursive: true });

  const totalNodeCount = countAllNode(treeTracks);
  let processedNodeCount = 0;

  try {
    await traverseTree(treeTracks, "", async (node, relativePath) => {
      if (taskInfo.stop) {
        // 如果任务已经被stop，则跳过处理
        throw new Error("traverseTree quit by stop event");
        return;
      }

      console.log(`type[${node.type}]: ${relativePath}`);
      processedNodeCount++;
      const fileCountProgress = `${node.title} [${processedNodeCount}/${totalNodeCount}files]`;

      const writeToPath = path.join(writeFolderPath, relativePath);
      const writeToTempPath = path.join(writeFolderPath, "temp.bin");

      if (fs.existsSync(writeToPath)) {
        const msg = `already exists, skip file: ${writeToPath}`;
        taskInfo.status = msg;
        console.log(msg);
        return;
      }

      if (node.type === "folder") {
        fs.mkdirSync(writeToPath, { recursive: true });
      } else {
        let downloadUrl = node.mediaDownloadUrl;
        if (!downloadUrl.startsWith("http")) {
          // 拼接成http的完整url
          downloadUrl = `${taskInfo.host}${downloadUrl}`;
        }
        console.log("    downloadUrl: ", downloadUrl);
        const speedLimitKbPerSeconds = config.syncSpeedLimitKbPerSeconds || 200;
        if (fs.existsSync(writeToTempPath)) {
          fs.rmSync(writeToTempPath);
        }
        await downloadFileWithThrottle(downloadUrl, writeToTempPath, speedLimitKbPerSeconds, taskInfo, (progress) => {
          taskInfo.status = `${fileCountProgress} [${formatBytes(progress.downloaded,1)}/${formatBytes(progress.total,1)}]`;
          // console.log(`      progress: ${progress.percent.toFixed(1)}%, ${progress.downloaded}/${progress.total}bytes`);
        });

        fs.renameSync(writeToTempPath, writeToPath);
        taskInfo.status = `${fileCountProgress} finished one file`;
      }
    });
  } catch(e) {
    // 抛异常，有可能是被stop，然后流式下载过程中抛异常中断，
    // 也有可能是其他异常问题，这里统一记录下异常状态信息
    console.error("sync task throw: ", e);
    taskInfo.status = "sync task throw: " + e.message;
    taskInfo.error = true;
  }
  
  taskInfo.finished = true;
  if (taskInfo.stop || taskInfo.error) {
    return;
  }

  console.log("simulate file operations, end");
  // const tempJsonPath = path.join(writeFolderPath, "tracks.json");
  // fs.writeFileSync(tempJsonPath, JSON.stringify(treeTracks, null, 2));
  taskInfo.status = "finished";
}

router.get('/',
  query('host').isString(),
  query('metaApi').isString(),
  query('trackApi').isString(),
  query('filter').isString(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;

    const host = req.query.host;
    const metaApi = req.query.metaApi;
    const trackApi = req.query.trackApi;
    const filter = req.query.filter;

    if (!(host && metaApi && trackApi && filter)) {
      res.status(500).send({ success: false, error: "parameter should not be empty" });
      return;
    }

    const config = {
      host,
      metaApi,
      trackApi,
    };

    try {
      const meta = await getWorkMeta(config, filter);
      if (!meta.id) {
        console.error("cannot get work meta id, info is: ", JSON.stringify(meta));
        res.status(500).send({ success: false, error: "get work meta failed: ", meta });
        return;
      }

      const tracks = await getWorkTracks(config, meta.id);
      if (Array.isArray(tracks)) {
        // success
        res.send({
          success: true,
          tracks,
        });
      } else {
        res.status(500).send({ success: false, error: "get tracks failed, result is not array" });
      }

    } catch (e) {
      console.error(e);
      res.status(500).send({ success: false, error: "get sync info failed" });
    }
  }
)

router.post('/',
  body('host').isString(),
  body('code').isString(),
  body('rootFolderName').isString(),
  body('overwrite').isBoolean(),
  body('treeTracks').isArray(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;
    const host = req.body.host;
    const code = req.body.code;
    const rootFolderName = req.body.rootFolderName;
    const overwrite = req.body.overwrite;
    const treeTracks = req.body.treeTracks;

    const rootFolderPath = rootConfig.rootFolders.filter(x => x.name == rootFolderName)[0].path;
    if (!fs.existsSync(rootFolderPath) || !fs.statSync(rootFolderPath).isDirectory()) {
      res.status(500).send({ success: false, error: "root folder path not exists: " + rootFolderPath });
      return;
    }

    const writeFolderPath = path.join(rootFolderPath, code);
    // if (fs.existsSync(writeFolderPath)) {
    //   if (!overwrite) {
    //     res.status(500).send({ success: false, error: "dest path already exist and overwrite option is disabled: " + writeFolderPath });
    //     return;
    //   } else {
    //     fs.rmSync(writeFolderPath, {recursive: true, force: true});
    //   }
    // }

    if (!(host && treeTracks && code && treeTracks.length > 0)) {
      res.status(500).send({ success: false, error: "parameter should not be empty" });
      return;
    }

    if (mapCodeToTask.has(code) && !mapCodeToTask.get(code).finished) {
      if (!overwrite) {
        res.status(500).send({ success: false, error: `same code task is not finished yet: ${code}` });
        return;
      }
      mapCodeToTask.get(code).stop = true;
    }

    const taskId = randomUUID();
    const taskInfo = {
      id: taskId,
      code,
      host,
      overwrite,
      rootFolderName,
      writeFolderPath,
      treeTracks,

      finished: false, // 任务是否结束，包含成功结束、失败结束
      error: false, // 任务是否有异常
      stop: false, // 设置true可以中断任务

      status: "started",
    };
    onGoingTask.set(taskId, taskInfo);
    mapCodeToTask.set(code, taskInfo);
    res.send({
      success: true,
      taskId: randomUUID,
    });

    realDownloadTask(taskInfo);
  }
)

router.get("/task",
  query("id").optional({nullable: true}).isString(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;

    const id = req.query.id || null;

    if (id) {
      if (!onGoingTask.has(id)) {
        res.status(404).send({ success: false, error: "task not found" });
        return;
      } else {
        const taskInfo = onGoingTask.get(id);
        res.send({
          success: true,
          info: [taskInfo],
        });
        return;
      }
    } else {
      res.send({
        success: true,
        info: Array.from(onGoingTask.values()),
      });
      return;
    }
  }
)

// 任务必须先stop，然后才能被删除
router.delete("/task",
  query("id").isString(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;

    const id = req.query.id;
    if (!(id && onGoingTask.has(id))) {
      res.status(404).send({ success: false, error: `invalide task id: ${id}` });
      return;
    }

    const taskInfo = onGoingTask.get(id);

    if (!(taskInfo.stop || taskInfo.finished)) {
      res.status(500).send({ success: false, error: `task is not stopped or not finished yet, must stop first, then delete: ${id}` });
      return;
    }
    const code = taskInfo.code;
    mapCodeToTask.delete(code);
    onGoingTask.delete(id);
    taskInfo.stop = true;

    res.send({ success: true });
  }
)

router.post("/task/stop",
  query("id").isString(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;

    const id = req.query.id;
    if (!(id && onGoingTask.has(id))) {
      res.status(404).send({ success: false, error: `invalide task id: ${id}` });
      return;
    }

    const taskInfo = onGoingTask.get(id);
    taskInfo.stop = true;

    res.send({ success: true });
  }
)

router.post("/task/restart",
  query("id").isString(),
  async function (req, res) {
    if (!isValidRequest(req, res)) return;

    const id = req.query.id;
    if (!(id && onGoingTask.has(id))) {
      res.status(404).send({ success: false, error: `invalide task id: ${id}` });
      return;
    }

    const taskInfo = onGoingTask.get(id);
    res.send({ success: true });

    taskInfo.stop = false;
    taskInfo.finished = false;
    taskInfo.error = false;
    taskInfo.status = "waiting for restart";
    realDownloadTask(taskInfo);
  }
)

module.exports = router;
