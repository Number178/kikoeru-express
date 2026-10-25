/**
 * 测试用随机端口的挑选工具。
 *
 * Node 的全局 fetch（undici）按 Fetch 规范拒连一批「坏端口 / bad port」，
 * 命中时**不会发起任何 TCP 连接**，直接抛 `TypeError: fetch failed`（cause: `bad port`）。
 * 而 `server.listen(0)` 拿到的动态端口完全可能落在这些端口上：
 * 本机 Windows 动态端口范围是 1024–14999，其中就有 19 个坏端口（~0.14%）。
 * 一次全量测试要随机绑定约 85 个端口，因此大约每 10 次全量会偶发一次
 * 「某个用例文件的全部 fetch 用例一起失败」，与业务代码无关。
 *
 * 所以凡是「起服务再用 fetch 访问」的测试辅助函数，都改用这里挑端口。
 */
import net from 'net';
import type { AddressInfo } from 'net';

/** Fetch 规范定义的坏端口（与 undici 的 badPorts 一致；1024–14999 已实测比对）。 */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set<number>([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isFetchBlockedPort(port: number): boolean {
  return FETCH_BLOCKED_PORTS.has(port);
}

/** 绑定一次就能拿来配合 fetch 使用的最小 Server 能力（便于测试里造假实现）。 */
export type FetchSafeListenable = Pick<net.Server, 'listen' | 'close' | 'address' | 'once' | 'off'>;

/**
 * 在 server 上监听一个「fetch 不会拒连」的随机端口；命中坏端口就关掉重绑。
 * 返回实际端口（server 保持 listening 状态）。
 */
export async function listenOnFetchSafePort(
  server: FetchSafeListenable,
  host = '127.0.0.1',
  maxAttempts = 40,
): Promise<number> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      server.once('error', onError);
      server.listen(0, host, () => {
        server.off('error', onError);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    if (!isFetchBlockedPort(port)) return port;
    await new Promise<void>((resolve, reject) => {
      server.close((err?: Error) => (err ? reject(err) : resolve()));
    });
  }
  throw new Error(`连续 ${maxAttempts} 次随机端口都落在 fetch 坏端口上，放弃绑定`);
}

/**
 * 探一个空闲且 fetch 安全的端口（立刻释放），给「稍后才真正 bind 该端口」的用例使用，
 * 例如 runServer() / main() / 独立子进程。
 */
export async function getFreeFetchSafePort(host = '127.0.0.1'): Promise<number> {
  const probe = net.createServer();
  try {
    return await listenOnFetchSafePort(probe, host);
  } finally {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
}
