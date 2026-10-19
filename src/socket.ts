import { config } from './config';
import path from 'path';
import socketIO from 'socket.io';
import jwtAuth from 'socketio-jwt-auth'; // 用于 JWT 验证的 socket.io 中间件
import child_process from 'child_process'; // 子进程
import { Server } from 'http';
import { SCAN_ALL_ROOT_FOLDERS_ENV, SCAN_INCLUDE_ORPHANS_ENV, SCAN_ROOT_FOLDERS_ENV, parseIncludeOrphanWorks, parseScanScopePayload } from './filesystem/scanScope';
import type { ScanScopePayload } from './filesystem/scanScope';
import {
  SCAN_CHILD_ENV,
  WORK_SCAN_NEEDED_EVENT,
  cancelBulkWorkScan,
  enqueueAllWorksForScan,
  enqueueWorkScan,
  getWorkScanLogs,
  isBulkWorkScanRunning,
  normalizeWorkScanReason,
  setWorkScanListener,
} from './filesystem/workScanQueue';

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

  // 作品文件扫描队列跑在主进程（见 filesystem/workScanQueue），
  // 这里把它的日志/结束事件接到管理后台原有的 SCAN_* 事件上，扫描页无需区分进程
  setWorkScanListener({
    onLog: (log) => io.emit('SCAN_MAIN_LOGS', { mainLogs: [log], append: true }),
    onFinish: (message) => io.emit('SCAN_FINISHED', { message }),
    onError: (message) => io.emit('SCAN_ERROR', { message }),
  });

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
      } else if (isBulkWorkScanRunning()) {
        // 主进程内的作品文件扫描：直接把当前日志回放给刚打开的扫描页
        socket.emit('SCAN_INIT_STATE', {
          tasks: [],
          failedTasks: [],
          mainLogs: getWorkScanLogs(),
          results: [],
        });
      }
    });

    // fork 扫描子进程并转发其 IPC 消息；子进程结束但未收到 SCAN_FINISHED 时补发事件，
    // 避免海量 IPC 消息积压导致 SCAN_FINISHED 丢失、前端永远停留在"扫描中"
    const forkScanProcess = (
      moduleName: string,
      args: string[] = [],
      rootFolders: string[] = [],
      includeOrphanWorks = false,
      allRootFolders = false,
    ) => {
      if (scanner) return;

      scanner = child_process.fork(path.join(__dirname, moduleName), args, {
        silent: false,
        env: {
          ...process.env,
          // 标记扫描子进程：作品文件扫描请求会经 IPC 转交主进程的队列（子进程随后就会 exit，自己扫会丢任务）
          [SCAN_CHILD_ENV]: '1',
          // 本次只扫描这些媒体库（空 = 全部），子进程启动时读取
          [SCAN_ROOT_FOLDERS_ENV]: rootFolders.join(','),
          // 「清理失效作品数据」：是否连带清理所属媒体库已不存在的作品
          [SCAN_INCLUDE_ORPHANS_ENV]: includeOrphanWorks ? '1' : '0',
          // 「清理失效作品数据」：勾选框是否全选（全选 ≠ 一个都没勾）
          [SCAN_ALL_ROOT_FOLDERS_ENV]: allRootFolders ? '1' : '0',
        },
      }); // 子进程
      let finished = false;

      scanner.on('message', (m: { event?: string; payload?: unknown }) => {
        if (m.event === WORK_SCAN_NEEDED_EVENT) {
          // 扫描子进程交回的「需要扫描文件信息」的作品：交给主进程的队列，不广播给前端
          const payload = (m.payload || {}) as { workIds?: Array<number | string>; reason?: string };
          enqueueWorkScan(payload.workIds || [], { reason: normalizeWorkScanReason(payload.reason) });
          return;
        }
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

    socket.on('PERFORM_SCAN', (payload?: ScanScopePayload) => {
      forkScanProcess('./filesystem/scanner.js', [], parseScanScopePayload(payload));
    });

    socket.on('PERFORM_UPDATE', (payload?: ScanScopePayload) => {
      forkScanProcess('./filesystem/updater.js', ['--refreshAll'], parseScanScopePayload(payload));
    });

    // 「扫描作品内文件变化」= 把（选中媒体库里的）作品加入主进程的扫描队列（不再 fork 子进程）
    socket.on('PERFORM_LYRIC_SCAN', (payload?: ScanScopePayload) => {
      enqueueAllWorksForScan(parseScanScopePayload(payload))
        .then((result) => {
          if (!result.started) {
            // 已在运行：让扫描页知道这次没有真正启动，而不是一直停在"扫描中"
            socket.emit('SCAN_FINISHED', { message: result.message });
          }
        })
        .catch((err: Error) => {
          console.error('启动作品文件扫描失败：', err);
          socket.emit('SCAN_ERROR', { message: `启动作品文件扫描失败：${err.message}` });
        });
    });

    socket.on('PERFORM_COVER_SCAN', (payload?: ScanScopePayload) => {
      forkScanProcess('./filesystem/coverScanner.js', [], parseScanScopePayload(payload));
    });

    // 清理失效作品数据：已从全量扫描流程中独立出来，改为手动触发
    socket.on('PERFORM_CLEANUP', (payload?: ScanScopePayload) => {
      forkScanProcess(
        './filesystem/cleanupScanner.js',
        [],
        parseScanScopePayload(payload),
        parseIncludeOrphanWorks(payload?.includeOrphanWorks),
        parseIncludeOrphanWorks(payload?.allRootFolders),
      );
    });

    socket.on('KILL_SCAN_PROCESS', () => {
      // 主进程内的作品文件扫描：摘掉队列中剩余的批量作品，当前作品扫完后停止
      if (cancelBulkWorkScan().cancelled) return;
      scanner?.send({
        exit: 1
      });
    });

    // 发生错误时触发
    socket.on('error', (err: Error) => {
      console.error(err);
    });
  });
}