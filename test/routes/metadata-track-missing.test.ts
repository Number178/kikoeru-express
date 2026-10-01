/** t_track 表缺失（例如迁移尚未执行）时，trackinfo 应降级返回而不是 500。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson } from '../helpers/http';
import { knex } from '../../src/database/db';
import { seedWorkWithTrack } from '../helpers/db';

describe('metadata trackinfo 降级', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('t_track 缺失时返回 trackTableReady:false 且 tracks 为空', async () => {
    const seeded = await seedWorkWithTrack({
      workDir: 'no-track-table-' + Date.now().toString(36),
      relPath: 'a.wav',
      ext: '.wav',
      duration: 1,
      title: 'NoTrackTable',
    });
    await knex.schema.dropTable('t_track');
    const res = await getJson(app.baseUrl + '/api/work/' + seeded.workId + '/trackinfo');
    assert.equal(res.status, 200);
    const body = res.body as { trackTableReady?: boolean; tracks?: unknown[] };
    assert.equal(body.trackTableReady, false);
    assert.deepEqual(body.tracks, []);
  });
});
