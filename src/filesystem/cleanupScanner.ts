import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { performCleanup } from './scannerModules';

// 父进程终端管道可能已关闭（EPIPE），忽略 stdout/stderr 写入错误避免子进程崩溃
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const argv = yargs(hideBin(process.argv))
    .option('id', {
        alias: 'work',
        description: 'Clean up a single work id',
        type: 'number',
    })
    .argv as Record<string, number | undefined>;

performCleanup(argv.id)
  .then(() => process.exit(0))
  .catch((err) => { throw err; });

export {};
