const express = require('express');
const { query, body, param } = require('express-validator');
const router = express.Router();
const { isValidRequest } = require('./utils/validate');
const axios = require('../scraper/axios'); // 数据请求
const { CancelToken } = require('axios');
const { config: rootConfig } = require('../config');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { asleep, formatBytes } = require('../filesystem/utils');
const { codeToIdNumber } = require('../filesystem/idConverter.js');
const { config } = require('bluebird');
const ResilientDownloader = require('./utils/downloader.js');
const { sanitizeFileNameForWindows } = require('./utils/url.js');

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
 * @param {string} tempDir - 断点续传临时文件的存放目录
 * @param {function} onProgress - 进度回调 ({downloaded: bytes, total: bytes, percent: 98}) => {}
 * @returns {Promise<Object>} 包含下载信息的Promise对象
 */
async function downloadFileWithThrottle(url, outputPath, tempDir, taskInfo, onProgress) {
  const downloader = new ResilientDownloader({
    tempDir: tempDir,
    maxRetries: 6,
    retryDelay: 60000, // 1 miniute
    taskInfo,
  });

    // 监听事件
  downloader.on('progress', (data) => {
    onProgress(data);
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
      url,
      outputPath
    );
  } catch (error) {
    console.error('最终下载失败:', error.message);
  }

  // 清理临时文件
  downloader.cleanup();
}

// 异步处理树形结构
// operator也是一个async函数
// operator(node, path), path is the path of the node, starts with /, like "/somefolder", "/some/path/to/file.txt"
// root, path of the array, like traverseTree([n1, n2], "", ()=>{})
async function traverseFolderTree(treeArr, root, operator) {
  for (const node of treeArr) {
    const pathToNode = path.join(root, node.title);
    await operator(node, pathToNode);

    if (node.type === "folder") {
      await traverseFolderTree(node.children, pathToNode, operator);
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
  const tempWriteDir = path.join(writeFolderPath, "temp_downloading_kikoeru");

  try {
    fs.mkdirSync(writeFolderPath, { recursive: true });
    fs.mkdirSync(tempWriteDir, { recursive: true });

    const totalNodeCount = countAllNode(treeTracks);
    let processedNodeCount = 0;
    await traverseTree(treeTracks, "", async (node, relativePath) => {
      if (taskInfo.stop) {
        // 如果任务已经被stop，则跳过处理
        throw new Error("traverseTree quit by stop event");
        return;
      }

      console.log(`type[${node.type}]: ${relativePath}`);
      processedNodeCount++;
      const fileCountProgress = `${node.title} [${processedNodeCount}/${totalNodeCount}files]`;

      const writeToPath = sanitizeFileNameForWindows(path.join(writeFolderPath, relativePath));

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
        await downloadFileWithThrottle(downloadUrl, writeToPath, tempWriteDir, taskInfo, (progress) => {
          taskInfo.status = `${fileCountProgress} [${formatBytes(progress.downloaded,1)}/${formatBytes(progress.total,1)}]`;
          // console.log(`      progress: ${progress.percent.toFixed(1)}%, ${progress.downloaded}/${progress.total}bytes`);
        });

        taskInfo.status = `${fileCountProgress} finished one file`;
      }
    });
  } catch(e) {
    // 抛异常，有可能是被stop，然后流式下载过程中抛异常中断，
    // 也有可能是其他异常问题，这里统一记录下异常状态信息
    console.error("sync task throw: ", e);
    taskInfo.status = "sync task throw: " + e.message;
    taskInfo.error = true;
  } finally {
    try {
      // 完全下载成功后，就删除临时下载目录
      fs.rmSync(tempWriteDir, { recursive: true, force: true });
    } catch (e) {
      console.error("delete temp write dir failed: ", e);
    }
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

export default router;

export {};
