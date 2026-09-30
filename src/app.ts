#!/usr/bin/env node

import dotenv from 'dotenv';
import path from 'path';
import { Url } from 'url';
import express from 'express';

import compression from 'compression';
import bodyParser from 'body-parser';
import history from 'connect-history-api-fallback';
import https from 'https';
import fs from 'fs';

import * as http from 'http';
import { config } from './config';
import { initSocket } from './socket';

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
  app.use((err: Error & { code: string, name: string }, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err.name === 'UnauthorizedError') {
      res.set("WWW-Authenticate", "Bearer realm=\"Authorization Required\"");
      res.status(401).send({ error: err.message });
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

function runServer(app: express.Express) {
  const server = http.createServer(app);

  let httpsServer = null;
  let httpsSuccess = false;
  if (config.httpsEnabled) {
    try {
      httpsServer = https.createServer({
        key: fs.readFileSync(config.httpsPrivateKey),
        cert: fs.readFileSync(config.httpsCert),
      }, app);
      httpsSuccess = true;
    } catch (err) {
      console.error('HTTPS服务器启动失败，请检查证书位置以及是否文件可读');
      console.error(err);
    }
  }

  initSocket(server);
  if (config.httpsEnabled) {
    initSocket(httpsServer);
  }

  const listenPort: number = parseInt(process.env.PORT) || config.listenPort || 6789;
  const localOnly: boolean = config.blockRemoteConnection;

  // VSCode 调试时 nodemon 重启可能遇到端口残留，加重试逻辑
  const listenWithRetry = (retries = 3) => {
    const doListen = () => {
      if (localOnly) {
        server.listen(listenPort, 'localhost');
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

  if (config.httpsEnabled && httpsSuccess) {
    if (localOnly) {
      httpsServer.listen(config.httpsPort, 'localhost');
     } else {
      httpsServer.listen(config.httpsPort);
     }
  }

  server.on('listening', () => {
    console.log('Express server started on port %s at %s', (server.address() as AddressInfo).port, (server.address() as AddressInfo).address);
    if (config.enableFileWatcher) {
      startWatcher();
    } else {
      console.log('[FileWatcher] 文件监听功能已禁用，如需启用请在设置中开启 enableFileWatcher');
    }
  });

  if (config.httpsEnabled && httpsSuccess) {
    httpsServer.on('listening', () => {
      const addr = httpsServer.address() as import('net').AddressInfo;
      console.log('Express server started on port %s at %s', addr.port, addr.address);
    });
  };
}

async function main() {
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

  runServer(app);
}

// 作为入口直接运行时才启动服务；被测试 import 时只导出 makeApp
if (require.main === module) {
  main();
}
