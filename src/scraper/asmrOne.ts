import cheerio from 'cheerio'; // 解析器
import { retryGet } from './axios';
import { nameToUUID } from './utils';
import { idNumberToCode, getIdDigitFromString } from '../filesystem/idConverter';

let asmrOneApiUrl = '';

async function updateAsmrOneApiUrl(): Promise<void> {
  const url = `https://asmr.one/index.html`;
  try {
    const response = await retryGet(url, {
      retry: {},
      headers: { "cookie": 'locale=zh-cn' },
    });

    const $ = cheerio.load(response.data as string);

    asmrOneApiUrl = $('link[rel="preconnect"][as="fetch"]').attr('href');

    console.log('asmr one api url = ', asmrOneApiUrl);
  } catch {
    console.warn("获取ASMROne api url失败");
  }
}

async function scrapeWorkMetadataFromAsmrOne(id: number): Promise<Record<string, unknown>> {
  if (asmrOneApiUrl === '') await updateAsmrOneApiUrl();

  const rjcode = idNumberToCode(id);

  // if (idTypeString !== "RJ") throw Error(`ASMR ONE can only handle RJ, ${idTypeString}, id = ${id}, typeof(id) = ${typeof(id)}`)

  const digits = getIdDigitFromString(rjcode);
  const url = `${asmrOneApiUrl}/api/workInfo/${digits}`;
  const response = await retryGet(url, {
    retry: {},
    headers: { "cookie": 'locale=zh-cn' },
  });
  // const data = JSON.parse(response.data);
  const data = response.data as Record<string, unknown>;

  // va的UUID可能和asmrOne不同，这里做一次强制转换
  (data.vas as Array<{ id: string; name: string }>).forEach((va) => {
    va.id = nameToUUID(va.name);
  });

  data.original_work_id = id;

  return data;
}

export {
  scrapeWorkMetadataFromAsmrOne,
};
