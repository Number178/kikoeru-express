/** 轮询等待条件成立，替代固定 sleep，避免 flaky。 */
export async function waitFor<T>(
  fn: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number; description?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 20000;
  const intervalMs = options.intervalMs ?? 50;
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('waitFor 超时' + (options.description ? '：' + options.description : ''));
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
