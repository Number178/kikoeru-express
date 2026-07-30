import strftime from './strftime';
import { ensureIsJsonObject } from '../../filesystem/utils';

// 数据库查询的 va/tag/related_work数据，并没有使用数据库sql的json_object聚合函数聚合id和name，
// 因为sql的json_object效率太差，因此将这部分实现放到js代码中实现，
// sql数据库只需要聚合成json_array即可（这个的执行速度很快）。
function joinNameAndId(names: any, ids: any) {
  if (names === null || ids === null) return [];

  const nameArr = ensureIsJsonObject(names);
  const idArr = ensureIsJsonObject(ids);
  return idArr.map((id: any, index: number) => ({
    id,
    name: nameArr[index],
  }));
}

// Normalize API endpoints
export default function normalize(works: any[], options: { dateOnly?: boolean } = {}) {
  return works.map((record: any) => {
    record.nsfw = Boolean(record.nsfw);
    record.circle = ensureIsJsonObject(record.circleObj);
    record.rate_count_detail = JSON.parse(record.rate_count_detail);
    record.rank = record.rank ? JSON.parse(record.rank) : null;

    record.vas = joinNameAndId(record.vaNames, record.vaIds); // ensureIsJsonObject(record.vaObj)['vas'];
    record.tags = joinNameAndId(record.tagNames, record.tagIds); // ensureIsJsonObject(record.tagObj)['tags'];
    record.relatedWorks = joinNameAndId(record.related_work_titles, record.related_work_ids); // ensureIsJsonObject(record.relatedWorkObj)['related_works'];

    if (record.hasOwnProperty("state")) {
      record.state = ensureIsJsonObject(record.state);
      record.play_updated_at = strftime('%F', record.play_updated_at);
    }
    if (record.hasOwnProperty("review_updated_at")) {
      record.review_updated_at = strftime('%F %H:%M:%S', record.review_updated_at);
    }
    delete record.circleObj;
    delete record.vaObj;
    delete record.tagObj;
    delete record.relatedWorkObj;
    if (options.dateOnly && record.updated_at) {
      record.updated_at = strftime('%F', record.updated_at);
    }

    // memo中存储了音频时长信息
    const parsedMemo = record.memo ? ensureIsJsonObject(record.memo) : {};
    const durationMap = parsedMemo.duration || {};
    const totalDuration = Object.values(durationMap).reduce((acc: number, x: number) => acc + x, 0);
    record.memo = {
      duration: durationMap,
      totalDuration: totalDuration,
    };
    return record;
  });
}