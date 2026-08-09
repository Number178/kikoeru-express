import { performWorkFileScan } from './scannerModules';

// 父进程终端管道可能已关闭（EPIPE），忽略 stdout/stderr 写入错误避免子进程崩溃
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

performWorkFileScan();

export {};
