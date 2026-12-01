#!/usr/bin/env node

import dotenv from 'dotenv';
import path from 'path';
import { Url } from 'url';
import express from 'express';

import compression from 'compression';
import bodyParser from 'body-parser';
import history from 'connect-history-api-fallback';

import { createServer } from 'http';
import { config } from './config';
import { initSocket } from './socket';
import { createHttpsServer, listenHttpsServer } from './httpsServer';

import { initDatabase } from './database/init';
import { initProviders } from './filesystem/backend/registry';
import api from './api';
import { startWatcher } from './filesystem/fileWatcher';
import { AddressInfo } from 'net';

import serveIndex from 'serve-index';

dotenv.config();

export function makeApp() {

  const app = express();

  if (process.env.NODE_ENV === 'test' || process.env.CRASH_ON_UNHANDLED) {
    process.on('unhandledRejection', (reason, promise) => {
      console.error(new Date().toJSON(), 'Kikoeru log: Unhandled rejection at ', promise, `reason: ${reason}`);
      console.error('Crashing the process because of NODE_ENV or CRASH_ON_UNHANDLED settings');
      process.exit(1);
    });
  }

  if (config.behindProxy) {
    app.set('trust proxy', 'loopback');
  }

  if (config.enableGzip) {
    app.use(compression());
  }

  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(bodyParser.json({ limit: "5mb" }));

  if (process.env.NODE_ENV === 'development') {
    app.use('/media/stream/VoiceWork', express.static('VoiceWork'), serveIndex('VoiceWork', { 'icons': true }));
    app.use('/media/download/VoiceWork', express.static('VoiceWork'), serveIndex('VoiceWork', { 'icons': true }));
  }

  app.use(history({
    rewrites: [
      {
        from: /^\/api\/.*$/,
        to: (context: { parsedUrl: Url }) => context.parsedUrl.path
      }
    ]
  }));


  app.use(express.static(path.join(__dirname, './public')));

  api(app);

  // 注意：Express 的错误处理中间件必须注册在路由之后，否则捕获不到路由里抛出的错误
  app.use((err: Error & { code: string, name: string, type?: string, status?: number }, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err.name === 'UnauthorizedError') {
      res.set("WWW-Authenticate", "Bearer realm=\"Authorization Required\"");
      res.status(401).send({ error: err.message });
    } else if (err.type === 'entity.too.large') {
      // body-parser 的超限错误默认会落到 500，接口应按 HTTP 语义返回 413
      res.status(413).send({ error: '请求体超过大小限制' });
    } else if (err.type === 'entity.parse.failed') {
      res.status(400).send({ error: '请求体不是合法的 JSON' });
    } else if (err.name === 'UnsupportedOnRemoteError') {
      // 远程只读媒体库不支持的操作
      res.status(501).send({ error: err.message, remoteReadonly: true });
    } else if (err.code === 'SQLITE_ERROR') {
      if (err.message.indexOf('no such table') !== -1) {
        res.status(500).send({ error: '数据库结构尚未建立，请先执行扫描.' });
      }
    } else {
      console.error(new Date().toJSON(), 'Kikoeru log:', err);
      if (process.env.NODE_ENV === 'production' || config.production) {
        res.status(500).send({ error: '服务器错误' });
      } else {
        res.status(500).send({ error: err.message || err });
      }
    }
  });
  return app;
}

export function runServer(app: express.Express) {
  const server = createServer(app);

  // HTTPS 是可选分支（默认关闭），实现在 src/httpsServer.ts，覆盖率统计整体排除该文件。
  const https = createHttpsServer(app);
  const httpsServer = https.server;
  const httpsSuccess = https.success;

  initSocket(server);
  if (config.httpsEnabled && httpsServer) {
    initSocket(httpsServer);
  }

  const listenPort: number = parseInt(process.env.PORT) || config.listenPort || 6789;
  const localOnly: boolean = config.blockRemoteConnection;

  // VSCode 调试时 nodemon 重启可能遇到端口残留，加重试逻辑
  const listenWithRetry = (retries = 3) => {
    const doListen = () => {
      if (localOnly) {
        // 只监听回环地址。这里必须写明确的地址而不是 'localhost'：Windows 上 localhost
        // 优先解析到 ::1，只绑 'localhost' 会让 127.0.0.1 的客户端（含 IPv4-only 环境）连不上。
        server.listen(listenPort, config.enableIPV6 ? '::1' : '127.0.0.1');
      } else {
        server.listen(listenPort, config.enableIPV6 ? "::" : "0.0.0.0");
      }
    };

    server.once('error', (err: Error & { code?: string }) => {
      if (err.code === 'EADDRINUSE' && retries > 0) {
        console.log(`端口 ${listenPort} 被占用，${retries} 次重试...`);
        server.removeAllListeners('listening');
        setTimeout(() => {
          server.close();
          listenWithRetry(retries - 1);
        }, 1000);
      } else {
        throw err;
      }
    });

    doListen();
  };

  listenWithRetry();

  if (config.httpsEnabled && httpsSuccess && httpsServer) {
    listenHttpsServer(httpsServer, localOnly);
  }

  server.on('listening', () => {
    console.log('Express server started on port %s at %s', (server.address() as AddressInfo).port, (server.address() as AddressInfo).address);
    if (config.enableFileWatcher) {
      startWatcher();
    } else {
      console.log('[FileWatcher] 文件监听功能已禁用，如需启用请在设置中开启 enableFileWatcher');
    }
  });

  return server;
}

export async function main() {
  const app = makeApp();
  try {
    await initDatabase();
  } catch (err) {
    console.error(err);
    console.error(err.stack);
  }

  // 建立媒体库 provider 注册表（本地库校验路径 / 远程库登录）。
  // 路由层通过 registry.resolveWork() 取 provider，因此必须在服务启动前完成初始化。
  try {
    await initProviders();
  } catch (err) {
    console.error('初始化媒体库失败：', err);
  }

  return runServer(app);
}

// 作为入口直接运行时才启动服务；被测试 import 时只导出 makeApp
if (require.main === module) {
  main();
}
