/** 从各挂载点提取全部 HTTP 路由，用于「路由清单门禁」。 */
import type { Router } from 'express';
import authRouter from '../../src/routes/auth';
import credentialsRouter from '../../src/routes/credentials';
import versionRouter from '../../src/routes/version';
import configRouter from '../../src/routes/config';
import mediaRouter from '../../src/routes/media';
import reviewRouter from '../../src/routes/review';
import playHistroyRouter from '../../src/routes/play_histroy';
import playlistsRouter from '../../src/routes/playlists';
import translateRouter from '../../src/routes/translate';
import editRouter from '../../src/routes/edit';
import syncerRouter from '../../src/routes/syncer';
import scanRouter from '../../src/routes/scan';
import browseRouter from '../../src/routes/browse';
import caniuseRouter from '../../src/routes/caniuse';
import workFilesRouter from '../../src/routes/workFiles';
import metadataRouter from '../../src/routes/metadata';
import indexRouter from '../../src/routes/index';

interface RouteLayer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
  };
}
interface RouterLike {
  stack: RouteLayer[];
}

/** 与 src/routes/index.ts 的挂载保持一致 */
const MOUNTS: Array<[string, Router]> = [
  ['/api/auth', authRouter],
  ['/api/credentials', credentialsRouter],
  ['/api/version', versionRouter],
  ['/api/config', configRouter],
  ['/api/media', mediaRouter],
  ['/api/review', reviewRouter],
  ['/api/histroy', playHistroyRouter],
  ['/api/playlists', playlistsRouter],
  ['/api/lyric', translateRouter],
  ['/api/edit', editRouter],
  ['/api/syncer', syncerRouter],
  ['/api/scan', scanRouter],
  ['/api/browse', browseRouter],
  ['/api/caniuse', caniuseRouter],
  ['/api/files', workFilesRouter],
  ['/api', metadataRouter],
  ['/api', indexRouter],
];

function joinPath(prefix: string, p: string): string {
  if (p === '/') return prefix;
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return (base + p).replace(/\/{2,}/g, '/');
}

export function collectAppRoutes(): string[] {
  const out = new Set<string>();
  for (const [prefix, router] of MOUNTS) {
    for (const layer of (router as unknown as RouterLike).stack) {
      if (!layer.route) continue;
      const full = joinPath(prefix, layer.route.path);
      for (const method of Object.keys(layer.route.methods)) {
        if (layer.route.methods[method]) out.add(method.toUpperCase() + ' ' + full);
      }
    }
  }
  return Array.from(out).sort();
}
