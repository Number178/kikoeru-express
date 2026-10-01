/** config 路由补充覆盖：openlist 密码脱敏、tagLanguage 标签重命名、PUT admin。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, postJson, jsonRequest } from '../helpers/http';
import { knex } from '../../src/database/db';
import { config, CREDENTIAL_PLACEHOLDER } from '../../src/config';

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
});
