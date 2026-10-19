/** scannerLogger：LOG 各方法、状态累积与 IPC 消息。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createScannerLogger, SCAN_LOG_LIMITS } from '../../src/filesystem/scannerLogger';

type Sent = { event?: string; payload?: unknown };

/** 静默 console，避免测试输出噪音；finally 恢复。 */
function silenceConsole<T>(fn: () => T): T {
  const original = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
    error: console.error,
    assert: console.assert,
  };
  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
  console.error = noop;
  (console as unknown as { assert: () => void }).assert = noop;
  try {
    return fn();
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.debug = original.debug;
    console.warn = original.warn;
    console.error = original.error;
    console.assert = original.assert;
  }
}

function logger(sent?: Sent[]) {
  const target: Sent[] = sent ?? [];
  return { ...createScannerLogger((m) => target.push(m as Sent)), sent: target };
}

describe('scannerLogger finish / main', () => {
  it('finish 发送 SCAN_FINISHED', () => {
    const { LOG, sent } = logger();
    silenceConsole(() => LOG.finish('done'));
    assert.deepEqual(sent, [{ event: 'SCAN_FINISHED', payload: { message: 'done' } }]);
  });

  it('main 各级别累积 mainLogs 并逐条发送增量', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      LOG.main.log('l');
      LOG.main.debug('d');
      LOG.main.info('i');
      LOG.main.warn('w');
      LOG.main.error('e');
    });
    assert.deepEqual(state.mainLogs, [
      { level: 'info', message: 'l' },
      { level: 'debug', message: 'd' },
      { level: 'info', message: 'i' },
      { level: 'warn', message: 'w' },
      { level: 'error', message: 'e' },
    ]);
    const events = sent.filter((m) => m.event === 'SCAN_MAIN_LOGS');
    assert.equal(events.length, 5);
    assert.deepEqual((events[0].payload as { mainLogs: unknown[] }).mainLogs, [{ level: 'info', message: 'l' }]);
    assert.deepEqual(events.map((e) => (e.payload as { append?: boolean }).append), [true, true, true, true, true]);
  });

  it('main.__internal__ 可直接指定级别', () => {
    const { LOG, state } = logger();
    silenceConsole(() => LOG.main.__internal__('warn', 'x'));
    assert.deepEqual(state.mainLogs, [{ level: 'warn', message: 'x' }]);
  });
});

describe('scannerLogger result / task', () => {
  it('result.add 累积并发送 SCAN_RESULTS 增量', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => LOG.result.add('RJ123456', 'added', 1));
    assert.deepEqual(state.results, [{ rjcode: 'RJ123456', result: 'added', count: 1 }]);
    assert.deepEqual(sent, [{
      event: 'SCAN_RESULTS',
      payload: { results: [{ rjcode: 'RJ123456', result: 'added', count: 1 }], append: true },
    }]);
  });

  it('task.info/warn/error/debug/log 累积日志并增量更新任务', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      LOG.task.add('RJ123456');
      LOG.task.info('RJ123456', 'a');
      LOG.task.warn('RJ123456', 'b');
      LOG.task.error('RJ123456', 'c');
      LOG.task.debug('RJ123456', 'd');
      LOG.task.log('RJ123456', 'e');
      LOG.task.info('RJ999999', 'unknown'); // 未添加的任务：不累积
    });
    assert.equal(state.tasks.length, 1);
    assert.deepEqual(state.tasks[0].logs.map((l) => l.level), ['info', 'warn', 'error', 'debug', 'info']);
    assert.equal(state.tasks[0].logs[1].message, 'b');

    const taskEvents = sent.filter((m) => m.event === 'SCAN_TASKS');
    // add 1 条 + 5 条日志；unknown 任务不发送
    assert.equal(taskEvents.length, 6);
    taskEvents.forEach((event) => {
      const payload = event.payload as { tasks: unknown[]; append?: boolean };
      assert.equal(payload.append, true);
      assert.equal(payload.tasks.length, 1, '每次只发送变化的那一个任务');
    });
    const last = taskEvents[taskEvents.length - 1].payload as { tasks: Array<{ logs: unknown[] }> };
    assert.equal(last.tasks[0].logs.length, 5);
  });

  it('task.remove 只发送被删除的任务 id', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      LOG.task.add('RJ123456');
      LOG.task.remove('RJ123456', 'added');
    });
    assert.deepEqual(state.tasks, []);
    const removed = sent.filter((m) => m.event === 'SCAN_TASKS' && (m.payload as { removed?: string[] }).removed);
    assert.equal(removed.length, 1);
    assert.deepEqual(removed[0].payload, { tasks: [], removed: ['RJ123456'] });
  });

  it('task.remove 未添加的任务直接返回', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => LOG.task.remove('RJ999999', 'added'));
    assert.deepEqual(state.tasks, []);
    assert.deepEqual(sent, []);
  });

  it('失败任务进入 failedTasks 并发送单条 SCAN_FAILED_TASKS', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      LOG.task.add('RJ123456');
      LOG.task.error('RJ123456', 'boom');
      LOG.task.remove('RJ123456', 'failed');
    });
    assert.equal(state.failedTasks.length, 1);
    const failed = sent.filter((m) => m.event === 'SCAN_FAILED_TASKS');
    assert.equal(failed.length, 1);
    const payload = failed[0].payload as { failedTasks: Array<{ rjcode: string; logs: unknown[] }>; append?: boolean };
    assert.equal(payload.append, true);
    assert.equal(payload.failedTasks.length, 1);
    assert.equal(payload.failedTasks[0].rjcode, 'RJ123456');
    assert.equal(payload.failedTasks[0].logs.length, 1);
  });

  it('回放状态与任务日志有上限，且每条 IPC 消息仍是单条增量', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      for (let i = 0; i < SCAN_LOG_LIMITS.mainLogs + 5; i += 1) LOG.main.info(`m${i}`);
      for (let i = 0; i < SCAN_LOG_LIMITS.results + 5; i += 1) LOG.result.add('RJ123456', 'added', i);

      LOG.task.add('RJ123456');
      for (let i = 0; i < SCAN_LOG_LIMITS.taskLogs + 5; i += 1) LOG.task.info('RJ123456', `t${i}`);
    });

    assert.equal(state.mainLogs.length, SCAN_LOG_LIMITS.mainLogs);
    assert.equal((state.mainLogs[0] as { message: string }).message, 'm5');
    assert.equal(state.results.length, SCAN_LOG_LIMITS.results);
    assert.equal((state.results[0] as { count: number }).count, 5);
    assert.equal(state.tasks[0].logs.length, SCAN_LOG_LIMITS.taskLogs);
    assert.equal(state.tasks[0].logs[0].message, 't5');

    const mainEvents = sent.filter((m) => m.event === 'SCAN_MAIN_LOGS');
    assert.equal((mainEvents[mainEvents.length - 1].payload as { mainLogs: unknown[] }).mainLogs.length, 1);
    const resultEvents = sent.filter((m) => m.event === 'SCAN_RESULTS');
    assert.equal((resultEvents[resultEvents.length - 1].payload as { results: unknown[] }).results.length, 1);
  });

  it('failedTasks 回放状态有上限', () => {
    const { LOG, state } = logger();
    silenceConsole(() => {
      for (let i = 0; i < SCAN_LOG_LIMITS.failedTasks + 5; i += 1) {
        const id = `RJ${String(i).padStart(6, '0')}`;
        LOG.task.add(id);
        LOG.task.remove(id, 'failed');
      }
    });
    assert.equal(state.failedTasks.length, SCAN_LOG_LIMITS.failedTasks);
    assert.equal((state.failedTasks[0] as { rjcode: string }).rjcode, `RJ${String(5).padStart(6, '0')}`);
  });

  it('未提供 send 时所有方法不抛异常', () => {
    const { LOG } = createScannerLogger();
    silenceConsole(() => {
      LOG.finish('x');
      LOG.main.info('x');
      LOG.result.add('RJ123456', 'added', 1);
      LOG.task.add('RJ123456');
      LOG.task.info('RJ123456', 'x');
      LOG.task.remove('RJ123456', 'added');
    });
  });
});
