import cheerio from 'cheerio'; // 解析器

import axios from './axios'; // 数据请求
import { nameToUUID, hasLetter } from './utils';
import { idNumberToCode, getIdDigit, getIDTypeString } from '../filesystem/idConverter';

let asmrOneApiUrl = '';

async function updateAsmrOneApiUrl() {
  const url = `https://asmr.one/index.html`;
  try {
    const response = await (axios as any).retryGet(url, {
      retry: {},
      headers: { "cookie": 'locale=zh-cn' },
    });

    const $ = cheerio.load(response.data)

    asmrOneApiUrl = $('link[rel="preconnect"][as="fetch"]').attr('href');

    console.log('asmr one api url = ', asmrOneApiUrl);
  } catch {
    console.warn("获取ASMROne api url失败");
  }
}

async function scrapeWorkMetadataFromAsmrOne(id) {
  if (asmrOneApiUrl === '') await updateAsmrOneApiUrl();

  const rjcode = idNumberToCode(id);
  const idTypeString = getIDTypeString(id);

  // if (idTypeString !== "RJ") throw Error(`ASMR ONE can only handle RJ, ${idTypeString}, id = ${id}, typeof(id) = ${typeof(id)}`)

  const digits = getIdDigit(rjcode);
  const url = `${asmrOneApiUrl}/api/workInfo/${digits}`;
  const response = await (axios as any).retryGet(url, {
    retry: {},
    headers: { "cookie": 'locale=zh-cn' },
  });
  // const data = JSON.parse(response.data);
  const data = response.data;

  // va的UUID可能和asmrOne不同，这里做一次强制转换
  data.vas.forEach((va) => {
    va.id = nameToUUID(va.name);
  });

  data.original_work_id = id;

  return data;
}

export {
  scrapeWorkMetadataFromAsmrOne,
};

export {};
