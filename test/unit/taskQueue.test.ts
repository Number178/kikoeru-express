import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanTaskQueue } from '../../src/utils/TaskQueue';

describe('TaskQueue', () => {
  it('串行执行，add 返回各自结果', async () => {
    const order: number[] = [];
    const p1 = scanTaskQueue.add(async () => {
      order.push(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(2);
      return 'a';
    });
    const p2 = scanTaskQueue.add(async () => {
      order.push(3);
      return 'b';
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, 'a');
    assert.equal(r2, 'b');
    assert.deepEqual(order, [1, 2, 3], '第二个任务必须等第一个结束后才开始');
  });

  it('任务失败会 reject，且不阻塞后续任务', async () => {
    await assert.rejects(scanTaskQueue.add(async () => { throw new Error('boom'); }));
    const ok = await scanTaskQueue.add(async () => 42);
    assert.equal(ok, 42);
  });

  it('getLength / isRunning / clear', () => {
    assert.equal(typeof scanTaskQueue.getLength(), 'number');
    assert.equal(typeof scanTaskQueue.isRunning(), 'boolean');
    scanTaskQueue.clear();
    assert.equal(scanTaskQueue.getLength(), 0);
  });
});
