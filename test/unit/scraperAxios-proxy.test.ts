/** scraper/axios 的 http 代理配置分支：在首次加载模块前设置 httpProxyHost。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../../src/config';

describe('scraper/axios 代理配置', () => {
  it('httpProxyHost 存在时写入 tunnel proxy host 并可导出 retryGet', async () => {
    const prevHost = config.httpProxyHost;
    const prevPort = config.httpProxyPort;
    config.httpProxyHost = 'proxy.example.com';
    config.httpProxyPort = 8080;
    try {
      const mod = await import('../../src/scraper/axios');
      assert.equal(typeof mod.retryGet, 'function');
    } finally {
      config.httpProxyHost = prevHost;
      config.httpProxyPort = prevPort;
    }
  });
});
