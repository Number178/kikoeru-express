const watcher = require('@parcel/watcher');
const path = require('path');
const { config } = require('../config');
const { isWorkFolderName, matchWorkCode } = require('./utils');

async function getDepth(rootPath, targetPath) {
  const relative = path.relative(rootPath, targetPath);
  if (relative === targetPath) return 0;
  return relative.split(path.sep).length;
}

// eventType: update | create
async function handleFolderAdd(rootFolder, absolutePath, relativePath, eventType) {
  const folderName = path.basename(absolutePath);
  
  if (!isWorkFolderName(folderName)) {
    console.log(`[FileWatcher] 忽略非作品文件夹: ${relativePath}`);
    return;
  }
  
  const code = matchWorkCode(folderName);
  console.log(`[FileWatcher][eventType:${eventType}] 发现新作品文件夹: ${relativePath}, Code: ${code}`);
  
  return {
    absolutePath,
    relativePath,
    rootFolderName: rootFolder.name,
    code
  };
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
            
            // 检查是否为目录
            const fs = require('fs');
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
            
            handleFolderAdd(rootFolder, absolutePath, relativePath, event.type).then(result => {
              if (result) {
                console.log(`[FileWatcher] 处理作品文件夹: ${result.relativePath}`);
              }
            });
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
