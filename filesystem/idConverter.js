/**
 * 格式化 id，适配 8 位、6 位 id，转换成带有RJ前缀的番号
 * 为了兼容BJ等其他形式的作品番号，规定：
 * 1. 保留整数末尾的12位十进制用于番号的数字部分，比如RJ01234567中的1234567，称为id数字
 * 2. 高于12位十进制的部分，存储番号类型，用来指代RJ、BJ或者其他，称为id类型
 * 3. RJ的id类型为0，向前兼容
 * 4. BJ的id类型为1
 * @param {number} id
 * @return {string}
 */
const ID_TYPE_LIST = ["RJ", "BJ", "VJ", "CC"];
// usage ID_TYPE_NUMBER.RJ == 1
const ID_TYPE_TO_NUMBER = ID_TYPE_LIST.reduce((d, e) => (d[e] = ID_TYPE_LIST.indexOf(e), d), {})
console.log("ID_TYPE_LIST = ", ID_TYPE_LIST)
console.log("ID_TYPE_TO_NUMBER = ", ID_TYPE_TO_NUMBER)
const idSplitter = 1e12
function getIdType(id) {
  const t = typeof(id);
  switch (t) {
    case "string": return id.substring(0, 2);
    case "number": return Math.floor(id / idSplitter);
    default: throw Error(`get id type failed, ${id} is unsupported type ${t}`)
  }
}
function getIdDigit(id) {
  const t = typeof(id);
  switch (t) {
    case "string": return id.substring(2);
    case "number": return Math.floor(id % idSplitter);
    default: throw Error(`get id digit failed, ${id} is unsupported type ${t}`)
  }
}
function formatID(idDigit) {
  if (idDigit >= 1000000) {
    // 大于 7 位数，则补全为 8 位
    return `0${idDigit}`.slice(-8);
  } else {
    // 否则补全为 6 位
    return `000000${idDigit}`.slice(-6);
  }
}
// 1 -> "RJ000001"
// 1000000 -> "RJ01000000"
// 1 * idSplitter + 1 -> "BJ000001"
// 1 * idSplitter + 1000000 -> "BJ01000000"
// 2 * idSplitter + 1 -> "VJ000001"
// 2 * idSplitter + 1000000 -> "VJ01000000"
function idNumberToCode(id) {
  id = parseInt(id);
  const idDigit = getIdDigit(id);
  const idType = getIdType(id);
  const idPrefix = ID_TYPE_LIST[idType];
  return `${idPrefix}${formatID(idDigit)}`;
}
// "RJ000000001" ->                  1
// "BJ000000001" -> 1 * idSplitter + 1
// "VJ000000001" -> 2 * idSplitter + 1
function codeToIdNumber(code) {
  const upcode = code.toUpperCase();
  const idType = getIdType(upcode);
  const digits = parseInt(getIdDigit(upcode));
  const n = ID_TYPE_TO_NUMBER[idType] * idSplitter + digits;
  return n
}
// "RJ000001" -> "RJ"
// 000001 -> "RJ"
// 1 * idSplitter + 1 -> "BJ"
// "BJ00000001" -> "BJ"
function getIDTypeString(idNumberOrCode) {
  const idType = getIdType(idNumberOrCode);
  const t = typeof(idType);
  if (t === 'number') {
    return ID_TYPE_LIST[idType];
  } else {
    return idType;
  }
}


const CIRCLE_ID_TYPE_LIST = ["RG", "BG", "VG"];
// usage ID_TYPE_NUMBER.RJ == 1
const CIRCLE_ID_TYPE_TO_NUMBER = CIRCLE_ID_TYPE_LIST.reduce((d, e) => (d[e] = CIRCLE_ID_TYPE_LIST.indexOf(e), d), {})
const circleIdSplitter = 1000 * 1000 * 1000
// RG01105 =>       1105
// BG01105 => 1000001105 = 1105 + circleIdSplitter
function circleCodeToId(code) {
  const upperCode = code.toUpperCase();
  for (const type of CIRCLE_ID_TYPE_LIST) {
    if (upperCode.startsWith(type)) {
      const idTypeNumber = CIRCLE_ID_TYPE_TO_NUMBER[type];
      return circleIdSplitter * idTypeNumber + parseInt(upperCode.replace(type, ""));
    }
  }
  throw new Error(`unknown circle code: ${code}, which is not started from ${CIRCLE_ID_TYPE_LIST}`);
}
function circleIdToCode(id) {
  const idTypeNumber = Math.floor(id / circleIdSplitter);
  const idDigit = Math.floor(id) % circleIdSplitter;
  const idTypeString = CIRCLE_ID_TYPE_LIST[idTypeNumber];
  const idDigitString = `00000${idDigit}`.slice(-5);
  return `${idTypeString}${idDigitString}`;
}

function isCustomCode(code) {
  return code.startsWith("CC");
}

function getMinCustomNumber() {
  return idSplitter * ID_TYPE_TO_NUMBER["CC"] + 1;
}

function getMaxCustomNumber() {
  return idSplitter * (ID_TYPE_TO_NUMBER["CC"] + 1) - 1;
}

function isValidWorkId(id) {
  return getIdDigit(id) != 0;
}

module.exports = {
  formatID,
  getIdType,
  getIdDigit,
  idNumberToCode,
  codeToIdNumber,
  idSplitter,
  getIDTypeString,
  ID_TYPE_LIST,

  circleCodeToId,
  circleIdToCode,

  isCustomCode,
  getMinCustomNumber,
  getMaxCustomNumber,
  isValidWorkId,
}