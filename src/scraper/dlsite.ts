import cheerio from 'cheerio'; // 解析器

import { retryGet } from './axios';
import { nameToUUID, decryptDataIfNeed, getKeyAndIV } from './utils';
import { scrapeWorkMetadataFromHVDB } from './hvdb';
import { idNumberToCode, getIDTypeString, codeToIdNumber, circleCodeToId, CIRCLE_ID_TYPE_LIST } from '../filesystem/idConverter';
import { config } from '../config';

const globalKeyAndIv = getKeyAndIV(config.metaCryptoKey);

interface LocalKeyAttrib {
  AGE_RATINGS: string;
  VA: string;
  GENRE: string;
  RELEASE: string;
  SERIES: string;
  COOKIE_LOCALE: string;
}

// 获取本地话的网页抓取关键词
// language 标签语言，'ja-jp', 'zh-tw' or 'zh-cn'，默认'zh-cn'
function getLocalKeyText(language: string): LocalKeyAttrib {
  let AGE_RATINGS, VA, GENRE, RELEASE, SERIES, COOKIE_LOCALE;
  switch(language) {
    case 'ja-jp':
      COOKIE_LOCALE = 'locale=ja-jp';
      AGE_RATINGS = '年齢指定';
      GENRE = 'ジャンル';
      VA = '声優';
      RELEASE = '販売日';
      SERIES = 'シリーズ名';
      break;
    case 'zh-tw':
      COOKIE_LOCALE = 'locale=zh-tw';
      AGE_RATINGS = '年齡指定';
      GENRE = '分類';
      VA = '聲優';
      RELEASE = '販賣日';
      SERIES = '系列名';
      break;
    default:
      COOKIE_LOCALE = 'locale=zh-cn';
      AGE_RATINGS = '年龄指定';
      GENRE = '分类';
      VA = '声优';
      RELEASE = '贩卖日';
      SERIES = '系列名';
  }
  return {
    AGE_RATINGS, VA, GENRE, RELEASE, SERIES, COOKIE_LOCALE,
  };
}


const translationLangToLocaleLangMap = new Map([
  [`CHI_HANS`, `zh-cn`],
  [`CHI_HANT`, `zh-tw`],
]);
// 将dlsite translation_info中记录的翻译目标语言，转换成locale 标签语言
// 如果无法转换，则返回defaultLang
function translationLangToLocaleLang(transLang: string, defaultLang: string) {
  return translationLangToLocaleLangMap.get(transLang) || defaultLang;
}

interface DLSiteWorkData {
  title: string;
  tags: { id: number; name: string }[];
  vas: { id: string; name: string }[];
  circle: { id: number; name: string } | Record<string, unknown>;
  nsfw: boolean;
  release: string;
  series?: { id: number; name: string };
  id?: number;
}

/** Raw DLsite JSON API product data */
interface DLSiteApiProduct {
  product_name: string;
  maker_id: string;
  maker_name: string;
  age_category: number;
  regist_date?: string;
  update_date?: string;
  genres: Array<{ id: number; name: string }>;
  creaters: {
    voice_by?: Array<{ name: string }>;
  };
}

/** Raw DLsite JSON API response (first element) */
type DLSiteApiResponse = DLSiteApiProduct & Record<string, unknown>;

// htmlText full dlsite html text
// localeKeyTexts local info returned from getLocalKeyText(...)
function scrapeDlsiteHtml(htmlText: string, localeKeyTexts: LocalKeyAttrib): DLSiteWorkData {
  const work: DLSiteWorkData = {
    title: '',
    tags: [],
    vas: [],
    circle: {},
    nsfw: false,
    release: '',
    series: undefined,
  };

  // 转换成 jQuery 对象
  const $ = cheerio.load(htmlText);

  // 标题
  work.title = $('meta[property="og:title"]').attr('content');
  // fallback
  if (work.title === undefined) {
    work.title = $(`a[href=""] span`).text();
  }
  
  // 'xxxxx [circle_name] | DLsite' => 'xxxxx'
  const titlePattern = / \[.+\] \| DLsite$/;
  work.title = work.title.replace(titlePattern, '');

  // 社团
  const circleElement = $('span[class="maker_name"]').children('a');
  const circleUrl = circleElement.attr('href');
  const circleCode = RegExp(`(${CIRCLE_ID_TYPE_LIST.join('|')})\\d+`).exec(circleUrl)[0];
  const circleName = circleElement.text();
  work.circle = (circleUrl && circleName)
    ? { id: circleCodeToId(circleCode), name: circleName }
    : {};

  const workOutline = $('#work_outline');
  // NSFW
  const R18 = workOutline.children('tbody').children('tr').children('th')
    .filter(function() {
      return $(this).text() === localeKeyTexts.AGE_RATINGS;
    }).parent().children('td').find('span:first').text();
  work.nsfw = R18 === '18禁';

  // 贩卖日 (YYYY-MM-DD)
  const release = workOutline.children('tbody').children('tr').children('th')
    .filter(function() {
      return $(this).text() === localeKeyTexts.RELEASE;
    }).parent().children('td').text().replace(/[^0-9]/ig,'');
  work.release = (release.length >= 8)
    ? `${release.slice(0, 4)}-${release.slice(4, 6)}-${release.slice(6, 8)}`
    : '';

  // 系列
  const seriesElement = workOutline.children('tbody').children('tr').children('th')
    .filter(function() {
      return $(this).text() === localeKeyTexts.SERIES;
    }).parent().children('td').children('a');
  if (seriesElement.length) {
    const seriesUrl = seriesElement.attr('href');
    if (seriesUrl.match(/SRI(\d{10})/)) {
      work.series = {
        id: parseInt(seriesUrl.match(/SRI(\d{10})/)[1]),
        name: seriesElement.text()
      };
    }
  }
  
  // 标签
  workOutline.children('tbody').children('tr').children('th')
  .filter(function() {
    return $(this).text() === localeKeyTexts.GENRE;
  }).parent().children('td').children('div').children('a').each(function() {
    const tagUrl = $(this).attr('href');
    const tagName = $(this).text();
    if (tagUrl.match(/genre\/(\d{3})/)) {
      work.tags.push({
        id: parseInt(tagUrl.match(/genre\/(\d{3})/)[1]),
        name: tagName
      });
    }
  });
  
  // 声优
  workOutline.children('tbody').children('tr').children('th')
  .filter(function() {
    return $(this).text() === localeKeyTexts.VA;
  }).parent().children('td').children('a').each(function() {
    const vaName = $(this).text().trim();
    work.vas.push({
      id: nameToUUID(vaName),
      name: vaName
    });
  });

  return work;
}

// jsonObj, a parsed json object directly responed from dlsite json api
function scrapeDlsiteJsonObject(jsonObj: unknown): DLSiteWorkData {
  const work: DLSiteWorkData = {
    title: '',
    tags: [],
    vas: [],
    circle: {},
    nsfw: false,
    release: '',
    series: undefined,
  };
  // console.warn("------------------------------------------------------------------")
  // console.log(jsonObj)
  // console.warn("------------------------------------------------------------------")
  const data = (jsonObj as unknown as DLSiteApiResponse[])[0];

  // 标题
  work.title = data.product_name;

  // 'xxxxx [circle_name] | DLsite' => 'xxxxx'
  const titlePattern = / \[.+\] \| DLsite$/;
  work.title = work.title.replace(titlePattern, '');

  console.log(" circle id string raw = ", data.maker_id);

  // 社团
  work.circle = {
    id: circleCodeToId(data.maker_id),
    name: data.maker_name
  };

  // NSFW
  work.nsfw = data.age_category == 3; // 3 for adult, 1 for all 全年龄, 2 for R15

  // 贩卖日 (YYYY-MM-DD)
  const releaseResult = /\d{4}-\d{2}-\d{2}/.exec(data.regist_date || data.update_date || "1970-01-01");
  work.release = releaseResult[0];

  // 忽略系列，外面都没有用这个，有些作品也根本没有系列

  // 标签
  work.tags = data.genres.map((v: { id: number; name: string }) => ({
    id: v.id,
    name: v.name
  }));

  // 声优
  if (data.creaters.hasOwnProperty("voice_by")) {
    work.vas = data.creaters.voice_by.map((v: { name: string }) => ({
      id: nameToUUID(v.name),
      name: v.name
    }));
  }
  return work;
}

/**
 * Scrapes static work metadata from public DLsite page HTML.
 * @param {number} id Work id.
 * @param {String} language 标签语言，'ja-jp', 'zh-tw' or 'zh-cn'，默认'zh-cn'
 * @param {String} scrapeType 抓取方式，‘html', 'json'
 * @param {String} staticUrlPrefix scrapeType为json类型时，发送get请求的url目标
 */
const defaultNVA = { id: nameToUUID("N/A"), name: "N/A" }; // 默认没有声优的情况下，也必须插入这一个N/A声优信息
async function scrapeStaticWorkMetadataFromDLsite(id: number, language: string, scrapeType: string, staticUrlPrefix: string) {
  const rjcode = idNumberToCode(id);
  const localeKeyTexts = getLocalKeyText(language);
  let work = null, url = "";

  try {
    if (scrapeType === 'html') {
      url = `https://www.dlsite.com/maniax/work/=/product_id/${rjcode}.html`;
      const response = await retryGet(url, {
        retry: {},
        headers: { "cookie": localeKeyTexts.COOKIE_LOCALE } // 自定义请求头
      });
      const data = response.data;
      work = scrapeDlsiteHtml(data, localeKeyTexts);
    } else if (scrapeType === 'json') {
      url = `${staticUrlPrefix}${rjcode}`;
      const response = await retryGet(url, {
        retry: {},
        headers: { "cookie": `locale=${language}` } // 自定义请求头
      });
      response.data = decryptDataIfNeed(response.data, globalKeyAndIv); // 解密或透传
      const jsonObj = response.data;
      work = scrapeDlsiteJsonObject(jsonObj);
    }
  } catch(error) {
    if (error.response) {
      // 请求已发出，但服务器响应的状态码不在 2xx 范围内
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Couldn't request work page HTML (${url}), received: ${error.response.status}.`);
    } else {
      throw error;
    }
  }

  work.id = id; // 记录id

  // // 如果既没有标签、也没有声优信息，则直接判定为抓取失败
  // if (work.tags.length === 0 && work.vas.length === 0) {
  //   throw new Error('Couldn\'t parse data from DLsite work page.');
  // }

  // 有声优信息的话就可以直接返回了
  if (work.vas.length > 0) return work;

  // 没有声优信息的情况下的补足措施
  const idTypeString = getIDTypeString(rjcode);
  // 仅当作品是RJ的情况下，才去hvdb查找声优信息，因为hvdb上只有RJ的声优信息
  if (idTypeString === "RJ") { 
    // 从 DLsite 抓不到声优信息时, 从 HVDB 抓取声优信息
    // 如果有任何错误则直接让异常向上抛
    try {
      const metadata = await scrapeWorkMetadataFromHVDB(id);
      work.vas = metadata.vas;
    } catch (e) {
      console.log(`[${rjcode}] HVDB scrape voice actor failed, assume it do not have VA at all, error:`, e);
    }
  }

  // 还是没有声优信息的话，强制默认加上一个N/A，避免数据库插入失败
  if (work.vas.length === 0) {
    work.vas.push(defaultNVA);
  }

  return work;
}

/**
 * Requests dynamic work metadata from public DLsite API.
 * @param {number} id Work id.
 */
async function scrapeDynamicWorkMetadataFromDLsite(id: number, dynamicUrlPrefix: string, staticUrlPrefix: string) {
  const rjcode = idNumberToCode(id);
  // const url = `https://www.dlsite.com/maniax-touch/product/info/ajax?product_id=${rjcode}`;
  const url = `${dynamicUrlPrefix}${rjcode}`;

  try {
    const response = await retryGet(url, { retry: {} });
    response.data = decryptDataIfNeed(response.data, globalKeyAndIv); // 解密或透传
    let data = response.data[`${rjcode}`];
    if (data === undefined) {
      console.log(`[${rjcode}] 无法获取到动态元数据，尝试读取parent作品数据`);
      // 注意这里的jsonApiUrl是获取静态元数据的url，和上面的不一样
      const jsonApiUrl = `${staticUrlPrefix}${rjcode}`;
      try {
        const response = await retryGet(jsonApiUrl, { retry: {}});
        response.data = decryptDataIfNeed(response.data, globalKeyAndIv); // 解密或透传
        const parentWorkno = response.data[0]?.translation_info?.parent_workno;
        console.log(`[${rjcode}] parent作品为${parentWorkno}`);
        if (parentWorkno) {
          console.log(`[${rjcode}] 读取parent作品动态元数据: ${parentWorkno}`);
          const url = `${dynamicUrlPrefix}${parentWorkno}`;
          const response = await retryGet(url, { retry: {} });
          response.data = decryptDataIfNeed(response.data, globalKeyAndIv); // 解密或透传
          // 将数据替换到顶层的data中
          data = response.data[parentWorkno];
          if (data === undefined) {
            console.log(`[${rjcode}] 读取parent作品动态元数据失败`);
          }
        }
      } catch(err) {
        console.error(err);
        console.log(`[${rjcode}] 尝试通过parent作品获取动态元数据失败`);
      }
    }

    // 修复翻译作品 ID+1 无法获取评分数据的bug，应该是dlsite的某些特性，翻译作品的id还有一个id+1的番号，意义不明
    // 这个id+1的番号的动态信息没有rate_average_2dp信息，这里尝试从父作品获取
    if (data && !data.rate_average_2dp && data.translation_info && data.translation_info.parent_workno) {
      const parentWorkno = data.translation_info.parent_workno;
      const url = `${dynamicUrlPrefix}${parentWorkno}`;
      const response = await retryGet(url, { retry: {} });
      response.data = decryptDataIfNeed(response.data, globalKeyAndIv); // 解密或透传
      data.rate_average_2dp = response.data[parentWorkno].rate_average_2dp || 0.0;
    }

    const work: {
      dl_count: string;
      rate_average_2dp: number;
      rate_count: number;
      rate_count_detail: unknown;
      review_count: unknown;
      price: unknown;
      rank: unknown;
      translation_lang: string | null;
      original_work_id: number;
    } = {
      dl_count: data.dl_count ? data.dl_count : "0", // 售出数
      rate_average_2dp: data.rate_average_2dp ? data.rate_average_2dp : 0.0, // 平均评价
      rate_count: data.rate_count ? data.rate_count : 0, // 评价数量
      rate_count_detail: data.rate_count_detail, // 评价分布明细
      review_count: data.review_count, // 评论数量
      price: data.price, // 价格
      rank: undefined,
      translation_lang: null,
      original_work_id: null,
    };

    // 尝试获取翻译关联作品信息
    const translation_info = await scrapeTranslationInfoFromDLsite(id, staticUrlPrefix);
    Object.assign(work, translation_info);

    if (data.rank.length) {
      work.rank = data.rank; // 成绩
    }
    console.log(`[${rjcode}] 成功从 ${dynamicUrlPrefix} 抓取Dynamic元数据...`);
    return work;
  } catch (error) {
    if (error.response) {
      // 请求已发出，但服务器响应的状态码不在 2xx 范围内
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Couldn't request work page HTML (${url}), received: ${error.response.status}.`);
    } else {
      throw error;
    }
  }
}

/**
 * 获取作品对应的原始作品，适用于翻译类作品，查找指向原始作品的id，如果没有原始作品，则返回自身作为原始作品
 * @param {number} id 
 */
async function scrapeTranslationInfoFromDLsite(id: number, staticUrlPrefix: string) {
  const rjcode = idNumberToCode(id);
  const work: { original_work_id: number; translation_lang: string | null } = { original_work_id: id, translation_lang: null };
  // const jsonApiUrl = `https://www.dlsite.com/maniax/api/=/product.json?workno=${rjcode}`;
  const jsonApiUrl = `${staticUrlPrefix}${rjcode}`;

  try {
    const response = await retryGet(jsonApiUrl, { retry: {}});
    response.data = decryptDataIfNeed(response.data, globalKeyAndIv);

    const info = response.data[0];
    if (info.translation_info.is_original) {
      return work;
    }

    const original_workno = response.data[0].translation_info.original_workno;
    work.original_work_id = codeToIdNumber(original_workno);
    work.translation_lang = info.translation_info.lang;
    return work;
  } catch {
    console.error(`从 ${staticUrlPrefix} 获取原始作品id失败`);
  }

  return work;
}

/**
 * Scrapes work metadata from public DLsite page HTML.
 * @param {number} id Work id.
 * @param {String} language 标签语言，'ja-jp', 'zh-tw' or 'zh-cn'，默认'zh-cn'
 * @param {String} scrapeType 抓取方式，‘html', 'json'
 * @param {String} dynamicUrlPrefix 抓取方式为'json'时，发送json请求获取动态meta信息的url prefix
 * @param {String} staticUrlPrefix 抓取方式'json'时，发送json请求获取京台meta信息的url prefix
 */
async function scrapeWorkMetadataFromDLsite(id: number, language: string, scrapeType: string, dynamicUrlPrefix: string, staticUrlPrefix: string) {

  const dynamicData = await scrapeDynamicWorkMetadataFromDLsite(id, dynamicUrlPrefix, staticUrlPrefix);

  // 解决翻译作品标题名字与language不符的问题：https://github.com/Number178/kikoeru-express/pull/26
  const betterLocaleLangForTitle = translationLangToLocaleLang(dynamicData.translation_lang, language);
  const staticData = await scrapeStaticWorkMetadataFromDLsite(id, betterLocaleLangForTitle, scrapeType, staticUrlPrefix);

  // 检查work id和original_work_id是否一致
  // 如果不一致，需要调整circle id/name，因为 翻译作品的circle是翻译人员的，
  // 需要修改成原始社团的
  if (staticData.id != dynamicData.original_work_id) {
    const originalStaticData = await scrapeStaticWorkMetadataFromDLsite(dynamicData.original_work_id, betterLocaleLangForTitle, scrapeType, staticUrlPrefix);
    staticData.circle = originalStaticData.circle;
  }

  const work = Object.assign({}, staticData, dynamicData);
  return work;
};

/**
 * Scrapes the source cover work id which holds the cover image, 
 * since some translated work(id_translated) in dlsite do not has its own cover, 
 * but share the cover from original cover work(id_source).
 * @param {number} rjcode Work id.
 * @param {String} language 标签语言，'ja-jp', 'zh-tw' or 'zh-cn'，默认'zh-cn'
 */
async function scrapeCoverIdForTranslatedWorkFromDLsite(rjcode: string, language: string, staticUrlPrefixList: string[]) {
  // const url = `https://www.dlsite.com/maniax/work/=/product_id/${rjcode}.html`;
  // try {
  //   const response = await retryGet(url, {
  //     retry: {},
  //     headers: { "cookie": `locale=${language}` } // 自定义请求头
  //   });
  //   const data = response.data;
  //   // 转换成 jQuery 对象
  //   const $ = cheerio.load(data);

  //   // 所有关联的作品id，包括日文、各种语种翻译的作品id
  //   const linked_id_list = $('.work_edition_linklist.type_trans a.work_edition_linklist_item').get()
  //     .map(l => l.attribs['href'])
  //     .filter(h => typeof h === 'string')
  //     .map(h => /((RJ|BJ|VJ)\d{6,8})/.exec(h))
  //     .filter(r => r != null && r.length >= 2)
  //     .map(r =>r[1]);
    
  //   let isNoImgMain = false;

  //   // 当前页面中使用到的一些图像链接id，用来判断当前作品的cover究竟来自哪一个作品
  //   const possible_image_id_list = $('img').get()
  //     .map(e => e.attribs['srcset'])
  //     .filter(h => typeof h === 'string')
  //     .map(h => {
  //       // 检查一下有没有 不包含图像的链接，一般srcset都是作品封面图，
  //       // 但是dlsite有些作品没有图片，比如RJ166657
  //       if (h.includes('no_img_main')) {
  //         isNoImgMain = true;
  //       }
  //       return /((RJ|BJ|VJ)\d{6,8})[_\w\.]+$/.exec(h);
  //     })
  //     .filter(r => r != null && r.length >= 2)
  //     .map(r => r[1])

  //   console.log("linked:", linked_id_list)
  //   console.log("possible:", possible_image_id_list)

  //   const hit_id_list = linked_id_list.filter(id => possible_image_id_list.includes(id));

  //   const result = {
  //     coverFromCode: hit_id_list.length > 0 ? hit_id_list[0] : rjcode,
  //     isNoImgMain,
  //   }
  //   return result;
  // } catch(error) {
  //   if (error.response && error.response.status === 404) {
  //     console.log("尝试获取作品封面id失败，可能作品已经下架")
  //     // 后面尝试重新获取original_workno
  //   } else {
  //     // 请求已发出，但服务器响应的状态码不在 2xx 范围内
  //     console.error(`Couldn't request work page HTML (${url}), received: ${error}.`);
  //   }
  // }

  // 获取到404回应，尝试读取作品的original_workno
  try {

    for (const staticUrlPrefix of staticUrlPrefixList) {
      // const jsonApiUrl = `https://www.dlsite.com/maniax/api/=/product.json?workno=${rjcode}`;
      const jsonApiUrl = `${staticUrlPrefix}${rjcode}`;
      const response = await retryGet(jsonApiUrl, { retry: {} });
      response.data = decryptDataIfNeed(response.data, globalKeyAndIv);

      const original_workno = response.data[0]?.translation_info?.original_workno;
      if (original_workno) {
        console.log(`[${rjcode}] original_workno作品为${original_workno}, 尝试从该作品获取封面`);
        return {
          coverFromCode: original_workno,
          isNoImgMain: false,
        };
      }
    }
  } catch (err) {
    console.log("尝试获取作品的original＿workno失败", err);
  }

  console.log("尝试获取作品封面id失败，仍然以原始id尝试获取封面");
  return {
    coverFromCode: rjcode,
    isNoImgMain: false,
  };
}

export {
  scrapeWorkMetadataFromDLsite,
  scrapeDynamicWorkMetadataFromDLsite,
  scrapeCoverIdForTranslatedWorkFromDLsite,
  defaultNVA,
};