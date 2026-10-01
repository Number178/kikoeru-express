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
        mainLogs.push({ level, message });
        send?.({ event: 'SCAN_MAIN_LOGS', payload: { mainLogs } });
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
        results.push({ rjcode, result, count });
        send?.({
          event: 'SCAN_RESULTS',
          payload: { results },
        });
      },
    },
    task: {
      // 添加作品专门的log记录
      add(taskId: string) { // taskId == rjcode, e.g. "443322" or "01134321"
        console.log(`LOG.task.add '${taskId}'`);
        console.assert(typeof (taskId) === 'string' && (taskId.length === 8 || taskId.length === 10));
        tasks.push({ rjcode: taskId, result: null, logs: [] });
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
        send?.({ event: 'SCAN_TASKS', payload: { tasks } });

        if (removedTask.result === 'failed') {
          failedTasks.push(removedTask);
          send?.({ event: 'SCAN_FAILED_TASKS', payload: { failedTasks } });
        }
      },

      __internal_task__(taskId: string, level: LogLevel, msg: string) {
        console.assert(typeof (taskId) === 'string' && (taskId.length === 8 || taskId.length === 10));
        console[level](`task[${taskId}] log`, msg);

        const task = tasks.find((task) => task.rjcode === taskId);
        if (task) {
          task.logs.push({ level, message: msg });
          send?.({ event: 'SCAN_TASKS', payload: { tasks } });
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
