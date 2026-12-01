import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, request } from '../helpers/http';
import { seedWorkWithTrack, seedTrackRow } from '../helpers/db';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import { hashWritebackKey } from '../../src/auth/kikoetaWriteback';
import { TEST_MEDIA_ROOT } from '../setup/isolate';

const WRITEBACK_KEY = 'Abcdef0123456789';
const WRITEBACK_KEY_HASH = hashWritebackKey(WRITEBACK_KEY);

let seq = 0;

interface SeededWork {
  workId: number;
  workDir: string;
  absDir: string;
  absAudio: string;
}

/** 建作品目录 + 假音轨（回写只 lstat 音轨，不需要真实音频），并写入 t_work / t_track */
async function seedWork(audioRelPath = 'track.mp3'): Promise<SeededWork> {
  seq += 1;
  const workDir = 'wb-route-' + seq + '-' + Date.now().toString(36);
  const absDir = path.join(TEST_MEDIA_ROOT, workDir);
  const absAudio = path.join(absDir, audioRelPath);
  fs.mkdirSync(path.dirname(absAudio), { recursive: true });
  fs.writeFileSync(absAudio, 'fake audio');

  const seeded = await seedWorkWithTrack({
    workDir,
    relPath: audioRelPath,
    ext: path.extname(audioRelPath),
    duration: 0,
    title: 'writeback work',
  });
  return { workId: seeded.workId, workDir, absDir, absAudio };
}

function saveLrc(app: TestApp, workId: number, body: unknown, headers: Record<string, string> = {}) {
  return request(app.baseUrl + '/api/media/save-lrc/' + workId, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-kikoeru-writeback-key': WRITEBACK_KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function lyricFile(work: SeededWork, name = 'track'): string {
  return path.join(work.absDir, 'kikoeta.lrc', name + '.kikoeta.lrc');
}

describe('media save-lrc 歌词回写（站点未开启鉴权）', () => {
  let app: TestApp;

  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  const withWriteback = async <T>(enabled: boolean, fn: () => Promise<T>): Promise<T> => {
    const saved = {
      enabled: config.kikoetaWritebackEnabled,
      auth: config.kikoetaWritebackAuth,
      keyHash: config.kikoetaWritebackKeyHash,
    };
    config.kikoetaWritebackEnabled = enabled;
    config.kikoetaWritebackAuth = 'account_and_key';
    config.kikoetaWritebackKeyHash = enabled ? WRITEBACK_KEY_HASH : saved.keyHash;
    try {
      return await fn();
    } finally {
      config.kikoetaWritebackEnabled = saved.enabled;
      config.kikoetaWritebackAuth = saved.auth;
      config.kikoetaWritebackKeyHash = saved.keyHash;
    }
  };

  it('回写默认关闭时返回 404 且不落盘', async () => {
    const work = await seedWork();
    const res = await saveLrc(app, work.workId, {
      writePath: 'kikoeta.lrc/track.kikoeta.lrc',
      content: '[00:01.00]hi\n',
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { code: 'writeback_disabled' });
    assert.equal(fs.existsSync(lyricFile(work)), false);
  });

  it('未配置密钥时即使开启回写也拒绝（503），不会放行任意客户端', async () => {
    const work = await seedWork();
    const saved = {
      enabled: config.kikoetaWritebackEnabled,
      auth: config.kikoetaWritebackAuth,
      keyHash: config.kikoetaWritebackKeyHash,
    };
    config.kikoetaWritebackEnabled = true;
    config.kikoetaWritebackAuth = 'account_and_key';
    config.kikoetaWritebackKeyHash = '';
    try {
      const res = await saveLrc(app, work.workId, {
        writePath: 'kikoeta.lrc/track.kikoeta.lrc',
        content: 'x',
      });
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { code: 'writeback_unconfigured' });
    } finally {
      config.kikoetaWritebackEnabled = saved.enabled;
      config.kikoetaWritebackAuth = saved.auth;
      config.kikoetaWritebackKeyHash = saved.keyHash;
    }
    assert.equal(fs.existsSync(lyricFile(work)), false);
  });

  it('密钥缺失或错误返回 403，正确密钥放行', async () => {
    const work = await seedWork();
    const body = { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'key lyric' };
    await withWriteback(true, async () => {
      const missing = await saveLrc(app, work.workId, body, { 'x-kikoeru-writeback-key': '' });
      assert.equal(missing.status, 403);
      assert.deepEqual(missing.body, { code: 'key_invalid' });

      const wrong = await saveLrc(app, work.workId, body, { 'x-kikoeru-writeback-key': 'Abcdef0123456780' });
      assert.equal(wrong.status, 403);
      assert.deepEqual(wrong.body, { code: 'key_invalid' });

      const ok = await saveLrc(app, work.workId, body);
      assert.equal(ok.status, 200);
    });
    assert.equal(fs.readFileSync(lyricFile(work), 'utf8'), 'key lyric');
  });

  it('开启后写入 kikoeta.lrc/<源文件名>.kikoeta.lrc，并只标记回传歌词', async () => {
    const work = await seedWork();
    await withWriteback(true, async () => {
      const res = await saveLrc(app, work.workId, {
        writePath: 'kikoeta.lrc/track.kikoeta.lrc',
        content: '[00:01.00]hello\n[00:02.00]world\n',
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { result: true, unchanged: false });
    });

    const written = lyricFile(work);
    assert.equal(fs.readFileSync(written, 'utf8'), '[00:01.00]hello\n[00:02.00]world\n');
    const row = await knex('t_work').select('lyric_status').where('id', '=', work.workId).first();
    assert.equal(row.lyric_status, 'writeback');
  });

  it('重复提交相同内容幂等，不同内容返回 409 且不覆盖', async () => {
    const work = await seedWork();
    const body = { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'same lyric' };
    await withWriteback(true, async () => {
      assert.equal((await saveLrc(app, work.workId, body)).status, 200);

      const again = await saveLrc(app, work.workId, body);
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, { result: true, unchanged: true });

      const conflict = await saveLrc(app, work.workId, { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'other lyric' });
      assert.equal(conflict.status, 409);
      assert.deepEqual(conflict.body, { code: 'lyrics_conflict' });
    });
    assert.equal(fs.readFileSync(lyricFile(work), 'utf8'), 'same lyric');
  });

  it('缺少 content、路径穿越或非歌词扩展名返回 400', async () => {
    const work = await seedWork();
    await withWriteback(true, async () => {
      assert.equal((await saveLrc(app, work.workId, { writePath: 'kikoeta.lrc/track.kikoeta.lrc' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: '   ' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: '../escape.kikoeta.lrc', content: 'x' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: 'track.mp3', content: 'x' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: 'lyric.lrc' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: 'lyric.vtt' })).status, 400);
      // 旧路径 / 保留目录里的普通 .lrc 不能绕过回写校验
      assert.equal((await saveLrc(app, work.workId, { writePath: 'track.mp3.kikoeta.lrc', content: 'x' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: 'kikoeta.lrc/evil.lrc', content: 'x' })).status, 400);
      assert.equal((await saveLrc(app, work.workId, { writePath: 'kikoeta.lrc', content: 'x' })).status, 400);
    });
  });

  it('kikoeta.lrc 被文件占用时返回 404；子目录音轨扁平写入同一文件夹', async () => {
    const work = await seedWork('sub/track.mp3');
    await withWriteback(true, async () => {
      const ok = await saveLrc(app, work.workId, { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'sub lyric' });
      assert.equal(ok.status, 200);
    });
    assert.equal(fs.readFileSync(lyricFile(work), 'utf8'), 'sub lyric');

    const blocked = await seedWork();
    fs.writeFileSync(path.join(blocked.absDir, 'kikoeta.lrc'), 'occupied');
    await withWriteback(true, async () => {
      const res = await saveLrc(app, blocked.workId, { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'x' });
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { code: 'source_unavailable' });
    });
  });

  it('普通 .vtt / .lrc 保存行为不受回写开关影响', async () => {
    const work = await seedWork();
    const vtt = await saveLrc(app, work.workId, {
      writePath: 'lyric.vtt',
      lrc: [{ time: 0, timeEnd: 1000, text: 'hello' }],
    });
    assert.equal(vtt.status, 200);
    assert.equal(fs.existsSync(path.join(work.absDir, 'lyric.vtt')), true);

    const lrc = await saveLrc(app, work.workId, { writePath: 'lyric.lrc', content: '[00:00.00]hi\n' });
    assert.equal(lrc.status, 200);
    assert.equal(fs.readFileSync(path.join(work.absDir, 'lyric.lrc'), 'utf8'), '[00:00.00]hi\n');
  });

  it('回写歌词能被 query-lrc / check-lrc 自动识别', async () => {
    const work = await seedWork();
    await withWriteback(true, async () => {
      const res = await saveLrc(app, work.workId, {
        writePath: 'kikoeta.lrc/track.kikoeta.lrc',
        content: '[00:00.00]hello\n[00:01.00]world\n',
      });
      assert.equal(res.status, 200);
    });

    // 回写文件由作品扫描写入 t_track，这里直接补一行模拟扫描结果
    await seedTrackRow({ workId: work.workId, seq: 1, relPath: 'kikoeta.lrc/track.kikoeta.lrc', ext: '.lrc', fileType: 'text' });

    const query = await getJson(app.baseUrl + '/api/media/query-lrc/' + work.workId + '/0');
    assert.equal(query.status, 200);
    const lyricList = (query.body as { lyricList: Array<{ title: string; matchLevel: number }> }).lyricList;
    const matched = lyricList.find((item) => item.title === 'track.kikoeta.lrc');
    assert.ok(matched, 'query-lrc 应列出回写歌词');
    assert.ok(matched.matchLevel <= 0.5, '回写歌词应与音轨同名匹配（kikoeta.lrc 目录有 0.5 的目录差异加成）');

    const check = await getJson(app.baseUrl + '/api/media/check-lrc/' + work.workId + '/0');
    assert.equal(check.status, 200);
    const body = check.body as { result?: boolean; lrc?: Array<{ text: string }> };
    assert.equal(body.result, true);
    assert.deepEqual(body.lrc?.map((line) => line.text), ['hello', 'world']);
  });

  it('并发提交：相同内容只创建一次，不同内容只成功一个', async () => {
    const same = await seedWork();
    const sameBody = { writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'concurrent same\n' };
    const sameResults = await withWriteback(true, () => Promise.all(
      Array.from({ length: 20 }, () => saveLrc(app, same.workId, sameBody)),
    ));
    assert.deepEqual([...new Set(sameResults.map((r) => r.status))], [200], '相同内容的并发请求都应成功');
    assert.equal(sameResults.filter((r) => (r.body as { unchanged?: boolean }).unchanged === false).length, 1);
    assert.equal(sameResults.filter((r) => (r.body as { unchanged?: boolean }).unchanged === true).length, 19);
    assert.deepEqual(
      fs.readdirSync(path.join(same.absDir, 'kikoeta.lrc')).filter((n) => n.endsWith('.tmp')),
      [],
      '不应残留临时文件',
    );

    const diff = await seedWork();
    const diffResults = await withWriteback(true, () => Promise.all(
      Array.from({ length: 6 }, (_, i) => saveLrc(app, diff.workId, {
        writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'content-' + i,
      })),
    ));
    assert.equal(diffResults.filter((r) => r.status === 200).length, 1);
    assert.equal(diffResults.filter((r) => r.status === 409).length, 5);
  });

  it('超大正文返回 413，畸形 JSON 返回 400', async () => {
    const work = await seedWork();
    await withWriteback(true, async () => {
      const tooLarge = await saveLrc(app, work.workId, {
        writePath: 'kikoeta.lrc/track.kikoeta.lrc', content: 'y'.repeat(5.2 * 1024 * 1024),
      });
      assert.equal(tooLarge.status, 413, '超过 body 限制应返回 413');
    });

    const malformed = await fetch(app.baseUrl + '/api/media/save-lrc/' + work.workId, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"writePath": ',
    });
    assert.equal(malformed.status, 400, '畸形 JSON 应返回 400');
  });

  it('config/shared 暴露回写能力，未开启用户验证时固定为 key', async () => {
    const disabled = await getJson(app.baseUrl + '/api/config/shared');
    assert.deepEqual(
      (disabled.body as { sharedConfig: { kikoetaWriteback: unknown } }).sharedConfig.kikoetaWriteback,
      { enabled: false, authentication: 'key' },
    );

    await withWriteback(true, async () => {
      const enabled = await getJson(app.baseUrl + '/api/config/shared');
      assert.deepEqual(
        (enabled.body as { sharedConfig: { kikoetaWriteback: unknown } }).sharedConfig.kikoetaWriteback,
        { enabled: true, authentication: 'key' },
      );
    });
  });
});
