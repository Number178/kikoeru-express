/**
 * DLsite API 返回数据类型定义
 * 
 * 基于对 75 个番号 (RJ/BJ/VJ) 的实际 API 返回数据的分析。
 * 
 * 数据来源:
 *   - static:  https://meta.number17.online/api/static/{code}?debug=r9ewFykKZe
 *   - dynamic: https://meta.number17.online/api/dynamic/{code}?debug=r9ewFykKZe
 * 
 * 分析样本数: static 73 个有效JSON, dynamic 72 个有效JSON
 */

// ============================================================
// 通用 / 共享类型
// ============================================================

/** API 返回的调试信息 */
export interface DLSiteDebugInfo {
  serverTime: string;
  locale: string;
  type: 'static' | 'dynamic';
  code: string;
}

/** 标签 / 分类 */
export interface DLSiteGenre {
  name: string;
  id: number;
  search_val: string;
  name_base: string;
}

/** 自定义标签 (营销/活动) */
export interface DLSiteCustomGenre {
  genre_key: string;
  lang: string;
  name: string;
  layout: string | null;
  status: string;
  is_active: number;
  start_date: string;
  end_date: string;
}

/** 创作者信息 */
export interface DLSiteCreator {
  id: string;
  name: string;
  classification: string;
  sub_classification: string | null;
}

/**
 * 创作者集合
 * 注意: creaters 字段可能是空数组 []（无创作者信息时），也可能是包含以下 key 的对象
 */
export interface DLSiteCreaters {
  voice_by?: DLSiteCreator[];
  scenario_by?: DLSiteCreator[];
  illust_by?: DLSiteCreator[];
  music_by?: DLSiteCreator[];
  created_by?: DLSiteCreator[];
}

/** 翻译信息 */
export interface DLSiteTranslationInfo {
  is_translation_agree: boolean;
  is_volunteer: boolean;
  is_original: boolean;
  is_parent: boolean;
  is_child: boolean;
  is_translation_bonus_child: boolean;
  /** 原始作品的 workno (RJxxxxx)，仅翻译作品有值 */
  original_workno: string | null;
  /** 父作品的 workno（翻译版本的上一级），仅翻译作品的子版本有值 */
  parent_workno: string | null;
  /** 子作品的 workno 列表 */
  child_worknos: string[];
  /** 翻译语言代码，如 'CHI_HANS', 'CHI_HANT'，原创作品为 null */
  lang: string | null;
  /** 翻译收益分成比例 */
  production_trade_price_rate?: number;
  translation_bonus_langs: string[];
}

/** 评分分布明细 */
export interface DLSiteRateCountDetail {
  review_point: number;  // 1-5
  count: number;
  ratio: number;
}

/** 排行榜条目 */
export interface DLSiteRankItem {
  term: 'day' | 'week' | 'month' | 'year' | 'total';
  category: string;  // 'all', 'voice', etc.
  rank: number;
  rank_date: string;
}

/** 折扣/促销信息 (static 数据中的 discount 字段) */
export interface DLSiteStaticDiscount {
  id: string;
  workno: string;
  status: string;
  campaign_id: number;
  start_date: number;       // unix timestamp
  end_date: number;         // unix timestamp
  campaign_price: number;
  discount_rate: number;
  restore_price: number;
  show_end_date_days: string;
  limit_dl_count: number | null;
  del_flg: string;
  update_date: string;
  update_id: string | null;
  insert_date: string;
  insert_id: string;
  access_key: string;
  title: string;
  options: Record<string, unknown> | unknown[];
}

/** 图片文件信息 */
export interface DLSiteImageFile {
  workno: string;
  type: string;
  file_name: string;
  file_size: string;
  file_size_unit: string | null;
  width: string;
  height: string;
  hash: string | null;
  display_mode: string;
  update_date: string;
  id: string;
  /** 这个字段名在原始数据中就是 'upper(work_files.type)' */
  'upper(work_files.type)': string;
  extension: string;
  relative_url?: string;
  path_short?: string;
  url?: string;
  resize_url?: string;
}

/** 内容文件信息 */
export interface DLSiteContentFile {
  workno: string;
  type: string;
  file_name: string;
  file_size: string;
  file_size_unit: string;
  width: string | null;
  height: string | null;
  hash: string | null;
  display_mode: string;
  update_date: string;
  id: string;
  'upper(work_files.type)': string;
  extension: string;
}

/** 试玩/试听文件信息 */
export interface DLSiteTrialFile extends DLSiteContentFile {
  relative_url: string;
  url: string;
}

/** 语言版本条目 */
export interface DLSiteLanguageEdition {
  workno: string;
  edition_id: number;
  edition_type: string;
  display_order: number;
  label: string;
  lang: string;
}

/** 系列/标题信息 (title_* 字段) */
export interface DLSiteTitleInfo {
  title_id: string | null;
  title_name: string | null;
  title_name_masked: string | null;
  title_volumn: number | null;
  title_work_labeling: string | null;
  title_work_display_order: number | null;
  title_work_count: number | null;
  is_title_completed: boolean;
  title_latest_workno: string | null;
  title_price_low: number | null;
  title_price_high: number | null;
  is_title_pointup: boolean | null;
  title_point_rate: number | null;
  is_title_discount: boolean | null;
  is_title_reserve: boolean | null;
}

/** 平台支持信息 */
export interface DLSitePlatformInfo {
  platform: string[];
  is_pc_work: boolean;
  is_smartphone_work: boolean;
  is_android_only_work: boolean;
  is_ios_only_work: boolean;
  is_android_or_ios_only_work?: boolean;  // 72/73 存在
  is_dlplaybox_only_work: boolean;
  is_almight_work: boolean;
  is_dlsiteplay_work: boolean;
  is_dlsiteplay_only_work: boolean;
}

/** 货币价格映射 */
export interface DLSiteCurrencyPrice {
  JPY: number;
  USD: number;
  EUR: number;
  GBP: number;
  TWD: number;
  CNY: number;
  KRW: number;
  IDR: number;
  VND: number;
  THB: number;
  SEK: number;
  HKD: number;
  SGD: number;
  CAD: number;
  MYR: number;
  BRL: number;
  AUD: number;
  PHP: number;
  MXN: number;
  NZD: number;
  INR: number;
}

/** 本地化价格映射 */
export interface DLSiteLocalePrice {
  en_US: number;
  ar_AE: number;
  es_ES: number;
  de_DE: number;
  fr_FR: number;
  it_IT: number;
  pt_BR: number;
  zh_TW: number;
  zh_CN: number;
  ko_KR: number;
  id_ID: number;
  vi_VN: number;
  th_TH: number;
  sv_SE: number;
}

/** 本地化价格字符串映射 */
export interface DLSiteLocalePriceStr {
  [locale: string]: string;
}

/** DLsite Play 浏览设置 */
export interface DLSiteWorkBrowseSetting {
  content: { play_encode_type: string | null };
  sample: { play_encode_type: string | null };
}

/** 限时销售信息 */
export interface DLSiteLimitedSalesInfo {
  is_limit_work: boolean;
  is_limit_sales: boolean;
  is_limit_in_stock: boolean;
  limit_sale_id: string | null;     // 72/73 存在
  limit_start_date: string | null;
  limit_end_date: string | null;
  limit_dl_count: number;
  limit_sold_dl_count?: number;     // 72/73 存在
  limit_display_type: string | null;
}

/** 限时折扣信息 */
export interface DLSiteTimesaleInfo {
  is_timesale_work: boolean;
  timesale_dl_count: number;
  timesale_limit_dl_count: number | null;
  timesale_stock: number;
  timesale_start_date: string | null;
  timesale_end_date: string | null;
  timesale_price: number;
}

/** 翻译者（dynamic数据中翻译作品的 translators 字段） */
export interface DLSiteTranslator {
  site_id: string;
  site_id_touch: string;
  maker_id: string;
  age_category: number;
  affiliate_deny: number;
  dl_count: number | null;
  wishlist_count: number;
  dl_format: number;
  rank: DLSiteRankItem[];
  rate_average: number | null;
  rate_average_2dp: number | null;
  rate_average_star: number | null;
  rate_count: number | null;
  rate_count_detail: DLSiteRateCountDetail[];
  review_count: number;
  price: number;
  price_without_tax: number;
  price_str: string;
  default_point_rate: number;
  default_point: number;
  product_point_rate: number | null;
  dlsiteplay_work: boolean;
  is_ana: boolean;
  is_sale: boolean;
  on_sale: number;
  is_discount: boolean;
  is_pointup: boolean;
  gift: unknown[];
  is_rental: boolean;
  work_rentals: unknown[];
  upgrade_min_price: number;
  down_url: string;
  is_tartget: string | null;
  title_id: string | null;
  title_name: string | null;
  title_name_masked: string | null;
  title_volumn: number | null;
  title_work_count: number | null;
  is_title_completed: boolean;
  bulkbuy_key: string | null;
  bonuses: unknown[];
  is_limit_work: boolean;
  is_sold_out: boolean;
  limit_stock: number;
  is_reserve_work: boolean;
  is_reservable: boolean;
  is_timesale: boolean;
  timesale_stock: number;
  is_free: boolean;
  is_oly: boolean;
  is_led: boolean;
  is_noreduction: boolean;
  is_wcc: boolean;
  translation_info: DLSiteTranslationInfo;
  work_name: string;
  work_name_masked: string;
  work_image: string;
  sales_end_info: unknown;
  voice_pack: unknown;
  regist_date: string;
  locale_price: DLSiteLocalePrice;
  locale_price_str: DLSiteLocalePriceStr;
  currency_price: DLSiteCurrencyPrice;
  work_type: string;
  book_type: string | null;
  discount_calc_type: string | null;
  is_pack_work: boolean;
  limited_free_terms: unknown[];
  official_price: number;
  options: string;
  custom_genres: string[];
  /** 仅在翻译作品的 translators 中有 */
  product_id?: string;
  /** 仅在翻译作品的 translators 中有 */
  maker_name?: string;
}

// ============================================================
// Static API 返回类型
// ============================================================

/**
 * Static API 响应体
 * GET https://meta.number17.online/api/static/{code}
 */
export interface DLSiteStaticResponse {
  /** 作品数据数组，通常只有1个元素 */
  data: DLSiteStaticWorkData[];
  debug: DLSiteDebugInfo;
}

/**
 * Static 作品数据 (data[0])
 * 包含作品的完整元数据：标题、社团、标签、声优、价格等
 */
export interface DLSiteStaticWorkData {
  // ---- 基本标识 (始终存在) ----
  /** 作品番号，如 RJ128949 */
  workno: string;
  product_id: string;
  base_product_id: string;
  maker_id: string;            // 社团/品牌ID，如 RG20050, BG01449, VG01675
  maker_name: string;          // 社团/品牌名
  maker_name_en: string;       // 社团/品牌英文名（可能为空字符串）
  site_id: string;             // 'home', 'maniax', 'girlsdrama', 'pro' 等
  site_id_touch: string;
  work_category: string;       // 'doujin', 'books', 'pc' 等

  // ---- 名称类 (始终存在) ----
  /** 作品名（代码中用作 title） */
  product_name: string;
  work_name: string;
  work_name_masked: string;
  work_name_kana: string;
  alt_name: string;            // '作品名 [社团名]'
  alt_name_masked: string;

  // ---- 类型与属性 (始终存在) ----
  work_type: string;           // 'SOU' (音声), 'GME' (游戏) 等
  work_type_string: string;    // 日文类型名，如 'ボイス・ASMR'
  work_type_special: string | null;
  work_type_special_masked?: string | null;  // 72/73 存在
  work_attributes: string;

  // ---- 年龄与性向 (始终存在) ----
  /** 1=全年龄, 2=R15, 3=成人。代码中用于判定 nsfw */
  age_category: number;
  age_category_string: string; // 'general', 'adult' 等
  sex_category: number;        // 1=男性向, 2=女性向

  // ---- 平台 (始终存在) ----
  platform: string[];
  is_pc_work: boolean;
  is_smartphone_work: boolean;
  is_android_only_work: boolean;
  is_ios_only_work?: boolean;               // 72/73 存在
  is_android_or_ios_only_work?: boolean;     // 72/73 存在
  is_dlplaybox_only_work: boolean;
  is_almight_work: boolean;
  is_dlsiteplay_work: boolean;
  is_dlsiteplay_only_work: boolean;

  // ---- 价格 (始终存在) ----
  price: number;               // 含税价
  price_without_tax: number;   // 不含税价
  price_en: number;            // 美元价格
  price_eur: number;           // 欧元价格
  point: number;               // 返点
  default_point: number;       // 默认返点率(%)
  official_price: number;      // 原价(含税)
  official_price_without_tax: number;
  official_price_usd: number;
  official_price_eur: number;
  regular_price: number | null;
  sales_price: number | null;

  // ---- 货币价格 (始终存在，但 currency_price/currency_official_price 仅 72/73 存在) ----
  locale_price: DLSiteLocalePrice;
  locale_price_str: DLSiteLocalePriceStr;
  locale_official_price: DLSiteLocalePrice;
  locale_official_price_str: DLSiteLocalePriceStr;
  currency_price?: DLSiteCurrencyPrice;             // 72/73
  currency_official_price?: DLSiteCurrencyPrice;     // 72/73

  // ---- 折扣 (始终存在，值可能为 null) ----
  discount: DLSiteStaticDiscount | null;
  campaign_id: number | null;
  campaign_start_date: string | null;
  campaign_end_date: string | null;
  discount_rate: number | null;
  is_discount_work: boolean;
  discount_access_key: string | null;
  discount_layout: string | null;
  is_show_campaign_end_date: boolean;

  // ---- 日期 (始终存在) ----
  /** 发售日 (YYYY-MM-DD HH:mm:ss)，代码中用于 release */
  regist_date: string;
  update_date: string;         // 最后更新日
  file_date: string | null;

  // ---- 标签与分类 (始终存在) ----
  /** 作品标签，代码中用于 tags */
  genres: DLSiteGenre[];
  genres_replaced: DLSiteGenre[];
  custom_genres: DLSiteCustomGenre[];

  // ---- 创作者 (始终存在，值可能是空数组 []) ----
  /**
   * 创作者信息。代码中用于获取声优 (voice_by)。
   * 注意：可能是空数组 []（如 RJ128949 的 creaters 为空数组），
   * 也可能是对象 {voice_by, scenario_by, illust_by, music_by, created_by}
   */
  creaters: DLSiteCreaters | [];

  // ---- 声优 (旧字段，始终存在但值可能为 null) ----
  voice_by: string | null;     // 旧版权限字段，字符串形式
  voice: string | null;        // 'あり' 或 null

  // ---- 翻译信息 (始终存在) ----
  translation_info: DLSiteTranslationInfo;

  // ---- 语言版本 (始终存在) ----
  language_editions: DLSiteLanguageEdition[];
  editions: unknown[];

  // ---- 系列 (始终存在，值可能为 null) ----
  series_id: string | null;
  series_name: string | null;
  series_name_masked: string | null;
  title_id: string | null;
  title_name: string | null;
  title_name_masked: string | null;
  title_volumn: number | null;
  title_work_labeling: string | null;
  title_work_display_order: number | null;
  title_work_count: number | null;
  is_title_completed: boolean;
  title_latest_workno: string | null;
  title_price_low: number | null;
  title_price_high: number | null;
  is_title_pointup: boolean | null;
  title_point_rate: number | null;
  is_title_discount: boolean | null;
  is_title_reserve: boolean | null;

  // ---- 图片 (始终存在) ----
  image_main: DLSiteImageFile;
  image_thum: DLSiteImageFile;
  image_thum_mini: DLSiteImageFile;
  /** 可能是对象（老格式）或数组（新格式，通常1或3个元素，含@2x/@3x） */
  image_thum_touch: DLSiteImageFile | DLSiteImageFile[];
  image_mini: DLSiteImageFile;
  /** 样品图，可能为 null（无样品时）或数组 */
  image_samples: DLSiteImageFile[] | null;
  /** 无图片时是 {url: "//www.dlsite.com/images/web/home/no_img_sam_s.gif"} 的数组 */
  image_thum_mini_touch: { url: string }[];
  image_thumb: string;
  image_thumb_touch: string;

  // ---- 内容文件 (始终存在) ----
  contents: DLSiteContentFile[];
  contents_touch: DLSiteContentFile[];
  is_split_content: boolean;
  content_count: number;
  content_count_touch: number;
  contents_file_size: number;
  contents_file_size_touch: number;

  // ---- 试玩/试听 (始终存在，值可能是 false 或数组) ----
  trials: DLSiteTrialFile[] | false;
  trials_touch: false | unknown[];

  // ---- 评分与排行 (始终存在) ----
  is_show_rate: boolean;
  rate_average_star: number;
  rate_count_detail: Record<string, number>;  // {"1": count, "2": count, ...}
  rank_total: number | null;
  rank_total_date: string | null;
  rank_year: number | null;
  rank_year_date: number | null;
  rank_month: number | null;
  rank_month_date: string | null;
  rank_week: number | null;
  rank_week_date: string | null;
  rank_day: number | null;
  rank_day_date: string | null;

  // ---- 作品选项 (始终存在，值可能是空数组或对象) ----
  work_options: Record<string, unknown> | unknown[];

  // ---- 其他始终存在的字段 ----
  dist_flag: number;
  dl_format: number;
  on_sale: number;             // 1=在售
  chobits: boolean;
  is_ana: boolean;
  is_rental_work: boolean;
  work_parts: unknown[];
  introductions: unknown | null;
  introductions_masked: unknown | null;
  intro: string | null;
  intro_masked: string | null;
  intro_s: string;
  intro_s_masked: string;
  gift: unknown[];
  work_rentals: unknown[];
  movies: boolean | unknown[];
  epub_sample: unknown[];
  sample_type: string;
  is_viewable_sample: boolean;
  file_size: number | null;
  file_type: string;
  file_type_string: string;
  file_type_special: string | null;
  machine: string;
  machine_string_list: Record<string, string> | unknown[];
  cpu: string | null;
  memory: string | null;
  hdd: string | null;
  vram: string | null;
  directx: string | null;
  etc: string | null;
  display_order: number;
  display_options: unknown[];
  is_oauth_work: boolean;
  coupling: unknown[];
  anime: unknown | null;
  auto_play: unknown | null;
  bgm: unknown | null;
  bgm_mode: unknown | null;
  gallery_mode: unknown | null;
  h_scene_mode: unknown | null;
  message_skip: unknown | null;
  mini_resolution: unknown | null;
  modify_flg: number | null;
  screen_mode: unknown | null;
  directed_by: unknown | null;
  music_by: unknown | null;
  original_illust: unknown | null;
  scenario_by: unknown | null;
  other: unknown | null;
  others_by: unknown | null;
  pages: unknown | null;
  page_number: unknown | null;
  vocal_track: unknown | null;
  sofrin_app_no: string | null;     // 商业作品审批号 (仅VJ有值)
  production_workno: unknown | null;
  publisher_workno: unknown | null;
  product_point: number | null;
  product_point_end_date: string | null;

  // ---- 社团/品牌相关 ----
  circle_id: string | null;     // 同人社团ID (RJ作品有值，BJ/VJ为null)
  brand_id: string | null;      // 商业品牌ID (VJ作品有值，RJ为null)
  books_id: string | null;      // 书籍类ID (BJ作品有值)
  label_id: string | null;
  label_name: string | null;

  // ---- 打包/捆绑 ----
  is_pack_child: boolean;
  is_pack_parent: boolean;
  work_pack_parent: unknown[];
  work_pack_children: unknown[];
  pack_type: string | null;
  is_bulkbuy: boolean;
  bulkbuy_key: string | null;
  bulkbuy_title: string | null;
  bulkbuy_per_items: number;
  bulkbuy_start: string | null;
  bulkbuy_end: string | null;
  bulkbuy_price: number;
  bulkbuy_price_tax: number;
  bulkbuy_price_without_tax: number;
  bulkbuy_discount_rate: number;
  bulkbuy_point_rate: number;
  bulkbuy_point: number;

  // ---- Voice Pack ----
  is_voice_pack: boolean;
  voice_pack_parent: unknown[];
  voice_pack_child: unknown[];

  // ---- 免费/限制 ----
  free: boolean;
  free_only: boolean;
  free_end_date: boolean | string;
  has_free_download: boolean;
  limited_free_terms: unknown[];
  limited_free_work: unknown[];
  is_limit_work: boolean;
  is_limit_sales: boolean;
  is_limit_in_stock: boolean;
  limit_sale_id?: string | null;         // 72/73
  limit_start_date: string | null;
  limit_end_date: string | null;
  limit_dl_count: number;
  limit_sold_dl_count?: number;          // 72/73
  limit_display_type: string | null;

  // ---- 限时促销 ----
  is_timesale_work: boolean;
  timesale_dl_count: number;
  timesale_limit_dl_count: number | null;
  timesale_stock: number;
  timesale_start_date: string | null;
  timesale_end_date: string | null;
  timesale_price: number;

  // ---- 预约 ----
  is_reserve_work: boolean;
  is_reservable: boolean;
  is_downloadable_reserve_work: boolean;
  reserve_work: unknown | null;

  // ---- 特典 ----
  is_bonus_work: boolean;
  is_downloadable_bonus_work: boolean;
  bonus_workno: boolean | string;
  bonus_work: unknown | null;
  parent_reserve_workno: boolean | string;

  // ---- 作品类型标记 ----
  book_type: string | null;
  is_bl: boolean;
  is_tl: boolean;
  is_drama_work: boolean;
  is_display_notice: boolean;
  touch_style1: string[];

  // ---- DLsite Play ----
  work_browse_setting: DLSiteWorkBrowseSetting;

  // ---- 其他 ----
  specified_volume_sets: unknown[];
  specified_volume_set_max_discount_rate: number | null;
  has_specified_volume_set: boolean;
  given_coupons_by_buying: unknown[];
  rating?: number | null;                // 72/73
  product_dir: string;
  srcset?: string;                       // 57/73 存在 (响应式图片属性)

  // ---- 罕见的只有部分作品才有的字段 ----
  author?: string;                       // 5/73 (商业作品)
  authors?: string;                      // 5/73 (商业作品)
  is_garumani_general?: boolean;         // 2/73
  is_garumani_general_comipo_mirror?: boolean;  // 2/73
  is_sound_playable?: boolean;           // 1/73
  limit_note?: string;                   // 1/73
  limit_start_dl_count?: number;         // 1/73
  bulkbuy_trade_price?: number;          // 1/73
  bulkbuy_trade_price_tax?: number;      // 1/73
  bulkbuy_trade_price_type?: string;     // 1/73
  bulkbuy_trade_price_without_tax?: number;  // 1/73
  discount_trade_price_type?: string;    // 1/73
  official_trade_price?: number;         // 1/73
  timesale_trade_price?: number;         // 1/73
}

// ============================================================
// Dynamic API 返回类型
// ============================================================

/**
 * Dynamic API 响应体
 * GET https://meta.number17.online/api/dynamic/{code}
 */
export interface DLSiteDynamicResponse {
  /** 作品数据字典，以番号为 key 如 {"RJ128949": {...}} */
  data: Record<string, DLSiteDynamicWorkData>;
  debug: DLSiteDebugInfo;
}

/**
 * Dynamic 作品数据 (data[code])
 * 包含销量、评分、排行等动态变化的元数据，以及翻译信息
 */
export interface DLSiteDynamicWorkData {
  // ---- 基本标识 (始终存在) ----
  site_id: string;
  site_id_touch: string;
  maker_id: string;
  age_category: number;        // 1=全年龄, 2=R15, 3=成人
  work_type: string;           // 'SOU' (音声), 'GME' (游戏) 等
  work_name: string;
  work_name_masked: string;
  work_image: string;          // 封面图 URL
  regist_date: string;         // 发售日 "YYYY-MM-DD HH:mm:ss"

  // ---- 销量 (始终存在，但 BJ/VJ 作品为 null) ----
  /**
   * 销量数。代码中用于 dl_count。
   * 注意: BJ 和 VJ 作品的 dl_count 为 null！
   */
  dl_count: number | null;
  /** 总销量(含所有翻译版本)，通常 >= dl_count */
  dl_count_total: number;
  /** 按语言版本的销量明细 */
  dl_count_items: DLSiteDynamicDlCountItem[];
  /** 愿望单数量 */
  wishlist_count: number;

  // ---- 评分 (始终存在) ----
  rate_average: number | null;
  /** 平均评分 (2位小数)，代码中用于 rate_average_2dp */
  rate_average_2dp: number | null;
  rate_average_star: number | null;  // 星级 ×10
  /** 评分总数，代码中用于 rate_count */
  rate_count: number | null;
  /** 评分分布明细 [1分, 2分, 3分, 4分, 5分]，通常5个元素 */
  rate_count_detail: DLSiteRateCountDetail[];
  /** 评论数 */
  review_count: number;

  // ---- 价格 (始终存在) ----
  /** 当前含税价，代码中用于 price */
  price: number;
  price_without_tax: number;
  price_str: string;           // 格式化字符串如 "1,540"
  default_point_rate: number;  // 默认返点率(%)
  default_point: number;       // 默认返点
  product_point_rate: number | null;
  default_point_str: string;
  official_price: number;      // 原价(含税)
  upgrade_min_price: number;

  // ---- 货币价格 (始终存在) ----
  locale_price: DLSiteLocalePrice;
  locale_price_str: DLSiteLocalePriceStr;
  currency_price: DLSiteCurrencyPrice;

  // ---- 折扣信息 (仅 32/72 有折扣的作品存在) ----
  is_discount: boolean;
  /** 折扣率(%)，无折扣时不存在 */
  discount_rate?: number;
  /** 活动 ID (字符串)，无折扣时不存在 */
  campaign_id?: string;
  /** 活动 ID (数字)，无折扣时不存在 */
  discount_campaign_id?: number;
  /** 折扣结束日期显示文本，如 "07/07 23:59" */
  discount_end_date?: string;
  /** 折扣活动链接 */
  discount_to?: string;
  /** 折扣说明 */
  discount_caption?: string | null;
  /** 折扣计算方式，如 "floor" */
  discount_calc_type?: string | null;
  /** 原价格式化字符串 */
  official_price_str?: string;
  /** 原价(各币种) */
  locale_official_price?: DLSiteLocalePrice;
  /** 原价字符串(各币种) */
  locale_official_price_str?: DLSiteLocalePriceStr;
  /** 原价(精确汇率) */
  currency_official_price?: DLSiteCurrencyPrice;

  // ---- 翻译作品特有字段 (仅 13/72 的翻译作品有) ----
  /** 翻译者的社团名 */
  maker_name?: string | null;
  /** 翻译作品的 product_id (如 RJ423781，可能不同于自身的 workno) */
  product_id?: string;
  /** 样品图 JSON 字符串 */
  samples?: string;
  /** 分享标题 */
  share_title?: string | null;
  /** 是否可在 touch 端下载 */
  is_downloadable_touch?: boolean;

  // ---- 翻译者列表 (仅 8/72 的翻译作品有) ----
  /** 翻译者信息列表 */
  translators?: DLSiteTranslator[] | null;

  // ---- 排行榜 (始终存在，可能为空数组) ----
  /**
   * 排行榜数据，可能为空数组 []。
   * 代码中用于 rank
   */
  rank: DLSiteRankItem[];

  // ---- 翻译信息 (始终存在) ----
  translation_info: DLSiteTranslationInfo;

  // ---- 状态标记 (始终存在) ----
  dl_format: number;
  affiliate_deny: number;
  dlsiteplay_work: boolean;
  is_ana: boolean;
  is_sale: boolean;
  on_sale: number;             // 1=在售
  is_pointup: boolean;
  is_rental: boolean;
  is_free: boolean;
  is_oly: boolean;             // DLsite独占
  is_led: boolean;
  is_noreduction: boolean;
  is_wcc: boolean;
  is_limit_work: boolean;
  is_sold_out: boolean;
  limit_stock: number;
  is_reserve_work: boolean;
  is_reservable: boolean;
  is_timesale: boolean;
  timesale_stock: number;
  is_pack_work: boolean;
  is_title_completed: boolean;

  // ---- 其他始终存在的字段 ----
  options: string;             // 如 'SND#DLP#REV#OTM#JPN'
  custom_genres: string[];     // 自定义标签 key 列表如 ['chobit10000']
  book_type: string | null;
  is_tartget: string | null;   // 极少非null，如 'blank'
  gift: unknown[];
  bonuses: unknown[];
  work_rentals: unknown[];
  bulkbuy_key: string | null;
  limited_free_terms: unknown[];
  voice_pack: unknown | null;
  sales_end_info: unknown | null;
  down_url: string;            // 下载页 URL
  title_id: string | null;
  title_name: string | null;
  title_name_masked: string | null;
  title_volumn: number | null;
  title_work_count: number | null;

  // ---- 极其罕见的字段 (仅1-2个作品) ----
  is_garumani_general?: boolean;      // 1/72
  is_sound_playable?: boolean;        // 1/72
}

/** 按语言版本的销量明细条目 */
export interface DLSiteDynamicDlCountItem {
  workno: string;
  edition_id: number;
  edition_type: string;        // 'language'
  display_order: number;
  label: string;               // '日本語', '繁体中文', '韓国語' 等
  lang: string;                // 'JPN', 'CHI_HANT', 'KO_KR' 等
  dl_count: string;            // 字符串形式的销量数
  display_label: string;       // 同 label
}