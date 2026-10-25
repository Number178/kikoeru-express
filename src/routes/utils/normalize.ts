import strftime from './strftime';
import { ensureIsJsonObject } from '../../filesystem/utils';
import { config } from '../../config';

/**
 * 作品是否来自远程媒体库（OpenList）。
 * staticMetadata 视图带有 t_work.root_folder（媒体库别名），据此对照 config.rootFolders 的 type 判断；
 * 别名缺失（例如媒体库已从配置里删掉）时按本地处理。
 */
function isRemoteWork(rootFolderName: unknown): boolean {
  if (typeof rootFolderName !== 'string' || !rootFolderName) return false;
  const rootFolder = (config.rootFolders || []).find((rf) => rf.name === rootFolderName);
  return !!rootFolder && rootFolder.type === 'openlist';
}

// 数据库查询的 va/tag/related_work数据，并没有使用数据库sql的json_object聚合函数聚合id和name，
// 因为sql的json_object效率太差，因此将这部分实现放到js代码中实现，
// sql数据库只需要聚合成json_array即可（这个的执行速度很快）。
function joinNameAndId(names: unknown, ids: unknown) {
  if (names === null || ids === null) return [];

  const nameArr = ensureIsJsonObject(names);
  const idArr = ensureIsJsonObject(ids);
  return (idArr as unknown as Array<unknown>).map((id: unknown, index: number) => ({
    id,
    name: (nameArr as unknown as Array<unknown>)[index],
  }));
}

// Normalize API endpoints
export default function normalize(works: object[], options: { dateOnly?: boolean } = {}) {
  return works.map((record: Record<string, unknown>) => {
    record.nsfw = Boolean(record.nsfw);
    // 远程媒体库标记：客户端据此显示「云端」标记（远程库只读、直链播放、不进本地缓存等）
    record.remote = isRemoteWork(record.root_folder);
    record.circle = ensureIsJsonObject(record.circleObj);
    record.rate_count_detail = JSON.parse(record.rate_count_detail as string);
    record.rank = record.rank ? JSON.parse(record.rank as string) : null;

    record.vas = joinNameAndId(record.vaNames, record.vaIds); // ensureIsJsonObject(record.vaObj)['vas'];
    record.tags = joinNameAndId(record.tagNames, record.tagIds); // ensureIsJsonObject(record.tagObj)['tags'];
    record.relatedWorks = joinNameAndId(record.related_work_titles, record.related_work_ids); // ensureIsJsonObject(record.relatedWorkObj)['related_works'];

    if (record.hasOwnProperty("state")) {
      record.state = ensureIsJsonObject(record.state);
      // 播放列表 / 进度列表用 left join 历史，没有历史时 play_updated_at 为 null，
      // 不要用当前时间兜底，否则会伪造一个「最近播放时间」。
      if (record.play_updated_at) {
        record.play_updated_at = strftime('%F', record.play_updated_at as unknown as Date);
      }
    }
    if (record.hasOwnProperty("review_updated_at")) {
      record.review_updated_at = strftime('%F %H:%M:%S', record.review_updated_at as unknown as Date);
    }
    delete record.circleObj;
    delete record.vaObj;
    delete record.tagObj;
    delete record.relatedWorkObj;
    if (options.dateOnly && record.updated_at) {
      record.updated_at = strftime('%F', record.updated_at as unknown as Date);
    }

    // D4：总时长来自 staticMetadata.total_duration（t_track.duration 之和），
    // 不再从 t_work.memo.duration 逐个相加；对外仍以 memo.totalDuration 暴露（兼容既有客户端）。
    const totalDuration = Number((record as Record<string, unknown>).total_duration) || 0;
    delete (record as Record<string, unknown>).total_duration;
    record.memo = {
      totalDuration: totalDuration,
    };
    return record;
  });
}
