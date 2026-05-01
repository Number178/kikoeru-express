const watcher = require('@parcel/watcher');
const path = require('path');
const fs = require('fs');
const { config } = require('../config');
const db = require('../database/db');
const idConverter = require('./idConverter');
const { processFolder } = require('./scannerModules');
const { isWorkFolderName, matchWorkCode, tryMatchWorkCodeFromTopPath, getWorkActualPath } = require('./utils');

async function getDepth(rootPath, targetPath) {
  const relative = path.relative(rootPath, targetPath);
  if (relative === targetPath) return 0;
  return relative.split(path.sep).length;
}

function buildIgnorePatterns(maxDepth) {
  return [
    '**/node_modules/**',
    '**/.git/**',
    '**/System Volume Information/**',
    './' + '*/'.repeat(maxDepth) + '**'
  ];
}

function isDirectory(filePath) {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isWithinDepthLimit(rootPath, absolutePath, maxDepth) {
  const depth = getDepth(rootPath, absolutePath);
  return depth <= maxDepth;
}

function getRelativePath(rootPath, absolutePath) {
  return path.relative(rootPath, absolutePath);
}

async function handleFolderAdd(rootFolderName, relativePath, eventType) {
  const result = tryMatchWorkCodeFromTopPath(relativePath);
  
  if (!result) {
    console.log(`[FileWatcher] 忽略非作品文件夹: ${relativePath}`);
    return;
  }
  
  const { code, codeFolderPath } = result;
  
  console.log(`[FileWatcher][eventType:${eventType}] 发现新作品文件夹: ${codeFolderPath}, Code: ${code}`);
  
  const workId = idConverter.codeToIdNumber(code);
  
  const existingWork = await db.knex('t_work')
    .where('id', '=', workId)
    .first();
  
  if (existingWork) {
    handleExistingWork(rootFolderName, code, codeFolderPath, existingWork);
  } else {
    await handleNewWork(rootFolderName, code, codeFolderPath);
  }
}

async function handleExistingWork(rootFolderName, code, codeFolderPath, existingWork) {
  const existingWorkFolder = getWorkActualPath(existingWork.root_folder, existingWork.dir);
  const workFolderExists = fs.existsSync(existingWorkFolder);
  
  if (!workFolderExists) {
    console.log(`[FileWatcher] 数据库中作品 ${code} 的文件夹路径不存在${existingWorkFolder}，更新为新的路径: ${codeFolderPath}`);
    await db.knex('t_work')
      .where('id', '=', idConverter.codeToIdNumber(code))
      .update({
        root_folder: rootFolderName,
        dir: codeFolderPath
      });
  } else {
    console.error(`[FileWatcher][ERROR] 作品 ${code} 已存在且文件夹路径仍存在，检测到重复文件夹: ${codeFolderPath}，跳过`);
  }
}

async function handleNewWork(rootFolderName, code, codeFolderPath) {
  console.log(`[FileWatcher] 开始处理新作品: ${code}`);
  const folder = {
    absolutePath: getWorkActualPath(rootFolderName, codeFolderPath),
    relativePath: codeFolderPath,
    rootFolderName: rootFolderName,
    code
  };
  await processFolder(folder);
}

async function processWatcherEvents(rootFolder, events) {
  const maxDepth = config.scannerMaxRecursionDepth;
  
  for (const event of events) {
    if (!isValidFolderEvent(event)) continue;
    
    const absolutePath = event.path;
    if (!isDirectory(absolutePath)) continue;
    
    const relativePath = getRelativePath(rootFolder.path, absolutePath);
    if (!isWithinDepthLimit(rootFolder.path, absolutePath, maxDepth)) {
      console.log(`[FileWatcher] 超过递归深度限制 (${getDepth(rootFolder.path, absolutePath)} > ${maxDepth}), 忽略: ${relativePath}`);
      continue;
    }
    
    try {
      await handleFolderAdd(rootFolder.name, absolutePath, relativePath, event.type);
    } catch (err) {
      console.error(`[FileWatcher] 处理文件夹失败: ${err.message}`);
    }
  }
}

function isValidFolderEvent(event) {
  return event.type === 'create' || event.type === 'update';
}

// rootFolder: { path: string, name: string }
async function watchRootFolder(rootFolder) {
  const ignorePatterns = buildIgnorePatterns(config.scannerMaxRecursionDepth);
  console.log(`[FileWatcher] 监听文件夹: ${rootFolder.path} (${rootFolder.name})`);
  console.log(`[FileWatcher] depthIgnorePattern: ${ignorePatterns[ignorePatterns.length - 1]}`);
  
  try {
    await watcher.subscribe(rootFolder.path, (err, events) => {
      if (err) {
        console.error(`[FileWatcher] 监听错误: ${err.message}`);
        return;
      }
      processWatcherEvents(rootFolder, events);
    }, { ignore: ignorePatterns });
    
    console.log(`[FileWatcher] 已开始监听: ${rootFolder.name}`);
  } catch (err) {
    console.error(`[FileWatcher] 启动监听失败 (${rootFolder.name}): ${err.message}`);
  }
}

async function startWatcher() {
  console.log('[FileWatcher] 开始初始化文件监听器...');
  
  for (const rootFolder of config.rootFolders) {
    await watchRootFolder(rootFolder);
  }
}

async function stopWatcher() {
  console.log('[FileWatcher] 已停止文件监听');
}

module.exports = {
  startWatcher,
  stopWatcher
};
