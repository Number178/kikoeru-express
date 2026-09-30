/** 基于 Node 原生 fetch 的极简 HTTP 封装（无需 supertest）。 */
export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
  body: unknown;
}

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

async function readResponse(res: Response): Promise<HttpResponse> {
  const text = await res.text();
  let body: unknown = text;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, headers: res.headers, text, body };
}

export async function request(url: string, init?: FetchInit): Promise<HttpResponse> {
  const res = await fetch(url, init);
  return readResponse(res);
}

export function getJson(url: string, init?: FetchInit): Promise<HttpResponse> {
  return request(url, { ...(init || {}), method: 'GET' });
}

export function postJson(url: string, init?: FetchInit): Promise<HttpResponse> {
  return request(url, { ...(init || {}), method: 'POST' });
}

/** 发 JSON body 的任意方法（PUT/DELETE 等） */
export function jsonRequest(url: string, method: string, body?: unknown): Promise<HttpResponse> {
  return request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** 下载二进制并返回 Buffer（如 KWAV / m4a） */
export async function getBinary(url: string, init?: FetchInit): Promise<{ status: number; headers: Headers; buffer: Buffer }> {
  const res = await fetch(url, { ...(init || {}), method: 'GET' });
  const ab = await res.arrayBuffer();
  return { status: res.status, headers: res.headers, buffer: Buffer.from(ab) };
}
