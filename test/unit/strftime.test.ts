import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import strftime from '../../src/routes/utils/strftime';

function localDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

describe('strftime', () => {
  it('SQLite UTC 字符串按 UTC 解析并输出本地时间，而不是当前时间', () => {
    const input = '2026-10-01 12:34:56';
    const parsed = new Date('2026-10-01T12:34:56Z');
    assert.equal(strftime('%F %H:%M:%S', input), localDateTime(parsed));
    assert.equal(strftime('%F', input), localDate(parsed));
  });

  it('Date / ISO 字符串 / 非法值仍可处理', () => {
    const date = new Date('2026-10-01T12:34:56Z');
    assert.equal(strftime('%F %H:%M:%S', date), localDateTime(date));
    assert.equal(strftime('%F %H:%M:%S', date.toISOString()), localDateTime(date));
    assert.ok(strftime('%F %H:%M:%S', 'not-a-date').length > 0);
  });
});
