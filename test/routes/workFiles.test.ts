/** 作品内文件管理接口：树/重命名/新建/移动/拷贝/删除/上传/GBK 与安全边界。 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import iconv from 'iconv-lite';
import { startTestApp } from '../helpers/app';
import type { TestApp } from '../helpers/app';
import { getJson, jsonRequest, request } from '../helpers/http';
import { seedWorkWithTrack } from '../helpers/db';
import { TEST_MEDIA_ROOT } from '../setup/isolate';
import { knex } from '../../src/database/db';
import { getTrackRows } from '../../src/database/trackStore';
import * as registry from '../../src/filesystem/backend/registry';

interface TreeNodeLike {
  type: string;
  title: string;
  relPath?: string;
  hash?: string;
  untracked?: boolean;
  children?: TreeNodeLike[];
}

function newWorkDir(): string {
  const name = 'wf-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  fs.mkdirSync(path.join(TEST_MEDIA_ROOT, name), { recursive: true });
  return name;
}

function writeFile(workDir: string, relPath: string, content = 'x'): string {
  const abs = path.join(TEST_MEDIA_ROOT, workDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function workAbs(workDir: string, relPath: string): string {
  return path.join(TEST_MEDIA_ROOT, workDir, ...relPath.split('/'));
}

async function seedText(workDir: string, relPath = 'a.txt'): Promise<{ workId: number; seq: number }> {
  writeFile(workDir, relPath);
  return seedWorkWithTrack({ workDir, relPath, ext: '.txt', duration: 0, title: 'WF ' + workDir });
}

function findNode(tree: TreeNodeLike[], relPath: string): TreeNodeLike | null {
  for (const node of tree) {
    if (node.relPath === relPath) return node;
    if (node.children) {
      const found = findNode(node.children, relPath);
      if (found) return found;
    }
  }
  return null;
}

function mojibake(name: string): string {
  return iconv.decode(iconv.encode(name, 'shift-jis'), 'gbk');
}

describe('作品内文件管理 /api/files/:id', () => {
  let app: TestApp;
  before(async () => { app = await startTestApp(); });
  after(async () => { await app.close(); });

  it('树接口返回真实磁盘项、空文件夹与未入库文件，并合并 t_track 信息', async () => {
    const workDir = newWorkDir();
    writeFile(workDir, 'track.wav');
    writeFile(workDir, 'cover.png');
    writeFile(workDir, 'sub/lyric.lrc');
    writeFile(workDir, 'unknown.zip');
    fs.mkdirSync(workAbs(workDir, 'empty'), { recursive: true });
    const seeded = await seedWorkWithTrack({ workDir, relPath: 'track.wav', ext: '.wav', duration: 12.5, title: 'WF tree' });

    const res = await getJson(`${app.baseUrl}/api/files/${seeded.workId}/tree`);
    assert.equal(res.status, 200);
    const body = res.body as { writable?: boolean; tree?: TreeNodeLike[] };
    assert.equal(body.writable, true);
    const tree = body.tree || [];

    const audio = findNode(tree, 'track.wav');
    assert.ok(audio);
    assert.equal(audio.type, 'audio');
    assert.equal(audio.hash, `${seeded.workId}/0`);
    assert.equal(findNode(tree, 'empty')?.type, 'folder');

    const unknown = findNode(tree, 'unknown.zip');
    assert.ok(unknown);
    assert.equal(unknown.untracked, true);

    // 空文件夹没有 t_track 行，但必须从磁盘树里出现
    assert.equal(findNode(tree, 'empty')?.children?.length, 0);
  });

  it('重命名文件：保留 seq/hash，拒绝冲突与目录穿越', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir, 'a.txt');
    writeFile(workDir, 'b.txt');

    const ok = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
      path: 'a.txt',
      newName: 'renamed.txt',
    });
    assert.equal(ok.status, 200);
    assert.equal((ok.body as { path?: string }).path, 'renamed.txt');
    assert.equal(fs.existsSync(workAbs(workDir, 'a.txt')), false);
    assert.equal(fs.existsSync(workAbs(workDir, 'renamed.txt')), true);

    const rows = await getTrackRows(seeded.workId);
    const renamedRow = rows.find((row) => row.rel_path === 'renamed.txt');
    assert.ok(renamedRow);
    assert.equal(Number(renamedRow.seq), 0);
    // 新建的 b.txt 也会在同步时被登记成新 track
    assert.ok(rows.some((row) => row.rel_path === 'b.txt'));

    const conflict = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
      path: 'renamed.txt',
      newName: 'b.txt',
    });
    assert.equal(conflict.status, 409);

    const traversal = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
      path: '../a.txt',
      newName: 'x.txt',
    });
    assert.equal(traversal.status, 400);

    const badName = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
      path: 'renamed.txt',
      newName: 'sub/x.txt',
    });
    assert.equal(badName.status, 400);

    const root = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
      path: '',
      newName: 'x.txt',
    });
    assert.equal(root.status, 400);
  });

  it('POSIX 文件名中的反斜杠不被当作路径分隔符', { skip: process.platform === 'win32' ? 'Windows 不允许文件名包含反斜杠' : false }, async () => {
    const workDir = newWorkDir();
    const oldName = 'a\\b.txt';
    const newName = 'c\\d.txt';
    writeFile(workDir, oldName);
    const seeded = await seedWorkWithTrack({ workDir, relPath: oldName, ext: '.txt', duration: 0, title: 'WF backslash' });

    const res = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
      path: oldName,
      newName,
    });
    assert.equal(res.status, 200);
    assert.equal(fs.existsSync(workAbs(workDir, newName)), true);
    const rows = await getTrackRows(seeded.workId);
    assert.equal(rows[0].rel_path, newName);
  });

  it('新建文件夹只在作品内部生效', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir);

    const ok = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/mkdir`, 'POST', {
      path: '',
      name: '新建文件夹',
    });
    assert.equal(ok.status, 200);
    assert.equal(fs.existsSync(workAbs(workDir, '新建文件夹')), true);

    const traversal = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/mkdir`, 'POST', {
      path: '..',
      name: 'escape',
    });
    assert.equal(traversal.status, 400);
    assert.equal(fs.existsSync(path.join(TEST_MEDIA_ROOT, 'escape')), false);

    const conflict = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/mkdir`, 'POST', {
      path: '',
      name: '新建文件夹',
    });
    assert.equal(conflict.status, 409);
  });

  it('拷贝产生新 track，移动保留原 seq', async () => {
    const copyWork = newWorkDir();
    const copySeeded = await seedText(copyWork, 'a.txt');
    fs.mkdirSync(workAbs(copyWork, 'sub'), { recursive: true });

    const copied = await jsonRequest(`${app.baseUrl}/api/files/${copySeeded.workId}/copy`, 'POST', {
      paths: ['a.txt'],
      target: 'sub',
    });
    assert.equal(copied.status, 200);
    assert.equal((copied.body as { success?: boolean }).success, true);
    assert.equal(fs.existsSync(workAbs(copyWork, 'sub/a.txt')), true);

    const afterCopy = await getTrackRows(copySeeded.workId);
    assert.equal(afterCopy.length, 2);
    const original = afterCopy.find((row) => row.rel_path === 'a.txt');
    assert.ok(original);
    assert.equal(Number(original.seq), 0);
    const copiedRow = afterCopy.find((row) => row.rel_path === 'sub/a.txt');
    assert.ok(copiedRow);
    assert.notEqual(Number(copiedRow.seq), 0);

    const moveWork = newWorkDir();
    const moveSeeded = await seedText(moveWork, 'a.txt');
    fs.mkdirSync(workAbs(moveWork, 'sub'), { recursive: true });

    const moved = await jsonRequest(`${app.baseUrl}/api/files/${moveSeeded.workId}/move`, 'POST', {
      paths: ['a.txt'],
      target: 'sub',
    });
    assert.equal(moved.status, 200);
    assert.equal((moved.body as { success?: boolean }).success, true);
    assert.equal(fs.existsSync(workAbs(moveWork, 'a.txt')), false);
    assert.equal(fs.existsSync(workAbs(moveWork, 'sub/a.txt')), true);

    const afterMove = await getTrackRows(moveSeeded.workId);
    const movedRow = afterMove.find((row) => row.rel_path === 'sub/a.txt');
    assert.ok(movedRow);
    assert.equal(Number(movedRow.seq), 0);
  });

  it('不能把文件夹移动/复制到自身或其子文件夹', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir, 'dir1/a.txt');
    fs.mkdirSync(workAbs(workDir, 'dir1/dir2'), { recursive: true });

    const res = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/move`, 'POST', {
      paths: ['dir1'],
      target: 'dir1/dir2',
    });
    assert.equal(res.status, 200);
    const body = res.body as { success?: boolean; errors?: Array<{ error?: string }> };
    assert.equal(body.success, false);
    assert.match(body.errors?.[0]?.error || '', /子文件夹/);
    assert.equal(fs.existsSync(workAbs(workDir, 'dir1/dir2/dir1')), false);
  });

  it('删除：非空目录需 recursive，递归删除同步清理 t_track', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir, 'sub/a.txt');

    const refused = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/delete`, 'POST', {
      paths: ['sub'],
      recursive: false,
    });
    assert.equal(refused.status, 200);
    const refusedBody = refused.body as { success?: boolean; errors?: Array<{ error?: string }> };
    assert.equal(refusedBody.success, false);
    assert.match(refusedBody.errors?.[0]?.error || '', /递归/);
    assert.equal(fs.existsSync(workAbs(workDir, 'sub/a.txt')), true);

    const ok = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/delete`, 'POST', {
      paths: ['sub'],
      recursive: true,
    });
    assert.equal(ok.status, 200);
    assert.equal((ok.body as { success?: boolean }).success, true);
    assert.equal(fs.existsSync(workAbs(workDir, 'sub')), false);
    assert.equal((await getTrackRows(seeded.workId)).length, 0);

    const root = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/delete`, 'POST', {
      paths: [''],
      recursive: true,
    });
    assert.equal(root.status, 400);
  });

  it('批量上传：多文件、同名自动改名、中文名解码、目录校验', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir, 'a.txt');
    fs.mkdirSync(workAbs(workDir, 'sub'), { recursive: true });

    const form = new FormData();
    form.append('path', 'sub');
    form.append('files', new Blob(['hello']), '测试.txt');
    form.append('files', new Blob(['world']), '测试.txt');

    const res = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    const body = res.body as {
      success?: boolean;
      files?: Array<{ name?: string; path?: string }>;
      errors?: unknown[];
    };
    assert.equal(body.success, true);
    assert.equal(body.files?.length, 2);
    assert.equal(body.files?.[0]?.name, '测试.txt');
    assert.equal(body.files?.[1]?.name, '测试 (1).txt');
    assert.equal(fs.readFileSync(workAbs(workDir, 'sub/测试.txt'), 'utf8'), 'hello');
    assert.equal(fs.readFileSync(workAbs(workDir, 'sub/测试 (1).txt'), 'utf8'), 'world');

    const tree = await getJson(`${app.baseUrl}/api/files/${seeded.workId}/tree`);
    const treeBody = tree.body as { tree?: TreeNodeLike[] };
    const uploadedNode = findNode(treeBody.tree || [], 'sub/测试.txt');
    assert.ok(uploadedNode);
    assert.ok(uploadedNode.hash);

    const badForm = new FormData();
    badForm.append('path', '../');
    badForm.append('files', new Blob(['x']), 'x.txt');
    const bad = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: badForm,
    });
    assert.equal(bad.status, 400);
    assert.equal(fs.existsSync(path.join(TEST_MEDIA_ROOT, 'x.txt')), false);
  });

  it('GBK 修复：单文件预览/执行，保留 seq；正常日文名不被误改', async () => {
    const workDir = newWorkDir();
    const goodName = '日本語.txt';
    const badName = mojibake(goodName);
    writeFile(workDir, badName);
    const seeded = await seedWorkWithTrack({ workDir, relPath: badName, ext: '.txt', duration: 0, title: 'WF gbk' });

    const preview = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [badName],
      dryRun: true,
    });
    assert.equal(preview.status, 200);
    const previewBody = preview.body as { items?: Array<{ from?: string; to?: string; status?: string }> };
    assert.equal(previewBody.items?.length, 1);
    assert.equal(previewBody.items?.[0]?.from, badName);
    assert.equal(previewBody.items?.[0]?.to, goodName);
    assert.equal(previewBody.items?.[0]?.status, 'ok');
    assert.equal(fs.existsSync(workAbs(workDir, badName)), true);

    const applied = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [badName],
      dryRun: false,
    });
    assert.equal(applied.status, 200);
    assert.equal((applied.body as { applied?: number }).applied, 1);
    assert.equal(fs.existsSync(workAbs(workDir, goodName)), true);
    assert.equal(fs.existsSync(workAbs(workDir, badName)), false);

    const rows = await getTrackRows(seeded.workId);
    assert.equal(rows[0].rel_path, goodName);
    assert.equal(Number(rows[0].seq), 0);

    // 正常日文名转换后会出现半角假名，启发式应直接跳过
    const normal = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [goodName],
      dryRun: true,
    });
    assert.equal(normal.status, 200);
    assert.equal((normal.body as { items?: unknown[] }).items?.length, 0);
  });

  it('GBK 修复：选中文件夹时同时修复文件夹自身与内部文件', async () => {
    const workDir = newWorkDir();
    const goodFolder = '作品A';
    const goodFile = '第一話.txt';
    const badFolder = mojibake(goodFolder);
    const badFile = mojibake(goodFile);
    writeFile(workDir, `${badFolder}/${badFile}`);
    const seeded = await seedWorkWithTrack({
      workDir,
      relPath: `${badFolder}/${badFile}`,
      ext: '.txt',
      duration: 0,
      title: 'WF gbk folder',
    });

    const preview = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [badFolder],
      dryRun: true,
    });
    assert.equal(preview.status, 200);
    const items = (preview.body as { items?: Array<{ from?: string; to?: string; isDir?: boolean }> }).items || [];
    assert.equal(items.length, 2);
    const folderItem = items.find((item) => item.isDir === true);
    const fileItem = items.find((item) => item.isDir === false);
    assert.equal(folderItem?.from, badFolder);
    assert.equal(folderItem?.to, goodFolder);
    assert.equal(fileItem?.from, `${badFolder}/${badFile}`);
    assert.equal(fileItem?.to, `${goodFolder}/${goodFile}`);

    const applied = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [badFolder],
      dryRun: false,
    });
    assert.equal(applied.status, 200);
    assert.equal(fs.existsSync(workAbs(workDir, `${goodFolder}/${goodFile}`)), true);
    assert.equal(fs.existsSync(workAbs(workDir, badFolder)), false);

    const rows = await getTrackRows(seeded.workId);
    assert.equal(rows[0].rel_path, `${goodFolder}/${goodFile}`);
  });

  it('批量移动/拷贝/删除多个文件', async () => {
    const copyWork = newWorkDir();
    const copySeeded = await seedText(copyWork, 'a.txt');
    writeFile(copyWork, 'b.txt', 'b');
    fs.mkdirSync(workAbs(copyWork, 'sub'), { recursive: true });

    const copied = await jsonRequest(`${app.baseUrl}/api/files/${copySeeded.workId}/copy`, 'POST', {
      paths: ['a.txt', 'b.txt'],
      target: 'sub',
    });
    assert.equal(copied.status, 200);
    assert.equal((copied.body as { success?: boolean }).success, true);
    assert.equal((copied.body as { results?: unknown[] }).results?.length, 2);
    assert.equal(fs.existsSync(workAbs(copyWork, 'sub/a.txt')), true);
    assert.equal(fs.existsSync(workAbs(copyWork, 'sub/b.txt')), true);

    const moveWork = newWorkDir();
    const moveSeeded = await seedText(moveWork, 'x.txt');
    writeFile(moveWork, 'y.txt', 'y');
    fs.mkdirSync(workAbs(moveWork, 'sub'), { recursive: true });

    const moved = await jsonRequest(`${app.baseUrl}/api/files/${moveSeeded.workId}/move`, 'POST', {
      paths: ['x.txt', 'y.txt'],
      target: 'sub',
    });
    assert.equal(moved.status, 200);
    assert.equal((moved.body as { success?: boolean }).success, true);
    assert.equal(fs.existsSync(workAbs(moveWork, 'x.txt')), false);
    assert.equal(fs.existsSync(workAbs(moveWork, 'sub/x.txt')), true);
    assert.equal(fs.existsSync(workAbs(moveWork, 'sub/y.txt')), true);

    const afterMove = await getTrackRows(moveSeeded.workId);
    assert.ok(afterMove.some((row) => row.rel_path === 'sub/x.txt'));
    assert.ok(afterMove.some((row) => row.rel_path === 'sub/y.txt'));

    const deleted = await jsonRequest(`${app.baseUrl}/api/files/${moveSeeded.workId}/delete`, 'POST', {
      paths: ['sub/x.txt', 'sub/y.txt'],
      recursive: true,
    });
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body as { success?: boolean }).success, true);
    assert.equal(fs.existsSync(workAbs(moveWork, 'sub/x.txt')), false);
    assert.equal(fs.existsSync(workAbs(moveWork, 'sub/y.txt')), false);
    assert.equal((await getTrackRows(moveSeeded.workId)).length, 0);
  });

  it('批量 GBK 修复多个乱码文件', async () => {
    const workDir = newWorkDir();
    const good1 = '日本語.txt';
    const good2 = '第一話.txt';
    const bad1 = mojibake(good1);
    const bad2 = mojibake(good2);
    writeFile(workDir, bad1);
    writeFile(workDir, bad2);
    const seeded = await seedWorkWithTrack({ workDir, relPath: bad1, ext: '.txt', duration: 0, title: 'WF gbk batch' });

    const preview = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [bad1, bad2],
      dryRun: true,
    });
    assert.equal(preview.status, 200);
    const items = (preview.body as { items?: Array<{ from?: string; to?: string }> }).items || [];
    assert.equal(items.length, 2);

    const applied = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [bad1, bad2],
      dryRun: false,
    });
    assert.equal(applied.status, 200);
    assert.equal((applied.body as { applied?: number }).applied, 2);
    assert.equal(fs.existsSync(workAbs(workDir, good1)), true);
    assert.equal(fs.existsSync(workAbs(workDir, good2)), true);
    assert.equal(fs.existsSync(workAbs(workDir, bad1)), false);
    assert.equal(fs.existsSync(workAbs(workDir, bad2)), false);
  });

  it('GBK 修复：整部作品模式只改乱码项，正常名称跳过', async () => {
    const workDir = newWorkDir();
    const goodName = '日本語.txt';
    const badName = mojibake(goodName);
    writeFile(workDir, `normal/${goodName}`);
    writeFile(workDir, `bad/${badName}`);
    const seeded = await seedWorkWithTrack({
      workDir,
      relPath: `bad/${badName}`,
      ext: '.txt',
      duration: 0,
      title: 'WF gbk whole',
    });

    const preview = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [],
      dryRun: true,
    });
    assert.equal(preview.status, 200);
    const items = (preview.body as { items?: Array<{ from?: string; to?: string }> }).items || [];
    assert.equal(items.length, 1);
    assert.equal(items[0].from, `bad/${badName}`);
    assert.equal(items[0].to, `bad/${goodName}`);

    const applied = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/fix-gbk`, 'POST', {
      paths: [],
      dryRun: false,
    });
    assert.equal(applied.status, 200);
    assert.equal((applied.body as { applied?: number }).applied, 1);
    assert.equal(fs.existsSync(workAbs(workDir, `bad/${goodName}`)), true);
    assert.equal(fs.existsSync(workAbs(workDir, `normal/${goodName}`)), true);
  });

  it('任意文件下载/预览：本地文件正常返回，目录与穿越被拒绝', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir, 'note.txt');
    writeFile(workDir, 'note.txt', 'hello file manager');
    fs.mkdirSync(workAbs(workDir, 'sub'), { recursive: true });

    const content = await request(`${app.baseUrl}/api/files/${seeded.workId}/content?path=note.txt`);
    assert.equal(content.status, 200);
    assert.equal(content.text, 'hello file manager');
    assert.match(content.headers.get('content-disposition') || '', /inline/);

    const download = await request(`${app.baseUrl}/api/files/${seeded.workId}/download?path=note.txt`);
    assert.equal(download.status, 200);
    assert.equal(download.text, 'hello file manager');
    assert.match(download.headers.get('content-disposition') || '', /attachment/);

    const dir = await request(`${app.baseUrl}/api/files/${seeded.workId}/content?path=sub`);
    assert.equal(dir.status, 400);

    const traversal = await request(`${app.baseUrl}/api/files/${seeded.workId}/content?path=../note.txt`);
    assert.equal(traversal.status, 400);
  });

  it('远程只读媒体库：写操作返回 501 且标记 remoteReadonly', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir);

    const original = registry.resolveWork;
    (registry as unknown as { resolveWork: unknown }).resolveWork = () => ({
      provider: {
        name: 'remote',
        kind: 'openlist',
        writable: false,
        getLocalPath: (): null => null,
      },
      rootFolderName: 'remote',
      workRelPath: 'remote/work',
      writable: false,
    });
    try {
      const res = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/rename`, 'POST', {
        path: 'a.txt',
        newName: 'b.txt',
      });
      assert.equal(res.status, 501);
      assert.equal((res.body as { remoteReadonly?: boolean }).remoteReadonly, true);
    } finally {
      (registry as unknown as { resolveWork: unknown }).resolveWork = original;
    }
  });

  it('上传普通 .lrc 后自动更新 memo、lyric_status=local、t_track 并可被 query-lrc 匹配', async () => {
    const workDir = newWorkDir();
    writeFile(workDir, 'track01.wav', 'fake');
    const seeded = await seedWorkWithTrack({ workDir, relPath: 'track01.wav', ext: '.wav', duration: 10, title: 'WF lrc' });

    const form = new FormData();
    form.append('path', '');
    form.append('files', new Blob(['[00:00.00]hello\n']), 'track01.lrc');

    const res = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    assert.equal((res.body as { success?: boolean }).success, true);

    const workRow = await knex('t_work').select('memo', 'lyric_status').where('id', seeded.workId).first();
    const memo = typeof workRow.memo === 'string' ? JSON.parse(workRow.memo) : workRow.memo;
    assert.equal(memo.isContainLyric, true);
    assert.equal(workRow.lyric_status, 'local');

    const rows = await getTrackRows(seeded.workId);
    assert.ok(rows.some((row) => row.rel_path === 'track01.lrc'));

    const queryRes = await getJson(`${app.baseUrl}/api/media/query-lrc/${seeded.workId}/${seeded.seq}`);
    assert.equal(queryRes.status, 200);
    const lyricList = (queryRes.body as { lyricList?: Array<{ title?: string; isAI?: boolean }> }).lyricList || [];
    assert.ok(lyricList.some((item) => item.title === 'track01.lrc' && item.isAI === false));
  });

  it('上传 onConflict 策略：rename / error / overwrite 与非法参数校验', async () => {
    const workDir = newWorkDir();
    writeFile(workDir, 'track.wav', 'fake');
    writeFile(workDir, 'track.lrc', 'v1');
    fs.mkdirSync(workAbs(workDir, 'conflict-dir'), { recursive: true });
    const seeded = await seedWorkWithTrack({ workDir, relPath: 'track.wav', ext: '.wav', duration: 5, title: 'WF conflict' });

    // rename（显式传 rename）
    const renameForm = new FormData();
    renameForm.append('path', '');
    renameForm.append('onConflict', 'rename');
    renameForm.append('files', new Blob(['v2-rename']), 'track.lrc');
    const renameRes = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: renameForm,
    });
    assert.equal(renameRes.status, 200);
    assert.equal((renameRes.body as { success?: boolean }).success, true);
    assert.equal(fs.readFileSync(workAbs(workDir, 'track.lrc'), 'utf8'), 'v1');
    assert.equal(fs.readFileSync(workAbs(workDir, 'track (1).lrc'), 'utf8'), 'v2-rename');

    // error：同名记入 errors，原文件保持不变
    const errorForm = new FormData();
    errorForm.append('path', '');
    errorForm.append('onConflict', 'error');
    errorForm.append('files', new Blob(['v2-error']), 'track.lrc');
    const errorRes = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: errorForm,
    });
    assert.equal(errorRes.status, 200);
    const errorBody = errorRes.body as { success?: boolean; errors?: Array<{ name?: string; error?: string }> };
    assert.equal(errorBody.success, false);
    assert.equal(errorBody.errors?.length, 1);
    assert.equal(fs.readFileSync(workAbs(workDir, 'track.lrc'), 'utf8'), 'v1');

    // overwrite：同名普通文件被覆盖且触发 finalizeChange
    const overwriteForm = new FormData();
    overwriteForm.append('path', '');
    overwriteForm.append('onConflict', 'overwrite');
    overwriteForm.append('files', new Blob(['[00:01.00]updated\n']), 'track.lrc');
    const overwriteRes = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: overwriteForm,
    });
    assert.equal(overwriteRes.status, 200);
    assert.equal((overwriteRes.body as { success?: boolean }).success, true);
    assert.equal(fs.readFileSync(workAbs(workDir, 'track.lrc'), 'utf8'), '[00:01.00]updated\n');
    const afterWork = await knex('t_work').select('lyric_status').where('id', seeded.workId).first();
    assert.equal(afterWork.lyric_status, 'local');

    // overwrite：同名目录不能被覆盖
    const dirForm = new FormData();
    dirForm.append('path', '');
    dirForm.append('onConflict', 'overwrite');
    dirForm.append('files', new Blob(['nope']), 'conflict-dir');
    const dirRes = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: dirForm,
    });
    assert.equal(dirRes.status, 200);
    const dirBody = dirRes.body as { success?: boolean; errors?: Array<{ error?: string }> };
    assert.equal(dirBody.success, false);
    assert.match(dirBody.errors?.[0]?.error || '', /文件夹/);
    assert.equal(fs.statSync(workAbs(workDir, 'conflict-dir')).isDirectory(), true);

    // 非法 onConflict 返回 400
    const badForm = new FormData();
    badForm.append('path', '');
    badForm.append('onConflict', 'invalid');
    badForm.append('files', new Blob(['nope']), 'new.lrc');
    const badRes = await request(`${app.baseUrl}/api/files/${seeded.workId}/upload`, {
      method: 'POST',
      body: badForm,
    });
    assert.equal(badRes.status, 400);
    assert.equal(fs.existsSync(workAbs(workDir, 'new.lrc')), false);
  });

  it('未开启用户验证时即使 admin.allow_file_write 为 false 仍放行写接口', async () => {
    const workDir = newWorkDir();
    const seeded = await seedText(workDir, 'a.txt');
    await knex('t_user').where('name', '=', 'admin').update({ allow_file_write: false });
    try {
      const me = await getJson(`${app.baseUrl}/api/auth/me`);
      assert.equal(me.status, 200);
      assert.equal((me.body as { user: { allowFileWrite: boolean } }).user.allowFileWrite, true);

      const tree = await getJson(`${app.baseUrl}/api/files/${seeded.workId}/tree`);
      assert.equal(tree.status, 200);
      assert.equal((tree.body as { writable: boolean }).writable, true);

      const mkdir = await jsonRequest(`${app.baseUrl}/api/files/${seeded.workId}/mkdir`, 'POST', {
        path: '',
        name: 'no-auth-dir',
      });
      assert.equal(mkdir.status, 200);
      assert.equal(fs.statSync(workAbs(workDir, 'no-auth-dir')).isDirectory(), true);
    } finally {
      await knex('t_user').where('name', '=', 'admin').update({ allow_file_write: true });
    }
  });

  it('不存在的作品返回 404', async () => {
    const res = await jsonRequest(`${app.baseUrl}/api/files/999999999/rename`, 'POST', {
      path: 'a.txt',
      newName: 'b.txt',
    });
    assert.equal(res.status, 404);
  });
});
