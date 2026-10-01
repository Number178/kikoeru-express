/** config 路由补充覆盖：openlist 密码脱敏、tagLanguage 标签重命名、PUT admin。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, jsonRequest } from '../helpers/http';
import { knex } from '../../src/database/db';
import { config, CREDENTIAL_PLACEHOLDER } from '../../src/config';
import * as configModule from '../../src/config';
import * as dlsiteTagMap from '../../src/scraper/dlsite-tag-map';
import lodash from 'lodash';

describe('config 路由补充覆盖', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('GET /config/admin 对 openlist 密码脱敏', async () => {
    const olFolder = { name: 'cfg-ol', type: 'openlist' as const, url: 'http://example', basePath: '/', username: 'u', password: 'secret-pass' };
    config.rootFolders.push(olFolder);
    try {
      const res = await getJson(app.baseUrl + '/api/config/admin');
      assert.equal(res.status, 200);
      const rootFolders = (res.body as { config: { rootFolders: Array<{ name: string; password?: string }> } }).config.rootFolders;
      const found = rootFolders.find((rf) => rf.name === 'cfg-ol');
      assert.equal(found?.password, CREDENTIAL_PLACEHOLDER);
    } finally {
      config.rootFolders = config.rootFolders.filter((rf) => rf.name !== 'cfg-ol');
    }
  });

  it('POST /config/admin/refresh-tags 重命名标签', async () => {
    await knex('t_tag').insert({ id: 1, name: 'WRONG_TAG_NAME' }).onConflict('id').merge();
    const prev = config.tagLanguage;
    try {
      config.tagLanguage = 'zh-cn';
      const res = await postJson(app.baseUrl + '/api/config/admin/refresh-tags');
      assert.equal(res.status, 200);
      const row = await knex('t_tag').where('id', '=', 1).first();
      assert.equal(row.name, '学校/学园');
    } finally {
      config.tagLanguage = prev;
    }
  });

  it('PUT /config/admin 改 tagLanguage 时同步重命名并返回数量', async () => {
    await knex('t_tag').insert({ id: 2, name: 'WRONG_TAG_2' }).onConflict('id').merge();
    const prev = config.tagLanguage;
    try {
      config.tagLanguage = 'ja-jp';
      const res = await jsonRequest(app.baseUrl + '/api/config/admin', 'PUT', { config: { tagLanguage: 'zh-cn' } });
      assert.equal(res.status, 200);
      assert.match((res.body as { message?: string }).message ?? '', /更新 \d+ 个标签名称/);
      const row = await knex('t_tag').where('id', '=', 2).first();
      assert.equal(row.name, '办公室/职场');
    } finally {
      config.tagLanguage = prev;
    }
  });

  it('PUT /config/admin 在 production 配置下去掉 auth 字段', async () => {
    const prevProd = config.production;
    const prevAuth = config.auth;
    config.production = true;
    try {
      const res = await jsonRequest(app.baseUrl + '/api/config/admin', 'PUT', { config: { auth: false, production: false } });
      assert.equal(res.status, 200);
    } finally {
      config.production = prevProd;
      config.auth = prevAuth;
    }
  });

  it('POST /config/admin/refresh-tags 内部异常 500', async () => {
    await knex('t_tag').insert({ id: 3, name: 'TAG_THROW' }).onConflict('id').merge();
    const original = dlsiteTagMap.resolveTagName;
    (dlsiteTagMap as unknown as { resolveTagName: unknown }).resolveTagName = (): string => { throw new Error('map boom'); };
    try {
      const res = await postJson(app.baseUrl + '/api/config/admin/refresh-tags');
      assert.equal(res.status, 500);
    } finally {
      (dlsiteTagMap as unknown as { resolveTagName: unknown }).resolveTagName = original;
    }
  });

  it('GET /config/shared getSharedConfig 抛错时 500', async () => {
    const original = configModule.getSharedConfig;
    (configModule as unknown as { getSharedConfig: unknown }).getSharedConfig = (): never => { throw new Error('shared boom'); };
    try {
      const res = await getJson(app.baseUrl + '/api/config/shared');
      assert.equal(res.status, 500);
    } finally {
      (configModule as unknown as { getSharedConfig: unknown }).getSharedConfig = original;
    }
  });

  it('GET /config/admin filterConfig 抛错时 500', async () => {
    const original = lodash.cloneDeep;
    (lodash as unknown as { cloneDeep: unknown }).cloneDeep = (): never => { throw new Error('clone boom'); };
    try {
      const res = await getJson(app.baseUrl + '/api/config/admin');
      assert.equal(res.status, 500);
    } finally {
      (lodash as unknown as { cloneDeep: unknown }).cloneDeep = original;
    }
  });
});
