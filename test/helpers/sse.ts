/** 读取 text/event-stream，收集 data: 事件，直到 until() 成立或流结束。 */
export interface SseEvent {
  raw: string;
  data: unknown;
}

export async function collectSse(
  url: string,
  options: { timeoutMs?: number; until?: (events: SseEvent[]) => boolean } = {},
): Promise<SseEvent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30000);
  const events: SseEvent[] = [];
  try {
    const res = await fetch(url, { headers: { accept: 'text/event-stream' }, signal: controller.signal });
    if (!res.body) throw new Error('SSE 响应没有 body');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const chunk = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            let data: unknown = raw;
            try {
              data = JSON.parse(raw);
            } catch {
              data = raw;
            }
            events.push({ raw, data });
          }
        }
        if (options.until && options.until(events)) return events;
        sep = buffer.indexOf('\n\n');
      }
    }
    return events;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function eventStates(events: SseEvent[]): string[] {
  return events
    .map((e) => (e.data && typeof e.data === 'object' ? (e.data as { state?: unknown }).state : undefined))
    .filter((s): s is string => typeof s === 'string');
}
