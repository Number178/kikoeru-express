/**
 * HTTPS 可选监听（config.httpsEnabled，默认关闭）。
 *
 * 为什么单独成模块：这是可选、默认不启用、自动化测试也不覆盖的分支。
 * 放在独立文件里，测试覆盖率用 --test-coverage-exclude 把它整体排除，
 * 就不需要为了“忽略一段代码”而在 tsconfig 里全局保留注释
 * （全局保留注释会让注释行也进入覆盖率统计，抬高所有文件的数字）。
 */
import fs from 'fs';
import https from 'https';
import type express from 'express';
import { config } from './config';

export interface HttpsBootstrap {
  server: https.Server | null;
  success: boolean;
}

/** 按配置创建 HTTPS server；证书不可读时返回 success=false 并打日志。 */
export function createHttpsServer(app: express.Express): HttpsBootstrap {
  if (!config.httpsEnabled) return { server: null, success: false };

  let server: https.Server | null = null;
  let success = false;
  try {
    server = https.createServer({
      key: fs.readFileSync(config.httpsPrivateKey),
      cert: fs.readFileSync(config.httpsCert),
    }, app);
    success = true;
  } catch (err) {
    console.error('HTTPS服务器启动失败，请检查证书位置以及是否文件可读');
    console.error(err);
  }
  return { server, success };
}

/** 让 HTTPS server 监听 httpsPort，并打印启动日志。 */
export function listenHttpsServer(server: https.Server, localOnly: boolean): void {
  if (localOnly) {
    server.listen(config.httpsPort, 'localhost');
  } else {
    server.listen(config.httpsPort);
  }
  server.on('listening', () => {
    const addr = server.address() as import('net').AddressInfo;
    console.log('Express server started on port %s at %s', addr.port, addr.address);
  });
}
