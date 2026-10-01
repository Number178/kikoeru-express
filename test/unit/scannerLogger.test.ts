/** scannerLogger：LOG 各方法、状态累积与 IPC 消息。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createScannerLogger } from '../../src/filesystem/scannerLogger';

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

  it('main 各级别累积 mainLogs 并逐条发送', () => {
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
    assert.equal(sent.filter((m) => m.event === 'SCAN_MAIN_LOGS').length, 5);
  });

  it('main.__internal__ 可直接指定级别', () => {
    const { LOG, state } = logger();
    silenceConsole(() => LOG.main.__internal__('warn', 'x'));
    assert.deepEqual(state.mainLogs, [{ level: 'warn', message: 'x' }]);
  });
});

describe('scannerLogger result / task', () => {
  it('result.add 累积并发送 SCAN_RESULTS', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => LOG.result.add('RJ123456', 'added', 1));
    assert.deepEqual(state.results, [{ rjcode: 'RJ123456', result: 'added', count: 1 }]);
    assert.deepEqual(sent, [{ event: 'SCAN_RESULTS', payload: { results: state.results } }]);
  });

  it('task.info/warn/error/debug/log 累积日志', () => {
    const { LOG, state } = logger();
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
  });

  it('task.remove 移除任务并发送 SCAN_TASKS', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      LOG.task.add('RJ123456');
      LOG.task.remove('RJ123456', 'added');
    });
    assert.deepEqual(state.tasks, []);
    assert.ok(sent.some((m) => m.event === 'SCAN_TASKS'));
  });

  it('task.remove 未添加的任务直接返回', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => LOG.task.remove('RJ999999', 'added'));
    assert.deepEqual(state.tasks, []);
    assert.deepEqual(sent, []);
  });

  it('失败任务进入 failedTasks 并发送 SCAN_FAILED_TASKS', () => {
    const { LOG, state, sent } = logger();
    silenceConsole(() => {
      LOG.task.add('RJ123456');
      LOG.task.remove('RJ123456', 'failed');
    });
    assert.equal(state.failedTasks.length, 1);
    assert.ok(sent.some((m) => m.event === 'SCAN_FAILED_TASKS'));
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
