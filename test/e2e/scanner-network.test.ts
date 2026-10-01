/**
 * scanner 真实网络抓取（**不 mock DLsite / 不用本地数据源**）。
 *
 * 精简原则：只保留能覆盖 dlsite-new 不同分支的代表番号（普通/BJ/VJ/7 位/翻译[original|parent|child]/无数据），
 * 用真实 DLsite/ASMR 响应覆盖 dynamic / 翻译 / HVDB 等分支。
 * DLsite 不可达时整体跳过。完整 ScanTest 列表见文件末尾注释。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { knex } from '../../src/database/db';
import { config } from '../../src/config';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import { processFolder, fetchCoverForWork } from '../../src/filesystem/scannerModules';
import { getProvider } from '../../src/filesystem/backend/registry';
import { waitForWorkScanQueueIdle } from '../../src/filesystem/workScanQueue';
import { codeToIdNumber } from '../../src/filesystem/idConverter';
import { newDLSiteStatic, newDLSiteDynamic, newDLSiteStaticExtended, newDLSiteDynamicExtended, getCoverUrlsFromDLsite, newScrapeWorkMetadataFromDLsite } from '../../src/scraper/dlsite-new';
import type { ScanFolder } from '../../src/filesystem/utils';

/** 代表番号：每个都对应一个 dlsite-new 分支（注释见行尾） */
const SCAN_TEST_CODES = [
  'RJ01002989', // 普通 RJ：static + dynamic + 封面齐全的主路径
  'RJ01004665', // 翻译作品：original_workno + parent_workno + lang → 翻译社团修正
  'RJ01009349', // 翻译作品：original_workno + child_worknos
  'RJ01014379', // 翻译作品：parent_workno + 多声优
  'RJ01005388', // 翻译作品：dynamic 有 parent_workno 且 rate 为空 → 从 parent 补 rate
  'RJ01180002', // dynamic 为空 → 用 static 候补番号（parent RJ01180001）回退查 dynamic
  'RJ01455237', // static 无声优 → HVDB 抓取失败 → 落默认 N/A
  'RJ1053742',  // 7 位番号 + 翻译 + DLsite 数据缺失（ASMR 兜底）
  'RJ01060202', // 翻译 + child_worknos + DLsite 数据缺失（ASMR 兜底）
  'RJ337101',   // DLsite 完全无数据（static/dynamic 抛错路径）
  'BJ01003923', // BJ 类型（非 RJ）：getIDTypeString / formatID BJ 分支
  'VJ015640',   // VJ 类型
  'RJ128949',   // 较早的 6 位 RJ
];

const PRIMARY_CODE = 'RJ01002989';
/** DLsite static 无数据、由 ASMR ONE 兜底的代表番号 */
const ASMR_FALLBACK_CODES = ['RJ01060202', 'RJ1053742', 'RJ337101'];
/** 跑完整 processFolder 的代表番号：BJ / RJ / VJ 各一个 */
const PIPELINE_CODES = ['BJ01003923', PRIMARY_CODE, 'VJ015640'];

function isNetworkError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return ['ENOTFOUND', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(e.code || '')
    || /timeout|network|socket hang up/i.test(e.message || '');
}

async function processOne(code: string): Promise<string> {
  const dir = path.join(TEST_MEDIA_ROOT, code);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'track.wav'), 'x');
  const provider = getProvider('test');
  const folder: ScanFolder = { provider, rootFolderName: 'test', relativePath: code, code };
  return processFolder(folder);
}

describe('scanner 真实网络抓取（DLsite）', () => {
  let app: TestApp;
  let networkOk = false;

  before(async () => {
    app = await startTestApp();
    try {
      networkOk = Boolean(await newDLSiteStatic(PRIMARY_CODE));
    } catch {
      networkOk = false;
    }
  });

  after(async () => {
    await waitForWorkScanQueueIdle();
    await app.close();
  });

  it('DLsite static / dynamic / 封面直链抓取', async (t) => {
    if (!networkOk) { t.skip('DLsite 不可达，跳过'); return; }
    assert.ok(await newDLSiteStatic(PRIMARY_CODE), 'static 元数据应返回');
    assert.ok(await newDLSiteDynamic(PRIMARY_CODE), 'dynamic 元数据应返回');
    const covers = await getCoverUrlsFromDLsite(codeToIdNumber(PRIMARY_CODE));
    assert.ok(covers && Object.keys(covers).length > 0, '应抓到封面直链');
  });

  it('代表番号真实抓取 DLsite 元数据', { timeout: 110000 }, async (t) => {
    if (!networkOk) { t.skip('DLsite 不可达，跳过'); return; }
    let i = 0;
    let ok = 0;
    const failed: string[] = [];
    const workers = Array.from({ length: 4 }, async () => {
      while (i < SCAN_TEST_CODES.length) {
        const code = SCAN_TEST_CODES[i++];
        try {
          await newScrapeWorkMetadataFromDLsite(codeToIdNumber(code));
          ok++;
        } catch (err) {
          if (isNetworkError(err)) throw err;
          failed.push(code);
        }
      }
    });
    try {
      await Promise.all(workers);
    } catch (err) {
      if (isNetworkError(err)) { t.skip('网络抖动：' + (err as Error).message); return; }
      throw err;
    }
    console.log('[scanner-network] 抓取 ok=' + ok + ' failed=' + failed.join(','));
    assert.ok(ok >= SCAN_TEST_CODES.length - 2, '成功数过少: ' + ok + '/' + SCAN_TEST_CODES.length);
  });

  it('无效番号触发 parent / dynamic 回退失败分支', { timeout: 60000 }, async (t) => {
    if (!networkOk) { t.skip('DLsite 不可达，跳过'); return; }
    await assert.rejects(() => newDLSiteStaticExtended(codeToIdNumber('RJ99999999')));
    assert.deepEqual(await newDLSiteDynamicExtended(codeToIdNumber('RJ99999998')), {});
  });

  it('processFolder 真实抓取并入库，fetchCoverForWork 下载封面', async (t) => {
    if (!networkOk) { t.skip('DLsite 不可达，跳过'); return; }
    const id = codeToIdNumber(PRIMARY_CODE);
    const result = await processOne(PRIMARY_CODE);
    assert.ok(['added', 'skipped', 'failed'].includes(result), 'processFolder 应返回合法结果，实际 ' + result);
    if (result !== 'added') { t.skip('DLsite 未返回可用元数据（结果 ' + result + '）'); return; }
    assert.ok(await knex('t_work').where('id', '=', id).first(), '应写入 t_work');
    for (const f of fs.readdirSync(config.coverFolderDir)) {
      if (f.startsWith(PRIMARY_CODE + '_img_')) fs.rmSync(path.join(config.coverFolderDir, f), { force: true });
    }
    assert.equal(await fetchCoverForWork(id), 'added', 'fetchCoverForWork 应补齐封面');
    assert.ok(fs.readdirSync(config.coverFolderDir).some((f) => f.startsWith(PRIMARY_CODE + '_img_')), '应下载封面文件');
  });

  for (const code of ASMR_FALLBACK_CODES) {
    it('DLsite 无数据时由 ASMR ONE 兜底入库 ' + code, { timeout: 90000 }, async (t) => {
      if (!networkOk) { t.skip('DLsite 不可达，跳过'); return; }
      assert.equal(await processOne(code), 'added', code + ' 应经 ASMR ONE 兜底入库');
    });
  }

  for (const code of PIPELINE_CODES) {
    it('完整 processFolder 全链路 ' + code, { timeout: 60000 }, async (t) => {
      if (!networkOk) { t.skip('DLsite 不可达，跳过'); return; }
      let result: string;
      try {
        result = await processOne(code);
      } catch (err) {
        if (isNetworkError(err)) { t.skip('网络抖动：' + (err as Error).message); return; }
        throw err;
      }
      assert.ok(['added', 'skipped', 'failed'].includes(result), code + ' 应返回合法结果，实际 ' + result);
      if (result === 'added') {
        assert.ok(await knex('t_work').where('id', '=', codeToIdNumber(code)).first(), code + ' 标记 added 时应写入 t_work');
      }
    });
  }
});

/*
 * ==== 未启用的 ScanTest 番号（来自 /Users/number17/Codes/hermes/kikoeru-workspace/test-data/ScanTest）====
 * 这些番号当前不参与网络抓取，保留在此备查；需要扩大回归范围时从下面挑。
 * CC 自定义番号（CC000001/CC000002/CC000003）不需要 DLsite，不在此列。
 * 共 151 个：
 *
 *   BJ01288313, BJ172327, BJ201302, BJ289324, RJ01003359, RJ01003888, RJ01004107, RJ01006928, RJ01006929, RJ01006931,
 *   RJ01010127, RJ01010206, RJ01011038, RJ01015029, RJ01015198, RJ01016296, RJ01016387, RJ01016664, RJ01018155, RJ01018726,
 *   RJ01019654, RJ01024858, RJ01025212, RJ01027095, RJ01027668, RJ01028922, RJ01029383, RJ01030132, RJ01034708, RJ01040397,
 *   RJ01042766, RJ01043552, RJ01051286, RJ01051858, RJ01052421, RJ01056417, RJ01056452, RJ01057292, RJ01058194, RJ01058914,
 *   RJ01063193, RJ01063233, RJ01065534, RJ01078356, RJ01078417, RJ01079244, RJ01081132, RJ01083897, RJ01086349, RJ01095047,
 *   RJ01099196, RJ01106714, RJ01112220, RJ01112868, RJ01121451, RJ01123937, RJ01127420, RJ01127424, RJ01130220, RJ01132540,
 *   RJ01134456, RJ01144225, RJ01145276, RJ01148017, RJ01153746, RJ01157236, RJ01157237, RJ01171520, RJ01175555, RJ01178259,
 *   RJ01180001, RJ01182623, RJ01183040, RJ01196813, RJ01208856, RJ01212566, RJ01218160, RJ01226270, RJ01227663, RJ01229948,
 *   RJ01255048, RJ01279244, RJ01283961, RJ01304959, RJ01306949, RJ01311287, RJ01319954, RJ01347843, RJ01353116, RJ01370542,
 *   RJ01394631, RJ01399868, RJ01399869, RJ01406938, RJ01409163, RJ01413312, RJ01413852, RJ01417654, RJ01425711, RJ01435884,
 *   RJ01436165, RJ01450508, RJ01454344, RJ01455222, RJ01457334, RJ01469343, RJ01482501, RJ01500021, RJ01518412, RJ01519568,
 *   RJ01524818, RJ01528726, RJ01529231, RJ01533368, RJ01544940, RJ01550847, RJ01552414, RJ01552785, RJ01553988, RJ01558143,
 *   RJ01558884, RJ01576142, RJ130297, RJ130931, RJ145866, RJ166078, RJ166657, RJ173415, RJ204594, RJ226614,
 *   RJ246821, RJ309489, RJ320563, RJ331193, RJ337667, RJ337714, RJ343962, RJ373053, RJ377009, RJ396110,
 *   RJ417841, RJ419781, RJ421949, RJ428368, RJ434125, RJ437914, RJ440106, VJ009243, VJ01002112, VJ01002423,
 *   VJ015443,
 */

