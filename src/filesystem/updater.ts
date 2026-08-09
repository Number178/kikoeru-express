import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { performUpdate } from './scannerModules';

// 父进程终端管道可能已关闭（EPIPE），忽略 stdout/stderr 写入错误避免子进程崩溃
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const argv = yargs(hideBin(process.argv))
    .option('refreshAll', {
        alias: 'all',
        description: 'Refresh both dynamic and static metadata',
        type: 'boolean',
    })
    .option('includeNSFW', {
      alias: 'nsfw',
      description: 'Refresh dynamic metadata and nsfw field',
      type: 'boolean',
    })
    .option('includeTags', {
      alias: 'tags',
      description: 'Refresh dynamic metadata and tags',
      type: 'boolean',
    })
    .option('includeVA', {
      alias: 'vas',
      description: 'Refresh dynamic metadata and voice actors',
      type: 'boolean',
    })
    .argv as Record<string, boolean | undefined>;

const updateOptions: { refreshAll?: boolean, includeNSFW?: boolean, includeTags?: boolean, includeVA?: boolean } = {};
if (argv.refreshAll) updateOptions.refreshAll = true;
else if (argv.includeNSFW) updateOptions.includeNSFW = true;
else if (argv.includeTags) updateOptions.includeTags = true;
else if (argv.includeVA) updateOptions.includeVA = true;

performUpdate(updateOptions)
  .then(() => process.exit(0))
  .catch((err) => { throw err; });

export {};
