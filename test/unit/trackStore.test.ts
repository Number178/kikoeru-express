import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { seedWorkWithTrack } from '../helpers/db';
import * as trackStore from '../../src/database/trackStore';

describe('trackStore', () => {
  let app: TestApp;
  let seq = 0;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  const seed = () => seedWorkWithTrack({ workDir: 'ts-' + (++seq), relPath: 'a.wav', ext: '.wav', duration: 2, title: 'TS' });

  it('makeTrackHash / parseTrackHash', () => {
    assert.equal(trackStore.makeTrackHash(12, 3), '12/3');
    assert.deepEqual(trackStore.parseTrackHash('12/3'), { workId: 12, seq: 3 });
    assert.deepEqual(trackStore.parseTrackHash(' 12/3 '), { workId: 12, seq: 3 });
    assert.equal(trackStore.parseTrackHash('bad'), null);
    assert.equal(trackStore.parseTrackHash('1/2/3'), null);
  });

  it('allocateAndInsert 从高水位递增分配 seq', async () => {
    const s = await seed();
    await trackStore.allocateAndInsert(s.workId, [
      { rel_path: 'b.wav', ext: '.wav', file_type: 'audio', size: 1, mtime: 1 },
      { rel_path: 'c.wav', ext: '.wav', file_type: 'audio', size: 1, mtime: 1 },
    ]);
    const rows = await trackStore.getTrackRows(s.workId);
    assert.deepEqual(rows.map((r) => r.seq), [0, 1, 2]);
    await trackStore.allocateAndInsert(s.workId, []);
    assert.equal((await trackStore.getTrackRows(s.workId)).length, 3);
  });

  it('getTrackRow / update* / deleteTrackRows', async () => {
    const s = await seed();
    const row = await trackStore.getTrackRow(s.workId, 0);
    assert.ok(row);

    await trackStore.updateTrackLufs(s.workId, 0, -20.5);
    await trackStore.updateTrackDuration(row.id, 3.5, 123);
    await trackStore.updateTrackWaveform(s.workId, 0, '1/waveform/0.kwav', 'KWAV/4', 0.05);

    const updated = await trackStore.getTrackRow(s.workId, 0);
    assert.equal(updated.lufs, -20.5);
    assert.equal(updated.duration, 3.5);
    assert.equal(updated.duration_probe_mtime, 123);
    assert.equal(updated.waveform_path, '1/waveform/0.kwav');
    assert.equal(updated.waveform_format, 'KWAV/4');

    await trackStore.deleteTrackRows([row.id]);
    assert.equal(await trackStore.getTrackRow(s.workId, 0), null);
  });

  it('updateTrackFileMeta contentChanged 时清空派生缓存', async () => {
    const s = await seed();
    await trackStore.updateTrackLufs(s.workId, 0, -10);
    const row = await trackStore.getTrackRow(s.workId, 0);
    await trackStore.updateTrackFileMeta(row.id, { ext: '.mp3', file_type: 'audio', size: 9, mtime: 9 }, true);
    const after = await trackStore.getTrackRow(s.workId, 0);
    assert.equal(after.lufs, null);
    assert.equal(after.ext, '.mp3');
    assert.equal(after.size, 9);
    assert.equal(after.mtime, 9);
  });
});
