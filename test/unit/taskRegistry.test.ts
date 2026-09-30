import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TaskRegistry } from '../../src/routes/media-process';

describe('TaskRegistry', () => {
  it('create -> queued，getActive 命中，update 广播', () => {
    const reg = new TaskRegistry();
    const h = reg.create('a');
    assert.equal(h.info.state, 'queued');
    assert.equal(reg.isActive('a'), true);
    const seen: string[] = [];
    h.emitter.on('progress', (info: { state: string }) => seen.push(info.state));
    reg.update(h, { state: 'running', percent: 50 });
    assert.equal(h.info.percent, 50);
    assert.deepEqual(seen, ['running']);
  });

  it('non-retained finish 立即移除', () => {
    const reg = new TaskRegistry();
    const h = reg.create('b', { retained: false });
    reg.finish(h, { state: 'done', percent: 100 });
    assert.equal(reg.get('b'), undefined);
    assert.equal(reg.isActive('b'), false);
  });

  it('retained finish 保留终态，keepMs 后移除', async () => {
    const reg = new TaskRegistry(20);
    const h = reg.create('c', { retained: true });
    reg.finish(h, { state: 'done', percent: 100 });
    assert.equal(reg.get('c')?.info.state, 'done');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(reg.get('c'), undefined);
  });

  it('getActive 对终态返回 undefined，但仍可 get 到错误', () => {
    const reg = new TaskRegistry();
    const h = reg.create('d', { retained: true });
    reg.finish(h, { state: 'failed', percent: 0, error: 'boom' });
    assert.equal(reg.getActive('d'), undefined);
    assert.equal(reg.get('d')?.info.error, 'boom');
  });
});
