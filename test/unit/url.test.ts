import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { joinFragments, sanitizeFileNameForWindows } from '../../src/routes/utils/url';

describe('joinFragments', () => {
  it('本地 base（无协议）走 path.join，不做 URL 编码', () => {
    assert.equal(
      joinFragments('/media/stream/', 'VoiceWork', 'RJ157474', 't4 おやすみ.mp3'),
      '/media/stream/VoiceWork/RJ157474/t4 おやすみ.mp3',
    );
  });

  it('http base 走 urljoin 且每段编码', () => {
    assert.equal(
      joinFragments('https://cdn.example.com/media/stream/', 'VoiceWork', 'RJ157474', 't4 おやすみ.mp3'),
      'https://cdn.example.com/media/stream/VoiceWork/RJ157474/t4%20%E3%81%8A%E3%82%84%E3%81%99%E3%81%BF.mp3',
    );
  });

  it('base 无尾斜杠也正确', () => {
    assert.equal(joinFragments('/media/stream', 'VoiceWork', 'RJ1'), '/media/stream/VoiceWork/RJ1');
    assert.equal(joinFragments('https://x.com/media/stream', 'a', 'b'), 'https://x.com/media/stream/a/b');
  });

  it('子目录里的 / 会被拆成多段', () => {
    const got = joinFragments('https://cdn.example.com/media/stream/', 'VoiceWork', 'second/RJ290139', 'ep01/mp3', '01 a.mp3');
    assert.equal(got, 'https://cdn.example.com/media/stream/VoiceWork/second/RJ290139/ep01/mp3/01%20a.mp3');
  });
});

describe('sanitizeFileNameForWindows', () => {
  it('非 Windows 平台原样返回', () => {
    if (process.platform === 'win32') return;
    assert.equal(sanitizeFileNameForWindows('/a/b?c.mp3'), '/a/b?c.mp3');
  });

  it('Windows 平台替换非法字符', () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const result = sanitizeFileNameForWindows(path.join('dir', 'a?b"c<d>e|f#x.mp3'));
      assert.equal(path.basename(result), 'a？b“c＜d＞e｜fx.mp3');
      assert.equal(path.dirname(result), 'dir');
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });
});
