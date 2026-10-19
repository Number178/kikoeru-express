/**
 * scannerModules 的日志/IPC 状态容器。
 *
 * 原实现把 tasks/failedTasks/mainLogs/results 和 LOG 直接放在模块顶层、直接 process.send，
 * 主进程测试很难覆盖。这里抽成工厂：状态与发送通道由调用方注入，测试可用假的 send 断言。
 */
export type LogLevel = 'log' | 'info' | 'debug' | 'warn' | 'error';

export interface TaskLogEntry {
  level: LogLevel;
  message: string;
}

export interface ScanTaskState {
  rjcode: string;
  logs: TaskLogEntry[];
  result?: string | null;
}

export interface ScanLogState {
  tasks: ScanTaskState[];
  failedTasks: unknown[];
  mainLogs: unknown[];
  results: unknown[];
}

export type ScanSend = (message: unknown) => void;

/**
 * 增量日志协议。
 *
 * 子进程经 IPC 发给主进程、再经 Socket.IO 广播给前端的事件都是一个**增量**：
 *   - SCAN_MAIN_LOGS    { mainLogs: [entry], append: true }
 *   - SCAN_RESULTS      { results: [entry], append: true }
 *   - SCAN_FAILED_TASKS { failedTasks: [task], append: true }
 *   - SCAN_TASKS        { tasks: [task], append: true }           // 新增 / 更新某个任务
 *   - SCAN_TASKS        { tasks: [], removed: ['RJ123456'] }      // 删除某个任务
 *
 * 旧实现每次都把整个累积数组发一遍：1 万个作品时 SCAN_RESULTS 的累计 IPC/WebSocket
 * 流量约 2.5 GB，mainLogs/failedTasks 甚至到几十 GB，慢客户端会让 socket.io 的
 * writeBuffer 涨到 OOM。现在单条消息大小与已处理作品数无关。
 *
 * 前端（kikoeru-quasar Scanner.vue）按 append/removed 追加或删除；页面中途打开时
 * 仍由 SCAN_INIT_STATE 回放一份有上限的快照。
 */
/** 回放状态/单任务日志的保留上限（前端 Scanner.vue 使用同一组值做兜底） */
export const SCAN_LOG_LIMITS = {
  mainLogs: 1000,
  results: 1000,
  failedTasks: 200,
  taskLogs: 100,
} as const;

const MAX_STATE_MAIN_LOGS = SCAN_LOG_LIMITS.mainLogs;
const MAX_STATE_RESULTS = SCAN_LOG_LIMITS.results;
const MAX_STATE_FAILED_TASKS = SCAN_LOG_LIMITS.failedTasks;
const MAX_TASK_LOGS = SCAN_LOG_LIMITS.taskLogs;

/** 追加并丢弃最老的条目，保证子进程内保存的回放状态有上限 */
function pushCapped<T>(list: T[], item: T, max: number): void {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}

/** 发送给前端的任务快照：与内部状态解耦，避免测试/后续修改把已发送对象改掉 */
function snapshotTask(task: ScanTaskState): ScanTaskState {
  return {
    rjcode: task.rjcode,
    result: task.result,
    logs: task.logs.map((entry) => ({ level: entry.level, message: entry.message })),
  };
}

export interface ScannerLogger {
  LOG: {
    finish(message: string): void;
    main: {
      __internal__(level: LogLevel, message: string): void;
      log(msg: string): void;
      debug(msg: string): void;
      info(msg: string): void;
      error(msg: string): void;
      warn(msg: string): void;
    };
    result: {
      add(rjcode: string, result: string | null, count: number): void;
    };
    task: {
      add(taskId: string): void;
      remove(taskId: string, result: string): void;
      __internal_task__(taskId: string, level: LogLevel, msg: string): void;
      log(taskId: string, msg: string): void;
      debug(taskId: string, msg: string): void;
      info(taskId: string, msg: string): void;
      error(taskId: string, msg: string): void;
      warn(taskId: string, msg: string): void;
    };
  };
  state: ScanLogState;
}

export function createScannerLogger(send?: ScanSend): ScannerLogger {
  const tasks: ScanTaskState[] = [];
  const failedTasks: unknown[] = [];
  const mainLogs: unknown[] = [];
  const results: unknown[] = [];

  const LOG: ScannerLogger['LOG'] = {
    finish(message: string) {
      console.log(` * ${message}`);
      send?.({
        event: 'SCAN_FINISHED',
        payload: { message },
      });
    },
    main: {
      __internal__(level: LogLevel, message: string) {
        console[level]('main log', message);
        const entry = { level, message };
        pushCapped(mainLogs, entry, MAX_STATE_MAIN_LOGS);
        send?.({ event: 'SCAN_MAIN_LOGS', payload: { mainLogs: [entry], append: true } });
      },
      log(msg: string) { // default log at level info
        this.__internal__('info', msg);
      },
      debug(msg: string) {
        this.__internal__('debug', msg);
      },
      info(msg: string) {
        this.__internal__('info', msg);
      },
      error(msg: string) {
        this.__internal__('error', msg);
      },
      warn(msg: string) {
        this.__internal__('warn', msg);
      },
    },
    result: {
      add(rjcode: string, result: string | null, count: number) {
        const entry = { rjcode, result, count };
        pushCapped(results, entry, MAX_STATE_RESULTS);
        send?.({
          event: 'SCAN_RESULTS',
          payload: { results: [entry], append: true },
        });
      },
    },
    task: {
      // 添加作品专门的log记录
      add(taskId: string) { // taskId == rjcode, e.g. "443322" or "01134321"
        console.log(`LOG.task.add '${taskId}'`);
        console.assert(typeof (taskId) === 'string' && (taskId.length === 8 || taskId.length === 10));
        const task: ScanTaskState = { rjcode: taskId, result: null, logs: [] };
        tasks.push(task);
        send?.({ event: 'SCAN_TASKS', payload: { tasks: [snapshotTask(task)], append: true } });
      },

      // 移除作品的专属log，如果该作品的对应任务失败，则发送相应的失败消息
      remove(taskId: string, result: string) {
        console.log(`LOG.task.remove '${taskId}'`);
        const index = tasks.findIndex((task) => task.rjcode === taskId);
        if (index === -1) {
          // 当前任务并没有被添加，则跳过remove操作
          return;
        }

        const removedTask = tasks[index];
        removedTask.result = result;
        tasks.splice(index, 1);
        send?.({ event: 'SCAN_TASKS', payload: { tasks: [], removed: [taskId] } });

        if (removedTask.result === 'failed') {
          const snapshot = snapshotTask(removedTask);
          pushCapped(failedTasks, snapshot, MAX_STATE_FAILED_TASKS);
          send?.({ event: 'SCAN_FAILED_TASKS', payload: { failedTasks: [snapshot], append: true } });
        }
      },

      __internal_task__(taskId: string, level: LogLevel, msg: string) {
        console.assert(typeof (taskId) === 'string' && (taskId.length === 8 || taskId.length === 10));
        console[level](`task[${taskId}] log`, msg);

        const task = tasks.find((task) => task.rjcode === taskId);
        if (task) {
          pushCapped(task.logs, { level, message: msg }, MAX_TASK_LOGS);
          send?.({ event: 'SCAN_TASKS', payload: { tasks: [snapshotTask(task)], append: true } });
        }
      },
      log(taskId: string, msg: string) { // default log at level info
        this.__internal_task__(taskId, 'info', msg);
      },
      debug(taskId: string, msg: string) {
        this.__internal_task__(taskId, 'debug', msg);
      },
      info(taskId: string, msg: string) {
        this.__internal_task__(taskId, 'info', msg);
      },
      error(taskId: string, msg: string) {
        this.__internal_task__(taskId, 'error', msg);
      },
      warn(taskId: string, msg: string) {
        this.__internal_task__(taskId, 'warn', msg);
      },
    },
  };

  return { LOG, state: { tasks, failedTasks, mainLogs, results } };
}
