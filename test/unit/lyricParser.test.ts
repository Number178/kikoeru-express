import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseLrc, parseSrtOrVtt } from '../../src/filesystem/lyricParser';

describe('parseLrc', () => {
  it('基本解析并按时间排序', () => {
    const lrc = parseLrc('[00:01.00]B\n[00:00.50]A\n');
    assert.equal(lrc.length, 2);
    assert.equal(lrc[0].text, 'A');
    assert.equal(lrc[0].time, 500);
    assert.equal(lrc[1].time, 1000);
  });

  it('支持小时位', () => {
    const lrc = parseLrc('[01:02:03.04]X');
    assert.equal(lrc[0].time, ((1 * 3600) + (2 * 60) + 3) * 1000 + 40);
  });

  it('默认移除空歌词，isRemoveBlankLine=false 时保留', () => {
    assert.equal(parseLrc('[00:00.00]').length, 0);
    const keep = parseLrc('[00:00.00]', false);
    assert.equal(keep.length, 1);
    assert.equal(keep[0].text, '');
  });

  it('非时间行被忽略', () => {
    assert.equal(parseLrc('[ar:artist]\nplain\n[00:00.00]x').length, 1);
  });
});

describe('parseSrtOrVtt', () => {
  it('SRT：序号 + 逗号毫秒', () => {
    const srt = '1\n00:00:01,500 --> 00:00:03,000\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld\n';
    const out = parseSrtOrVtt(srt);
    assert.equal(out.length, 2);
    assert.equal(out[0].time, 1500);
    assert.equal(out[0].timeEnd, 3000);
    assert.equal(out[0].text, 'Hello');
  });

  it('VTT：WEBVTT 头 + 无小时位 + 点毫秒', () => {
    const out = parseSrtOrVtt('WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n');
    assert.equal(out.length, 1);
    assert.equal(out[0].time, 1000);
    assert.equal(out[0].timeEnd, 2000);
    assert.equal(out[0].text, 'Hi');
  });

  it('多行文本合并为换行', () => {
    const out = parseSrtOrVtt('WEBVTT\n\n00:01.000 --> 00:02.000\nline1\nline2\n');
    assert.equal(out[0].text, 'line1\nline2');
  });
});
