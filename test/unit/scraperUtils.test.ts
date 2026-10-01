/** scraper/utils：nameToUUID / hasLetter / getKeyAndIV / decryptDataIfNeed。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { nameToUUID, hasLetter, getKeyAndIV, decryptDataIfNeed } from '../../src/scraper/utils';

const CRYPTO_KEY_FLAG = 'cbhTTWyymp4juQYGI8YzMbtFs54HDEsCcYQ'; // 与 src/scraper/utils.ts 保持一致

describe('scraper utils', () => {
  it('nameToUUID 稳定且符合 uuid 格式', () => {
    assert.equal(nameToUUID('かの仔'), nameToUUID('かの仔'));
    assert.notEqual(nameToUUID('a'), nameToUUID('b'));
    assert.match(nameToUUID('x'), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('hasLetter 判断是否含字母', () => {
    assert.equal(hasLetter('abc'), true);
    assert.equal(hasLetter('a1'), true);
    assert.equal(hasLetter('123'), false);
    assert.equal(hasLetter(''), false);
  });

  it('getKeyAndIV：空字符串返回空 key/iv', () => {
    assert.deepEqual(getKeyAndIV(''), { key: null, iv: null });
  });

  it('getKeyAndIV：合法 48 字节 base64 拆出 32 字节 key + 16 字节 iv', () => {
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(16);
    const base64 = Buffer.concat([key, iv]).toString('base64');
    const result = getKeyAndIV(base64);
    assert.equal(result.key?.length, 32);
    assert.equal(result.iv?.length, 16);
    assert.deepEqual(result.key, key);
    assert.deepEqual(result.iv, iv);
  });

  it('getKeyAndIV：长度不足 48 字节抛错', () => {
    assert.throws(() => getKeyAndIV(Buffer.from('short').toString('base64')), /长度不为 48 字节/);
  });

  it('decryptDataIfNeed：无 key/iv 或非加密对象时原样返回', () => {
    const plain = { a: 1 };
    assert.equal(decryptDataIfNeed(plain, { key: null, iv: null }), plain);
    assert.equal(decryptDataIfNeed(plain, { key: crypto.randomBytes(32), iv: crypto.randomBytes(16) }), plain);
  });

  it('decryptDataIfNeed：带 flag 时解密并 JSON.parse', () => {
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(16);
    const payload = { title: 'hello', n: 42 };
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    const hex = cipher.update(JSON.stringify(payload), 'utf8', 'hex') + cipher.final('hex');
    const result = decryptDataIfNeed({ [CRYPTO_KEY_FLAG]: hex }, { key, iv });
    assert.deepEqual(result, payload);
  });
});
