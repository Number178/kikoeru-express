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

    socket.on('PERFORM_SCAN', () => {
      if (!scanner) {
        scanner = child_process.fork(path.join(__dirname, './filesystem/scanner.js'), { silent: false }); // 子进程
        scanner.on('exit', (code: number | null) => {
          scanner = null;
          if (code) {
            io.emit('SCAN_ERROR');
          }
        });
        
        scanner.on('message', (m: { event?: string; payload?: unknown }) => {
          if (m.event) {
            io.emit(m.event, m.payload);
          }
        });
      }   
    });

    socket.on('PERFORM_UPDATE', () => {
      if (!scanner) {
        scanner = child_process.fork(path.join(__dirname, './filesystem/updater.js'), ['--refreshAll'], { silent: false }); // 子进程
        scanner.on('exit', (code: number | null) => {
          scanner = null;
          if (code) {
            io.emit('SCAN_ERROR');
          }
        });
        
        scanner.on('message', (m: { event?: string; payload?: unknown }) => {
          if (m.event) {
            io.emit(m.event, m.payload);
          }
        });
      }   
    });

    socket.on('PERFORM_LYRIC_SCAN', () => {
      if (!scanner) {
        scanner = child_process.fork(path.join(__dirname, './filesystem/workFileScanner.js'), { silent: false }); // 子进程
        scanner.on('exit', (code: number | null) => {
          scanner = null;
          if (code) {
            io.emit('SCAN_ERROR');
          }
        });
        
        scanner.on('message', (m: { event?: string; payload?: unknown }) => {
          if (m.event) {
            io.emit(m.event, m.payload);
          }
        });
      }   
    });

    socket.on('PERFORM_COVER_SCAN', () => {
      if (!scanner) {
        scanner = child_process.fork(path.join(__dirname, './filesystem/coverScanner.js'), { silent: false }); // 子进程
        scanner.on('exit', (code: number | null) => {
          scanner = null;
          if (code) {
            io.emit('SCAN_ERROR');
          }
        });
        
        scanner.on('message', (m: { event?: string; payload?: unknown }) => {
          if (m.event) {
            io.emit(m.event, m.payload);
          }
        });
      }   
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