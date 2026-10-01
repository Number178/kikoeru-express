/** retryGet 的 timeout 选择、代理拦截、无响应重试分支（本地，无外网）。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { retryGet } from '../../src/scraper/axios';
import { config } from '../../src/config';

describe('retryGet 分支', () => {
  it('dlsite / hvdb / 默认 timeout + 代理 + 无响应重试后抛出', async () => {
    const prev = { dlsite: config.dlsiteTimeout, hvdb: config.hvdbTimeout, proxy: config.httpProxyPort };
    config.dlsiteTimeout = 50;
    config.hvdbTimeout = 50;
    config.httpProxyPort = 1; // 让请求拦截器走代理分支
    const retry = { retry: { limit: 1, retryDelay: 1 } };
    try {
      await assert.rejects(() => retryGet('http://127.0.0.1:1/dlsite', retry));
      await assert.rejects(() => retryGet('http://127.0.0.1:1/hvdb', retry));
      await assert.rejects(() => retryGet('http://127.0.0.1:1', retry));
    } finally {
      config.dlsiteTimeout = prev.dlsite;
      config.hvdbTimeout = prev.hvdb;
      config.httpProxyPort = prev.proxy;
    }
  });
});
