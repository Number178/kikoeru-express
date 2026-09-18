import { config } from './config';
import path from 'path';
import socketIO from 'socket.io';
import jwtAuth from 'socketio-jwt-auth'; // 用于 JWT 验证的 socket.io 中间件
import child_process from 'child_process'; // 子进程
import { Server } from 'http';

export function initSocket(server: Server) {
  const io = socketIO(server);
  if (config.auth) {
    io.use(jwtAuth.authenticate({
      secret: config.jwtsecret
    }, (payload: { name: string; group: string }, done: (error: Error | null, success?: { name: string; group: string } | false, message?: string) => void) => {
      const user = {
        name: payload.name,
        group: payload.group
      };

      if (user.name === 'admin') {
        done(null, user);
      } else {
        done(null, false, '只有 admin 账号能登录管理后台.');
      }
    }));
  }

  let scanner: child_process.ChildProcess | null = null;

  // 有新的客户端连接时触发
  io.on('connection', function (socket: {
    emit: (event: string, data?: unknown) => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
    request: { user?: { name: string; group: string } };
  }) {
    // console.log('connection');
    socket.emit('success', {
      message: '成功登录管理后台.',
      user: socket.request.user,
      auth: config.auth
    });

    // socket.on('disconnect', () => {
    //   console.log('disconnect');
    // });
    
    socket.on('ON_SCANNER_PAGE', () => {
      if (scanner) {
        // 防止用户在扫描过程中刷新页面
        scanner.send({
          emit: 'SCAN_INIT_STATE'
        });
      }
    });

    // fork 扫描子进程并转发其 IPC 消息；子进程结束但未收到 SCAN_FINISHED 时补发事件，
    // 避免海量 IPC 消息积压导致 SCAN_FINISHED 丢失、前端永远停留在"扫描中"
    const forkScanProcess = (moduleName: string, args: string[] = []) => {
      if (scanner) return;

      scanner = child_process.fork(path.join(__dirname, moduleName), args, { silent: false }); // 子进程
      let finished = false;

      scanner.on('message', (m: { event?: string; payload?: unknown }) => {
        if (m.event === 'SCAN_FINISHED') {
          finished = true;
        }
        if (m.event) {
          io.emit(m.event, m.payload);
        }
      });

      scanner.on('exit', (code: number | null) => {
        scanner = null;
        if (!finished) {
          // 子进程已结束但 SCAN_FINISHED 未到达（IPC 消息在 process.exit 时可能丢失）
          if (code) {
            io.emit('SCAN_ERROR');
          } else {
            io.emit('SCAN_FINISHED', { message: '扫描进程已结束' });
          }
        } else if (code) {
          io.emit('SCAN_ERROR');
        }
      });
    };

    socket.on('PERFORM_SCAN', () => {
      forkScanProcess('./filesystem/scanner.js');
    });

    socket.on('PERFORM_UPDATE', () => {
      forkScanProcess('./filesystem/updater.js', ['--refreshAll']);
    });

    socket.on('PERFORM_LYRIC_SCAN', () => {
      forkScanProcess('./filesystem/workFileScanner.js');
    });

    socket.on('PERFORM_COVER_SCAN', () => {
      forkScanProcess('./filesystem/coverScanner.js');
    });

    // 清理失效作品数据：已从全量扫描流程中独立出来，改为手动触发
    socket.on('PERFORM_CLEANUP', () => {
      forkScanProcess('./filesystem/cleanupScanner.js');
    });

    socket.on('KILL_SCAN_PROCESS', () => {
      scanner.send({
        exit: 1
      });
    });

    // 发生错误时触发
    socket.on('error', (err: Error) => {
      console.error(err);
    });
  });
}