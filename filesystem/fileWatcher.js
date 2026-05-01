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

// eventType: update | create
async function handleFolderAdd(rootFolderName, absolutePath, relativePath, eventType) {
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
    const existingWorkFolder = getWorkActualPath(existingWork.root_folder, existingWork.dir);
    const workFolderExists = fs.existsSync(existingWorkFolder);
    
    if (!workFolderExists) {
      console.log(`[FileWatcher] 数据库中作品 ${code} 的文件夹路径不存在${existingWorkFolder}，更新为新的路径: ${codeFolderPath}`);
      await db.knex('t_work')
        .where('id', '=', workId)
        .update({
          root_folder: rootFolderName,
          dir: codeFolderPath
        });
    } else {
      console.error(`[FileWatcher][ERROR] 作品 ${code} 已存在且文件夹路径仍存在，检测到重复文件夹: ${codeFolderPath}，跳过`);
    }
  } else {
    console.log(`[FileWatcher] 开始处理新作品: ${code}`);
    const folder = {
      absolutePath: getWorkActualPath(rootFolderName, codeFolderPath),
      relativePath: codeFolderPath,
      rootFolderName: rootFolderName,
      code
    };
    await processFolder(folder);
  }
}

async function startWatcher() {
  console.log('[FileWatcher] 开始初始化文件监听器...');
  
  for (const rootFolder of config.rootFolders) {
    console.log(`[FileWatcher] 监听文件夹: ${rootFolder.path} (${rootFolder.name})`);
    
    const maxDepth = config.scannerMaxRecursionDepth;
    const depthIgnorePattern = './' + '*/'.repeat(maxDepth) + '**';
    
    try {
      await watcher.subscribe(rootFolder.path, (err, events) => {
        if (err) {
          console.error(`[FileWatcher] 监听错误: ${err.message}`);
          return;
        }
        
        for (const event of events) {
          if (event.type === 'create' || event.type === 'update') {
            const absolutePath = event.path;
            
            let isDir = false;
            try {
              isDir = fs.statSync(absolutePath).isDirectory();
            } catch (err) {
              continue;
            }
            
            if (!isDir) {
              continue;
            }
            
            const relativePath = path.relative(rootFolder.path, absolutePath);
            const depth = getDepth(rootFolder.path, absolutePath);
            
            if (depth > maxDepth) {
              console.log(`[FileWatcher] 超过递归深度限制 (${depth} > ${maxDepth}), 忽略: ${relativePath}`);
              continue;
            }
            
            handleFolderAdd(rootFolder.name, absolutePath, relativePath, event.type)
              .catch(err => console.error(`[FileWatcher] 处理文件夹失败: ${err.message}`));
          }
        }
      }, {
        ignore: [
          '**/node_modules/**',
          '**/.git/**',
          '**/System Volume Information/**',
          depthIgnorePattern
        ]
      });
      
      console.log(`[FileWatcher] 已开始监听: ${rootFolder.name}, depthIgnorepattern: ${depthIgnorePattern}`);
    } catch (err) {
      console.error(`[FileWatcher] 启动监听失败 (${rootFolder.name}): ${err.message}`);
    }
  }
}

async function stopWatcher() {
  // watcher.subscribe 返回的 subscription 有 unsubscribe 方法
  // 但由于我们在循环中创建订阅，需要保存 subscription 引用
  console.log('[FileWatcher] 已停止文件监听');
}

module.exports = {
  startWatcher,
  stopWatcher
};
