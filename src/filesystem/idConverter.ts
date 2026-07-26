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
const ID_TYPE_LIST: string[] = ["RJ", "BJ", "VJ", "CC"];
// usage ID_TYPE_NUMBER.RJ == 1
const ID_TYPE_TO_NUMBER: Record<string, number> = ID_TYPE_LIST.reduce(
  (d, e) => (d[e] = ID_TYPE_LIST.indexOf(e), d),
  {}
);
const idSplitter: number = 1e12;


function getIdType(id: number | string): string | number {
  const t: string = typeof id;
  switch (t) {
    case "string":
      return (id as string).substring(0, 2);
    case "number":
      return Math.floor((id as number) / idSplitter);
    default:
      throw new Error(`get id type failed, ${id} is unsupported type ${t}`);
  }
}

function getIdDigit(id: string): string;
function getIdDigit(id: number): number;
function getIdDigit(id: number | string): number | string {
  const t: string = typeof id;
  switch (t) {
    case "string":
      return (id as string).substring(2);
    case "number":
      return Math.floor((id as number) % idSplitter);
    default:
      throw new Error(`get id digit failed, ${id} is unsupported type ${t}`);
  }
}

function formatID(idDigit: number): string {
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
function idNumberToCode(id: number | string): string {
  const parsedId: number = parseInt(id as string);
  const idDigit: number = getIdDigit(parsedId) as number;
  const idType: string | number = getIdType(parsedId);
  const idPrefix: string = ID_TYPE_LIST[idType as number];
  return `${idPrefix}${formatID(idDigit)}`;
}
// "RJ000000001" ->                  1
// "BJ000000001" -> 1 * idSplitter + 1
// "VJ000000001" -> 2 * idSplitter + 1
function codeToIdNumber(code: string): number {
  const upcode: string = code.toUpperCase();
  const idType: string | number = getIdType(upcode);
  const digits: number = parseInt(getIdDigit(upcode) as string);
  const n: number = ID_TYPE_TO_NUMBER[idType as string] * idSplitter + digits;
  return n;
}
// "RJ000001" -> "RJ"
// 000001 -> "RJ"
// 1 * idSplitter + 1 -> "BJ"
// "BJ00000001" -> "BJ"
function getIDTypeString(idNumberOrCode: number | string): string {
  const idType: string | number = getIdType(idNumberOrCode);
  if (typeof idType === 'number') {
    return ID_TYPE_LIST[idType];
  } else {
    return idType;
  }
}

const CIRCLE_ID_TYPE_LIST: string[] = ["RG", "BG", "VG"];
// usage ID_TYPE_NUMBER.RJ == 1
const CIRCLE_ID_TYPE_TO_NUMBER: Record<string, number> = CIRCLE_ID_TYPE_LIST.reduce(
  (d, e) => (d[e] = CIRCLE_ID_TYPE_LIST.indexOf(e), d),
  {}
);
const circleIdSplitter: number = 1000 * 1000 * 1000;
// RG01105 =>       1105
// BG01105 => 1000001105 = 1105 + circleIdSplitter
function circleCodeToId(code: string): number {
  const upperCode: string = code.toUpperCase();
  for (const type of CIRCLE_ID_TYPE_LIST) {
    if (upperCode.startsWith(type)) {
      const idTypeNumber: number = CIRCLE_ID_TYPE_TO_NUMBER[type];
      return circleIdSplitter * idTypeNumber + parseInt(upperCode.replace(type, ""));
    }
  }
  throw new Error(`unknown circle code: ${code}, which is not started from ${CIRCLE_ID_TYPE_LIST}`);
}

function circleIdToCode(id: number): string {
  const idTypeNumber: number = Math.floor(id / circleIdSplitter);
  const idDigit: number = Math.floor(id) % circleIdSplitter;
  const idTypeString: string = CIRCLE_ID_TYPE_LIST[idTypeNumber];
  const idDigitString: string = `00000${idDigit}`.slice(-5);
  return `${idTypeString}${idDigitString}`;
}

function isCustomCode(code: string): boolean {
  return code.startsWith("CC");
}

function getMinCustomNumber(): number {
  return idSplitter * ID_TYPE_TO_NUMBER["CC"] + 1;
}

function getMaxCustomNumber(): number {
  return idSplitter * (ID_TYPE_TO_NUMBER["CC"] + 1) - 1;
}

function isValidWorkId(id: number): boolean {
  return getIdDigit(id) != 0;
}

export {
  formatID,
  getIdType,
  getIdDigit,
  idNumberToCode,
  codeToIdNumber,
  idSplitter,
  getIDTypeString,
  ID_TYPE_LIST,
  ID_TYPE_TO_NUMBER,
  circleCodeToId,
  circleIdToCode,
  isCustomCode,
  getMinCustomNumber,
  getMaxCustomNumber,
  isValidWorkId,
  CIRCLE_ID_TYPE_LIST,
  CIRCLE_ID_TYPE_TO_NUMBER,
  circleIdSplitter,
};