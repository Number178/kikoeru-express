import { v5 as uuidv5 } from 'uuid';
import crypto from "crypto";

export const nameToUUID = (name: string): string => {
  const namespace =  '699d9c07-b965-4399-bafd-18a3cacf073c';
  return uuidv5(name, namespace);
};

/**
 * 判断一个字符串中是否包含字母
 * @param {String} str
 */
export const hasLetter = (str: string): boolean => {
  for (let i = 0; i < str.length; i++) {
    let asc = str.charCodeAt(i);
    if ((asc >= 65 && asc <= 90 || asc >= 97 && asc <= 122)) {
      return true;
    }
  }
  return false;
};

interface KeyAndIV {
  key: Buffer | null;
  iv: Buffer | null;
}

// 给定一个base64字符串，从中获取32字节 加密 key，和16字节初始化向量，用来加解密一些特殊数据
export function getKeyAndIV(base64String: string): KeyAndIV {
  if (!base64String) {
    return {
      key: null,
      iv: null,
    };
  }
  // Base64 编码的字符串
  // const base64String = "W3uG1FJcLmN2z0gX4Y7vQ1R8kZy9IbKjMlNqTtSxUrDwVpOmLfE=";

  // 将 Base64 字符串解码为 Buffer
  const buffer = Buffer.from(base64String, "base64");

  // 检查 Buffer 的长度是否为 48 字节
  if (buffer.length !== 48) {
      throw new Error("Base64 字符串解码后长度不为 48 字节");
  }

  // 拆分 Buffer 为密钥和 IV
  const key = buffer.slice(0, 32); // 前 32 字节为密钥
  const iv = buffer.slice(32, 48); // 后 16 字节为 IV

  // console.log("Key:", key);
  // console.log("IV:", iv);

  return {
      key,
      iv
  };
}

const cryptoKeyFlag = "cbhTTWyymp4juQYGI8YzMbtFs54HDEsCcYQ"; // 标记这个对象是一个加密对象
// 25年dlsite的api开始锁区，这个解密算法用于从第三方meta服务器上解密meta信息，
// 如果对应的json对象上有cryptoKeyFlag，则需要解密，如果没有这个flag，则直接透传，
// 只有第三方meta服务器会加上这个cryptoKeyFlag。
export function decryptDataIfNeed(encryptedObj: Record<string, unknown>, keyAndIv: KeyAndIV): Record<string, unknown> {
  if (encryptedObj[cryptoKeyFlag] && keyAndIv.key && keyAndIv.iv) { // 有 cryptoKeyFlag 表示这个数据是一个加密数据，需要解密
    const encryptData = encryptedObj[cryptoKeyFlag] as string;
    const decipher = crypto.createDecipheriv("aes-256-cbc", keyAndIv.key, keyAndIv.iv);
    let decrypted = decipher.update(encryptData, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return JSON.parse(decrypted);
  } else {
    return encryptedObj;
  }
}
