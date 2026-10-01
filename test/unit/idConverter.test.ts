import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ID_TYPE_TO_NUMBER,
  idSplitter,
  getIdType,
  getIdDigit,
  formatID,
  idNumberToCode,
  codeToIdNumber,
  getIDTypeString,
  isCustomCode,
  getMinCustomNumber,
  getMaxCustomNumber,
  isValidWorkId,
  circleCodeToId,
  circleIdToCode,
} from '../../src/filesystem/idConverter';

describe('idConverter', () => {
  it('formatID 6 位 / 8 位', () => {
    assert.equal(formatID(1), '000001');
    assert.equal(formatID(999999), '999999');
    assert.equal(formatID(1000000), '01000000');
    assert.equal(formatID(12345678), '12345678');
  });

  it('idNumberToCode / codeToIdNumber 往返（RJ/BJ/VJ/CC）', () => {
    const ids = [1, 999999, 1000000, idSplitter + 1, 2 * idSplitter + 123, 3 * idSplitter + 5];
    for (const id of ids) {
      const code = idNumberToCode(id);
      assert.equal(codeToIdNumber(code), id, 'roundtrip ' + code);
    }
  });

  it('编号前缀与类型', () => {
    assert.equal(idNumberToCode(1), 'RJ000001');
    assert.equal(idNumberToCode(idSplitter + 1), 'BJ000001');
    assert.equal(idNumberToCode(2 * idSplitter + 1), 'VJ000001');
    assert.equal(getIDTypeString(1), 'RJ');
    assert.equal(getIDTypeString(idSplitter + 1), 'BJ');
    assert.equal(getIDTypeString('BJ000001'), 'BJ');
    assert.equal(isCustomCode('CC000001'), true);
    assert.equal(isCustomCode('RJ000001'), false);
  });

  it('getIdType 非法类型抛错', () => {
    assert.throws(() => getIdType({} as unknown as string));
  });

  it('getIdDigit / isValidWorkId / 自定义编号范围', () => {
    assert.equal(getIdDigit(idSplitter + 5), 5);
    assert.equal(isValidWorkId(1), true);
    assert.equal(isValidWorkId(idSplitter), false);
    assert.ok(getMinCustomNumber() < getMaxCustomNumber());
    assert.equal(ID_TYPE_TO_NUMBER.CC, 3);
  });

  it('circle code 往返与非法输入', () => {
    assert.equal(circleCodeToId('RG01105'), 1105);
    assert.equal(circleCodeToId('BG01105'), 1000 * 1000 * 1000 + 1105);
    assert.equal(circleIdToCode(1105), 'RG01105');
    assert.equal(circleIdToCode(1000 * 1000 * 1000 + 1105), 'BG01105');
    assert.throws(() => circleCodeToId('XX00001'));
  });
});
