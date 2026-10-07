import fs from 'fs';
import path from 'path';

/**
 * 本地文件系统 errno 的平台差异处理。
 *
 * POSIX 上「路径中间某一段是文件」（例如 `a.txt/child`）报 ENOTDIR，
 * Windows 上却报 ENOENT，导致「不是文件夹」这类提示在 Windows 上退化成「路径不存在」。
 * `normalizePathErrorCode` 通过在 ENOENT 时向上回溯最近的已存在祖先把语义补回来。
 */

type ErrnoLike = string | undefined;

/** fs 抛出的带 errno 的错误 */
export interface FsErrnoError extends Error {
  code?: string;
  path?: string;
  syscall?: string;
}

const fsPromises = fs.promises;

/**
 * 归一化「路径不可用」的 errno。
 *
 *  - 非 ENOENT 原样返回（ENOTDIR / EACCES / EPERM 等各平台一致）；
 *  - ENOENT 时从父目录向上找最近的已存在祖先：祖先不是目录 → ENOTDIR（不是文件夹），
 *    祖先是目录 → 说明缺失的是中间那段路径，维持 ENOENT（路径不存在）。
 *
 * 只在出错路径上做最多「目录深度」次 stat，正常路径没有额外开销。
 */
export async function normalizePathErrorCode(code: ErrnoLike, absPath: string): Promise<ErrnoLike> {
  if (code !== 'ENOENT') return code;

  let current = path.dirname(path.resolve(absPath));
  for (;;) {
    try {
      const st = await fsPromises.stat(current);
      return st.isDirectory() ? 'ENOENT' : 'ENOTDIR';
    } catch {
      // 该祖先也不存在，继续向上找
    }
    const parent = path.dirname(current);
    if (parent === current) return 'ENOENT';
    current = parent;
  }
}

/** 构造一个带指定 errno 的 fs 风格错误（把 Windows 的 ENOENT 还原成 ENOTDIR 时用） */
export function createFsError(code: string, absPath: string): FsErrnoError {
  const err = new Error(`${code}: not a directory, stat '${absPath}'`) as FsErrnoError;
  err.code = code;
  err.path = absPath;
  err.syscall = 'stat';
  return err;
}
