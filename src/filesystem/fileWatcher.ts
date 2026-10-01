import { subscribe } from '@parcel/watcher';
import { relative as pathRelative, sep } from 'path';
import { statSync } from 'fs';
import { config, LocalRootFolder } from '../config';
import { knex } from '../database/db';
import { codeToIdNumber } from './idConverter';
import { processFolder } from './scannerModules';
import { scanTaskQueue } from '../utils/TaskQueue';
import { tryMatchWorkCodeFromTopPath, ScanFolder } from './utils';
import { getProvider, initProviders, tryGetProvider } from './backend/registry';

const DEFAULT_DEBOUNCE_DELAY_MS = 10 * 1000; // 默认 10 秒防抖
function debounceDelayMs(): number {
  const ms = config.fileWatcherDebounceMs;
  return typeof ms === 'number' && ms >= 0 ? ms : DEFAULT_DEBOUNCE_DELAY_MS;
}

const pendingFolderChanges = new Map();

function getDepth(rootPath: string, targetPath: string) {
  const relative = pathRelative(rootPath, targetPath);
  if (relative === targetPath) return 0;
  return relative.split(sep).length;
}

function buildIgnorePatterns(maxDepth: number) {
  return [
    '**/node_modules/**',
    '**/.git/**',
    '**/System Volume Information/**',
    './' + '*/'.repeat(maxDepth) + '**'
  ];
}

function isDirectory(filePath: string) {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isWithinDepthLimit(rootPath: string, absolutePath: string, maxDepth: number) {
  const depth = getDepth(rootPath, absolutePath);
  return depth <= maxDepth;
}

function isValidFolderEvent(event: { type: string; path: string }) {
  return event.type === 'create' || event.type === 'update';
}

async function handleFolderAdd(rootFolderName: string, code: string, codeFolderPath: string, eventType: string) {
  console.log(`[FileWatcher][eventType:${eventType}] 处理作品文件夹: ${codeFolderPath}, Code: ${code}`);

  const workId = codeToIdNumber(code);

  const existingWork = await knex('t_work')
    .where('id', '=', workId)
    .first();

  if (existingWork) {
    await handleExistingWork(rootFolderName, code, codeFolderPath, existingWork);
  } else {
    await handleNewWork(rootFolderName, code, codeFolderPath);
  }
}

async function handleExistingWork(rootFolderName: string, code: string, codeFolderPath: string, existingWork: { root_folder: string; dir: string }) {
  const existingProvider = tryGetProvider(existingWork.root_folder);
  let workFolderExists = false;
  if (existingProvider) {
    try {
      workFolderExists = await existingProvider.exists(existingWork.dir);
    } catch {
      // 查询失败时保守处理：视为仍然存在，避免误改数据库记录
      workFolderExists = true;
    }
  }

  if (!workFolderExists) {
    console.log(`[FileWatcher] 数据库中作品 ${code} 的原始文件夹已不存在（${existingWork.root_folder}/${existingWork.dir}），更新为新的路径: ${codeFolderPath}`);
    await knex('t_work')
      .where('id', '=', codeToIdNumber(code))
      .update({
        root_folder: rootFolderName,
        dir: codeFolderPath
      });
  } else {
    console.error(`[FileWatcher][ERROR] 作品 ${code} 已存在且文件夹路径仍存在，检测到重复文件夹: ${codeFolderPath}，跳过，原路径为: ${existingWork.root_folder}/${existingWork.dir}`);
  }
}

async function handleNewWork(rootFolderName: string, code: string, codeFolderPath: string) {
  console.log(`[FileWatcher] 开始处理新作品: ${code}`);
  const folder: ScanFolder = {
    provider: getProvider(rootFolderName),
    relativePath: codeFolderPath,
    rootFolderName: rootFolderName,
    code
  };
  await processFolder(folder);
}

function collectFolderChange(rootFolderName: string, relativePath: string, eventType: string) {
  const key = `${rootFolderName}:${relativePath}`;

  pendingFolderChanges.set(key, {
    rootFolderName,
    relativePath,
    eventType,
    timestamp: Date.now()
  });
}

function normalizeAndGetUniqueCodes() {
  const codeMap = new Map();

  for (const [, change] of pendingFolderChanges) {
    const result = tryMatchWorkCodeFromTopPath(change.relativePath);

    if (!result) {
      console.log(`[FileWatcher] 忽略非作品文件夹: ${change.relativePath}`);
      continue;
    }

    const { code, codeFolderPath } = result;

    if (!codeMap.has(code)) {
      codeMap.set(code, {
        rootFolderName: change.rootFolderName,
        code,
        codeFolderPath,
        eventType: change.eventType
      });
    }
  }

  pendingFolderChanges.clear();
  return Array.from(codeMap.values());
}

async function flushPendingChanges() {
  if (pendingFolderChanges.size === 0) {
    return;
  }

  const uniqueCodes = normalizeAndGetUniqueCodes();
  console.log(`[FileWatcher] 防抖到期，批量处理 ${uniqueCodes.length} 个作品文件夹变更`);

  for (const { rootFolderName, code, codeFolderPath, eventType } of uniqueCodes) {
    scanTaskQueue.add(() => handleFolderAdd(rootFolderName, code, codeFolderPath, eventType))
      .catch(err => console.error(`[FileWatcher] 处理文件夹失败: ${err.message}`));
  }
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDebounceFlush() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }

  debounceTimer = setTimeout(() => {
    flushPendingChanges().finally(() => {
      debounceTimer = null;
    });
  }, debounceDelayMs());
}

async function processWatcherEvents(rootFolder: { name: string; path: string }, events: { type: string; path: string }[]) {
  const maxDepth = config.scannerMaxRecursionDepth;

  for (const event of events) {
    if (!isValidFolderEvent(event)) continue;

    const absolutePath = event.path;
    if (!isDirectory(absolutePath)) continue;

    const relativePath = pathRelative(rootFolder.path, absolutePath).split(sep).join('/');
    if (!isWithinDepthLimit(rootFolder.path, absolutePath, maxDepth)) {
      console.log(`[FileWatcher] 超过递归深度限制 (${getDepth(rootFolder.path, absolutePath)} > ${maxDepth}), 忽略: ${relativePath}`);
      continue;
    }

    console.log(`[FileWatcher] 收到事件: ${event.type}, rootFolder[${rootFolder.name}].relativePath:  ${relativePath}`);
    collectFolderChange(rootFolder.name, relativePath, event.type);
  }

  scheduleDebounceFlush();
}

async function watchRootFolder(
  rootFolder: { name: string; path: string },
  subscribeFn: typeof subscribe = subscribe,
) {
  const ignorePatterns = buildIgnorePatterns(config.scannerMaxRecursionDepth);
  console.log(`[FileWatcher] 监听文件夹: ${rootFolder.path} (${rootFolder.name})`);
  console.log(`[FileWatcher] depthIgnorePattern: ${ignorePatterns[ignorePatterns.length - 1]}`);

  try {
    void subscribeFn(rootFolder.path, (err, events) => {
      if (err) {
        console.error(`[FileWatcher] 监听错误: ${err.message}`);
        return;
      }

      // 事件抛到timeout里处理，不然会有奇怪
      setTimeout(() => {
        processWatcherEvents(rootFolder, events);
      }, 100);
    }, { ignore: ignorePatterns });

    console.log(`[FileWatcher] 已开始监听: ${rootFolder.name}`);
  } catch (err) {
    console.error(`[FileWatcher] 启动监听失败 (${rootFolder.name}): ${err.message}`);
  }
}

async function startWatcher() {
  console.log('[FileWatcher] 开始初始化文件监听器...');
  console.log(`[FileWatcher] 防抖延迟: ${debounceDelayMs() / 1000} 秒`);

  // 文件监听只服务于本地文件系统；远程媒体库（openlist）必须手动扫描入库
  await initProviders();

  for (const rootFolder of config.rootFolders.filter((rf): rf is LocalRootFolder => rf.type !== 'openlist')) {
    await watchRootFolder(rootFolder);
  }
}

async function stopWatcher() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  console.log('[FileWatcher] 已停止文件监听');
}

export {
  startWatcher,
  stopWatcher,
  // 以下导出仅用于单元测试（行为不变）
  debounceDelayMs,
  pendingFolderChanges,
  getDepth,
  buildIgnorePatterns,
  isDirectory,
  isWithinDepthLimit,
  isValidFolderEvent,
  handleFolderAdd,
  handleExistingWork,
  handleNewWork,
  collectFolderChange,
  normalizeAndGetUniqueCodes,
  flushPendingChanges,
  scheduleDebounceFlush,
  processWatcherEvents,
  watchRootFolder,
};