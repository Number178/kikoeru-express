/** 符号链接创建的跨平台封装。 */
import fs from 'fs';

/**
 * 尽力创建符号链接，返回是否成功。
 *
 * Windows 上创建符号链接需要管理员权限或「开发者模式」，普通账户会得到 EPERM；
 * 目录链接则可以用 junction（`type: 'junction'`）在无权限时创建。调用方据此决定
 * 是否跳过依赖符号链接的断言，避免整套测试在 Windows 上失败。
 * （POSIX 会忽略 type 参数，仍是普通符号链接。）
 */
export function trySymlink(target: string, linkPath: string, type?: 'file' | 'dir' | 'junction'): boolean {
  try {
    if (type) fs.symlinkSync(target, linkPath, type);
    else fs.symlinkSync(target, linkPath);
    return true;
  } catch {
    return false;
  }
}
