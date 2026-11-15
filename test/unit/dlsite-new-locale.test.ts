/**
 * dlsite-new 标题语言选择（translationLangToLocaleLang）。
 *
 * DLsite 的翻译作品只有在 locale 与 translation_info.lang 一致时才返回译文标题，
 * 否则返回日文原名（如 RJ01513234 在 ja-jp/zh-cn 下仍是日文标题）。
 *
 * 这里把 DLsite 请求改为抛错，让 static/dynamic 全部回退到本地 KikoeruMeta mock：
 *   - CHI_HANT → zh-tw、CHI_HANS → zh-cn，与 config.tagLanguage 无关；
 *   - 原创作品（lang=null）仍用 config.tagLanguage；
 *   - static 请求同时带 ?locale= 和 Cookie: locale=（KikoeruMeta 只认 Cookie）；
 *   - parent static 回退也沿用译文 locale。
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startMockServer } from '../helpers/mockServer';
import type { MockServer } from '../helpers/mockServer';
import { config } from '../../src/config';
import { codeToIdNumber } from '../../src/filesystem/idConverter';
import {
  newScrapeWorkMetadataFromDLsite,
  translationLangToLocaleLang,
} from '../../src/scraper/dlsite-new';

const requireHere = createRequire(__filename);
const axiosModule = requireHere('../../src/scraper/axios') as { retryGet: (url: string, cfg: unknown) => Promise<unknown> };
const realRetryGet = axiosModule.retryGet;

/** CHI_HANT 翻译作品（繁体中文）与其原始作品 */
const HANT = 'RJ997001';
const HANT_ORIGINAL = 'RJ997000';
/** CHI_HANS 翻译作品（简体中文）与其原始作品 */
const HANS = 'RJ997101';
const HANS_ORIGINAL = 'RJ997100';
/** 原创作品 */
const ORIGINAL = 'RJ997200';
/** static 在译文 locale 下失败、需要 parent 回退的翻译作品（parent = id-1） */
const FALLBACK = 'RJ997301';
const FALLBACK_PARENT = 'RJ997300';

interface RecordedRequest {
  path: string;
  cookie?: string;
}

let requests: RecordedRequest[] = [];
/** key = `${code}@${locale}` */
let staticByKey: Record<string, unknown> = {};
let dynamicByCode: Record<string, unknown> = {};
const staticFailKeys = new Set<string>();

function staticItem(title: string, extra: Record<string, unknown> = {}): unknown {
  return {
    workno: 'X',
    product_name: `${title} [Maker] | DLsite`,
    maker_id: 'RG01060017',
    maker_name: 'Maker',
    age_category: 1,
    regist_date: '2020-01-01',
    genres: [{ id: 1, name: 'ASMR' }],
    // 有声优 → 不触发 HVDB 网络请求
    creaters: { voice_by: [{ name: 'VA One' }] },
    ...extra,
  };
}

function staticResponse(title: string, extra: Record<string, unknown> = {}): unknown {
  return { data: [staticItem(title, extra)] };
}

function translationInfo(originalWorkno: string, lang: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    is_translation_agree: false,
    is_volunteer: false,
    is_original: false,
    is_parent: false,
    is_child: true,
    original_workno: originalWorkno,
    parent_workno: null,
    child_worknos: [],
    lang,
    translation_bonus_langs: [],
    ...extra,
  };
}

function dynamicResponse(code: string): unknown {
  return {
    data: {
      [code]: {
        dl_count: '10',
        rate_average_2dp: 4.2,
        rate_count: 2,
        rate_count_detail: [],
        review_count: 0,
        price: 1000,
      },
    },
  };
}

function staticRequests(code: string): RecordedRequest[] {
  return requests.filter((r) => r.path.startsWith(`/api/static/${code}?`));
}

describe('dlsite-new 标题 locale 选择', () => {
  let mock: MockServer;
  let prevMetaUrl: string;

  before(async () => {
    mock = await startMockServer((req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      requests.push({ path: url.pathname + url.search, cookie: req.headers.cookie });

      if (url.pathname.startsWith('/api/static/')) {
        const code = decodeURIComponent(url.pathname.slice('/api/static/'.length));
        const key = `${code}@${url.searchParams.get('locale') || ''}`;
        if (staticFailKeys.has(key)) {
          res.writeHead(500);
          res.end('err');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(key in staticByKey ? staticByKey[key] : { data: [] }));
        return;
      }

      if (url.pathname.startsWith('/api/dynamic/')) {
        const code = decodeURIComponent(url.pathname.slice('/api/dynamic/'.length));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(code in dynamicByCode ? dynamicByCode[code] : { data: {} }));
        return;
      }

      res.writeHead(404);
      res.end('nope');
    });

    prevMetaUrl = config.kikoeruMetaServerUrl;
    config.kikoeruMetaServerUrl = mock.url;
    axiosModule.retryGet = async (url: string, cfg: unknown) => {
      if (url.includes('dlsite.com')) throw new Error('simulated DLsite block');
      return realRetryGet(url, cfg);
    };
  });

  after(async () => {
    axiosModule.retryGet = realRetryGet;
    config.kikoeruMetaServerUrl = prevMetaUrl;
    await mock.close();
  });

  beforeEach(() => {
    requests = [];
    staticByKey = {};
    dynamicByCode = {};
    staticFailKeys.clear();
  });

  it('translationLangToLocaleLang：映射译文语言，未知语言/空值回退默认 locale', () => {
    assert.equal(translationLangToLocaleLang('CHI_HANS', 'ja-jp'), 'zh-cn');
    assert.equal(translationLangToLocaleLang('CHI_HANT', 'ja-jp'), 'zh-tw');
    assert.equal(translationLangToLocaleLang('ENG', 'zh-cn'), 'zh-cn');
    assert.equal(translationLangToLocaleLang(null, 'ja-jp'), 'ja-jp');
    assert.equal(translationLangToLocaleLang(undefined, 'zh-tw'), 'zh-tw');
  });

  it('CHI_HANT 作品在 ja-jp 配置下用 zh-tw 抓译文标题，并带 locale cookie', async () => {
    const prev = config.tagLanguage;
    config.tagLanguage = 'ja-jp';
    try {
      staticByKey = {
        [`${HANT}@ja-jp`]: staticResponse('日本語タイトル', { translation_info: translationInfo(HANT_ORIGINAL, 'CHI_HANT') }),
        [`${HANT}@zh-tw`]: staticResponse('繁體中文標題', { translation_info: translationInfo(HANT_ORIGINAL, 'CHI_HANT') }),
        [`${HANT_ORIGINAL}@zh-tw`]: staticResponse('原作タイトル', {
          maker_name: 'Original Maker',
          translation_info: { is_original: true, lang: null, original_workno: null },
        }),
      };
      dynamicByCode = { [HANT]: dynamicResponse(HANT) };

      const meta = await newScrapeWorkMetadataFromDLsite(codeToIdNumber(HANT));

      assert.equal(meta.title, '繁體中文標題');
      assert.equal(meta.translation_lang, 'CHI_HANT');
      assert.equal(meta.circle.name, 'Original Maker', '仍应从原始作品取社团');

      const workRequests = staticRequests(HANT);
      assert.ok(workRequests.some((r) => r.path.endsWith('locale=zh-tw')), '应使用 zh-tw 抓 static');
      assert.ok(
        workRequests.filter((r) => r.path.endsWith('locale=ja-jp')).length === 1,
        '首次探测翻译信息只用配置 locale 一次',
      );
      assert.equal(
        workRequests.find((r) => r.path.endsWith('locale=zh-tw'))?.cookie,
        'locale=zh-tw',
        'KikoeruMeta 只认 Cookie，static 请求应带 locale cookie',
      );
      assert.ok(
        staticRequests(HANT_ORIGINAL).some((r) => r.path.endsWith('locale=zh-tw')),
        '原始作品的 static 也应沿用译文 locale',
      );
    } finally {
      config.tagLanguage = prev;
    }
  });

  it('CHI_HANS 作品在 zh-tw 配置下用 zh-cn 抓译文标题', async () => {
    const prev = config.tagLanguage;
    config.tagLanguage = 'zh-tw';
    try {
      staticByKey = {
        [`${HANS}@zh-tw`]: staticResponse('日文標題', { translation_info: translationInfo(HANS_ORIGINAL, 'CHI_HANS') }),
        [`${HANS}@zh-cn`]: staticResponse('简体中文标题', { translation_info: translationInfo(HANS_ORIGINAL, 'CHI_HANS') }),
        [`${HANS_ORIGINAL}@zh-cn`]: staticResponse('原作标题', {
          maker_name: 'Original Maker',
          translation_info: { is_original: true, lang: null, original_workno: null },
        }),
      };
      dynamicByCode = { [HANS]: dynamicResponse(HANS) };

      const meta = await newScrapeWorkMetadataFromDLsite(codeToIdNumber(HANS));

      assert.equal(meta.title, '简体中文标题');
      assert.equal(meta.translation_lang, 'CHI_HANS');
      assert.ok(staticRequests(HANS).some((r) => r.path.endsWith('locale=zh-cn')));
      assert.equal(
        staticRequests(HANS).find((r) => r.path.endsWith('locale=zh-cn'))?.cookie,
        'locale=zh-cn',
      );
    } finally {
      config.tagLanguage = prev;
    }
  });

  it('原创作品（translation_info.lang=null）仍使用配置的 locale', async () => {
    const prev = config.tagLanguage;
    config.tagLanguage = 'ja-jp';
    try {
      staticByKey = {
        [`${ORIGINAL}@ja-jp`]: staticResponse('日本語オリジナル', {
          translation_info: { is_original: true, lang: null, original_workno: null },
        }),
      };
      dynamicByCode = { [ORIGINAL]: dynamicResponse(ORIGINAL) };

      const meta = await newScrapeWorkMetadataFromDLsite(codeToIdNumber(ORIGINAL));

      assert.equal(meta.title, '日本語オリジナル');
      assert.equal(meta.translation_lang, null);
      const workRequests = staticRequests(ORIGINAL);
      assert.equal(workRequests.length, 2, '探测翻译信息 + static 各一次');
      assert.ok(workRequests.every((r) => r.path.endsWith('locale=ja-jp')), '不应改用译文 locale');
    } finally {
      config.tagLanguage = prev;
    }
  });

  it('译文 locale 下的 static 失败时，parent 回退也沿用译文 locale', async () => {
    const prev = config.tagLanguage;
    config.tagLanguage = 'ja-jp';
    try {
      staticByKey = {
        [`${FALLBACK}@ja-jp`]: staticResponse('日本語タイトル', {
          translation_info: translationInfo(FALLBACK_PARENT, 'CHI_HANT'),
        }),
        [`${FALLBACK_PARENT}@zh-tw`]: staticResponse('親作品タイトル', {
          maker_name: 'Parent Maker',
          translation_info: translationInfo(FALLBACK_PARENT, 'CHI_HANT', {
            is_parent: true,
            is_child: false,
            child_worknos: [FALLBACK],
          }),
        }),
      };
      staticFailKeys.add(`${FALLBACK}@zh-tw`);
      dynamicByCode = { [FALLBACK]: dynamicResponse(FALLBACK) };

      const meta = await newScrapeWorkMetadataFromDLsite(codeToIdNumber(FALLBACK));

      assert.equal(meta.title, '親作品タイトル');
      assert.ok(
        staticRequests(FALLBACK_PARENT).some((r) => r.path.endsWith('locale=zh-tw')),
        'parent static 应使用译文 locale',
      );
      assert.equal(
        staticRequests(FALLBACK_PARENT).find((r) => r.path.endsWith('locale=zh-tw'))?.cookie,
        'locale=zh-tw',
      );
    } finally {
      config.tagLanguage = prev;
    }
  });
});
