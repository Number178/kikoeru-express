const strftime  = require('./strftime')

// Normalize API endpoints
const normalize = (works, options = {}) => {
  return works.map(record => {
    record.nsfw = Boolean(record.nsfw);
    record.circle = JSON.parse(record.circleObj);
    record.rate_count_detail = JSON.parse(record.rate_count_detail);
    record.rank = record.rank ? JSON.parse(record.rank) : null;
    record.vas = JSON.parse(record.vaObj)['vas'];
    record.tags = JSON.parse(record.tagObj)['tags'];
    record.relatedWorks = JSON.parse(record.relatedWorkObj)['related_works'];
    if (record.hasOwnProperty("state")) {
      record.state = JSON.parse(record.state);
      record.play_updated_at = strftime('%F', record.play_updated_at)
    }
    delete record.circleObj;
    delete record.vaObj;
    delete record.tagObj;
    delete record.relatedWorkObj;
    if (options.dateOnly && record.updated_at) {
      record.updated_at = strftime('%F', record.updated_at);
    }

    // memo中存储了音频时长信息
    const parsedMemo = typeof(record.memo) == "string" ? JSON.parse(record.memo) : {};
    const durationMap = parsedMemo.duration || {};
    const totalDuration = Object.values(durationMap).reduce((acc, x) => acc + x, 0)
    record.memo = {
      duration: durationMap,
      totalDuration: totalDuration,
    };
    return record;
  })
}

module.exports = normalize;