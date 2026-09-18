import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { performCoverScan } from './scannerModules';

// 父进程终端管道可能已关闭（EPIPE），忽略 stdout/stderr 写入错误避免子进程崩溃
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const argv = yargs(hideBin(process.argv))
    .option('id', {
        alias: 'work',
        description: 'Scan covers for a single work id',
        type: 'number',
    })
    .argv as Record<string, number | undefined>;

performCoverScan(argv.id)
  .then(() => process.exit(0))
  .catch((err) => { throw err; });

export {};
