import { knex } from './db';
import { dbSpecifiedFunctionName } from './knexfile';

const dbVersion = '20210502081522';

// 数据库结构
const createSchema = () => knex.schema
  .createTable('t_circle', (table) => {
    table.increments(); // id自增列(INTEGER 类型)，会被用作主键 [社团id]
    table.string('name').notNullable(); // VARCHAR 类型 [社团名称]
  })
  .createTable('t_work', (table) => {
    // sqlite 默认不区分整数精度，这里改为big主要为了适配新的mysql数据库，
    // 因此不在migration中额外迁移这些数据库列改动，因为这些migration此前只用于sqlite，
    // 同理后续的那些bigInteger、unsignedInteger
    table.bigIncrements('id');
    table.timestamps(true, true); // 时间戳created_at, updated_at
    table.string('root_folder').notNullable(); // VARCHAR 类型 [根文件夹别名]
    table.string('dir').notNullable(); // VARCHAR 类型 [相对存储路径]
    table.string('title').notNullable(); // VARCHAR 类型 [音声名称]
    table.integer('circle_id').unsigned().notNullable(); // INTEGER 类型 [社团id]
    table.boolean('nsfw'); // BOOLEAN 类型
    table.string('release');  // VARCHAR 类型 [贩卖日 (YYYY-MM-DD)]

    table.integer('dl_count'); // INTEGER 类型 [售出数]
    table.integer('price'); // INTEGER 类型 [价格]
    table.integer('review_count'); // INTEGER 类型 [评论数量]
    table.integer('rate_count'); // INTEGER 类型 [评价数量]
    table.float('rate_average_2dp'); // FLOAT 类型 [平均评价]
    table.text('rate_count_detail'); // TEXT 类型 [评价分布明细]
    table.text('rank'); // TEXT 类型 [历史销售业绩]
    table.string('lyric_status').notNullable(); // TEXT 类型 [歌词状态] , "" "local" "ai" "local_ai"

    // id 作为翻译作品指向原始作品的id，id形式遵守kikoeru内部的RJ/BJ/VJ类id，
    // 指向的原始id可以不存在于kikoeru服务器中，
    // 因为有可能原始作品并未收录，但是指收录了翻译作品的情况，因此不添加外键。
    // 没有原始作品的original_work_id应当指向当前work_id本身，方便搜索逻辑。
    table.bigInteger('original_work_id').notNullable().defaultTo(0); 

    table.json('memo'); // 关于这个作品的各种信息记录，音频文件，音频文件时长，歌词映射

    table.integer('is_custom_meta').defaultTo(0); // 是否包含自定义meta信息，0不包含，1包含，用于判断作品信息是否已经被人工编辑

    table.integer('track_max_seq').notNullable().defaultTo(-1); // t_track.seq 高水位计数器：新增 track 时 +1，删除不复用

    table.foreign('circle_id').references('id').inTable('t_circle'); // FOREIGN KEY 外键
    table.index(['circle_id', 'release', 'dl_count', 'review_count', 'price', 'rate_average_2dp'], 't_work_index'); // INDEX 索引
  })
  .createTable('t_track', (table) => {
    // track 身份与属性的事实来源。身份 = (work_id, seq)，hash 字符串 "{workId}/{seq}" 不入库。
    // rel_path 是相对作品目录的 POSIX 路径（作品目录见 t_work.dir，不重复存），与 work_id 组合唯一定位文件。
    // 派生数据（waveform / transcode / lufs）通过本表登记的位置定位。
    table.bigIncrements('id');
    table.timestamps(true, true);
    table.bigInteger('work_id').notNullable().defaultTo(0);
    table.integer('seq').notNullable().defaultTo(0);
    table.string('rel_path').notNullable().defaultTo('');
    table.string('ext').notNullable().defaultTo('');
    table.string('file_type').notNullable().defaultTo('unknown'); // audio / image / text / unknown
    table.bigInteger('size').notNullable().defaultTo(0);
    table.bigInteger('mtime').notNullable().defaultTo(0);
    table.float('duration');
    table.bigInteger('duration_probe_mtime'); // 最近一次时长探测时的 mtime；duration 为空且等于 mtime 表示已知失败
    table.integer('sample_rate');
    table.integer('channels');
    table.integer('bit_rate');
    table.float('lufs');
    table.bigInteger('lufs_updated_at');
    table.string('waveform_path');
    table.string('waveform_format');
    table.float('waveform_resolution');
    table.bigInteger('waveform_updated_at');
    table.json('transcode');
    table.unique(['work_id', 'seq'], 't_track_work_seq');
    table.unique(['work_id', 'rel_path'], 't_track_work_relpath');
    table.index(['work_id', 'file_type'], 't_track_work_type');
    table.foreign('work_id').references('id').inTable('t_work').onDelete('CASCADE');
  })
  .createTable('t_tag', (table) => {
    table.increments(); // id自增列(INTEGER 类型)，会被用作主键 [标签id]
    table.string('name').notNullable(); // VARCHAR 类型 [标签名称]
  })
  .createTable('t_va', (table) => {
    table.string('id'); // UUID v5, 基于name生成的固定值
    table.string('name').notNullable(); // VARCHAR 类型 [声优名称]
    table.primary(['id']);
  })
  .createTable('r_tag_work', (table) => {
    table.integer('tag_id').unsigned();
    table.bigInteger('work_id').unsigned();
    table.foreign('tag_id').references('id').inTable('t_tag'); // FOREIGN KEY 外键
    table.foreign('work_id').references('id').inTable('t_work'); // FOREIGN KEY 外键
    table.primary(['tag_id', 'work_id']); // PRIMARY KEYprimary 主键
  })
  .createTable('r_va_work', (table) => {
    table.string('va_id');
    table.bigInteger('work_id').unsigned();
    table.foreign('va_id').references('id').inTable('t_va').onUpdate('CASCADE').onDelete('CASCADE'); // FOREIGN KEY 外键
    table.foreign('work_id').references('id').inTable('t_work').onUpdate('CASCADE').onDelete('CASCADE'); // FOREIGN KEY 外键
    table.primary(['va_id', 'work_id']); // PRIMARY KEYprimary 主键
  })
  .createTable('t_user', (table) => {
    table.string('name').notNullable();
    table.string('password').notNullable();
    table.string('group').notNullable(); // USER ADMIN guest
    table.primary(['name']); // PRIMARY KEYprimary 主键
  })
  .createTable('t_review', (table) => {
    table.string('user_name').notNullable();
    table.bigInteger('work_id').unsigned().notNullable();
    table.integer('rating'); // 用户评分1-5
    table.string('review_text'); // 用户评价文字
    table.timestamps(true, true); // 时间戳created_at, updated_at
    table.string('progress'); // ['marked', 'listening', 'listened', 'replay'，'postponed', null]
    table.foreign('user_name').references('name').inTable('t_user').onDelete('CASCADE'); // FOREIGN KEY 
    table.foreign('work_id').references('id').inTable('t_work').onDelete('CASCADE'); // FOREIGN KEY 
    table.primary(['user_name', 'work_id']); // PRIMARY KEY
  })
  .createTable('t_play_histroy', (table) => {
    table.string('user_name').notNullable();
    table.bigInteger('work_id').unsigned().notNullable();
    table.timestamps(true, true); // 时间戳created_at, updated_at
    table.json('state').notNullable(); // 播放状态，一个json字符串，从前端村粗的状态，记录了当前播放的队列文件、播放序号、播放时间等

    table.foreign('user_name').references('name').inTable('t_user').onDelete('CASCADE'); // FOREIGN KEY 
    table.foreign('work_id').references('id').inTable('t_work').onDelete('CASCADE'); // FOREIGN KEY 外键

    table.primary(['user_name', 'work_id']); // PRIMARY KEY
  })
  .createTable('t_translate_task', (table) => {
    table.increments(); // id自增列(INTEGER 类型)，会被用作主键
    // 翻译任务列表，为方便，本函数内task均指代翻译task
    // 所以被增加的翻译任务列表，以音频文件为单位进行记录
    // 以下称呼宿主kikoeru环境为host，翻译任务执行所在的服务器为worker
    table.timestamps(true, true); // 时间戳created_at, updated_at
    table.bigInteger('work_id').unsigned().notNullable().defaultTo(0); // 该音频对应的作品id
    table.string('audio_path').notNullable().defaultTo(""); // 音频文件的相对路径，一个音频文件的完整路径是：/ root_folder / work.dir / audio_path
    table.integer('status').notNullable().defaultTo(0); // host翻译任务的状态，0非法状态、1任务已记录尚未被认领执行、2认领成功翻译中、3成功、4失败

    // 认领执行该任务的worker名称，每一个worker应当用不同的名称来标识自己，方便kikoeru分辨音频翻译任务正在由谁执行
    // 尚未被认领时，此字段为空串
    table.string('worker_name').notNullable().defaultTo("");
    table.string('worker_status').notNullable().defaultTo(""); // worker认领任务成功后，通过这个字段向kikoeru更新翻译进度和状态

    // 认领任务后，host将会生成一段随机hash值作为密码，传递给worker记录，
    // worker更新翻译状态需要上传匹配密码，避免同一个task被其他worker给扰乱状态
    // 同时secret也可以作为重新分配worker的一种机制，重新分配worker时更新secret防止旧的worker错误地更新状态
    table.string('secret').notNullable().defaultTo("");

    // 当worker成功翻译音频后，task任务status才会被设置为成功状态，同时可下载翻译歌词
    // 翻译歌词以 `${t_translate_task.work_id}_${t_translate_task.id}.lrc` 的形式存储在host的歌词文件夹内，
    // 该文件夹的路径为: config.lyricFolderDir

    table.foreign('work_id').references('id').inTable('t_work'); // FOREIGN KEY 外键

    // task.status = 0 // 非法状态
    //    |
    //    |
    //    V
    //  status = 1 // 任务已记录，添加到数据库中，待worker认领执行
    //    |
    //    |  woker认领
    //    V
    // status = 2 // 已认领、翻译中
    //    |            |
    //    |            |___________服务器翻译中
    //    |            |          |
    //    |重分配       |          |
    //    |worker      V          V
    //    |          (3 成功)   (4 失败)
    //    |            |          |
    //    |            V          V
    //    |-----------------------`
    //    |
    //    | 重新翻译
    //    |
    //    V
    //  status = 1 // status 2/3/4 状态均可被kikoeru服务器给重置到 status 1，重新进行翻译
    //    
  })
  .raw(`DROP VIEW IF EXISTS staticMetadata;`)

  /**
   * 警告，t_work.memo有历史依赖问题，目前暂时不去掉，且在sqlite3中暂未发现显著的性能问题，先保留
   * 但是注意在mysql实现中，t_work.memo有两倍的查询耗时开销，放开mysql支持前需要解决这个t_work.memo问题。
   */
  .raw(`
    CREATE VIEW staticMetadata AS
    WITH 
    workWithVa AS (
      SELECT
        r_va_work.work_id AS va_work_id,
        ${dbSpecifiedFunctionName.jsonArrayAgg}(t_va.name) AS vaNames,
        ${dbSpecifiedFunctionName.jsonArrayAgg}(t_va.id) AS vaIds
      from r_va_work
      JOIN t_va ON r_va_work.va_id = t_va.id 
      GROUP BY r_va_work.work_id
    ),
    workWithTag AS (
      SELECT 
        r_tag_work.work_id AS tag_work_id,
        ${dbSpecifiedFunctionName.jsonArrayAgg}(t_tag.name) AS tagNames,
        ${dbSpecifiedFunctionName.jsonArrayAgg}(t_tag.id) AS tagIds 
      from r_tag_work
      JOIN t_tag ON r_tag_work.tag_id = t_tag.id
      GROUP BY r_tag_work.work_id
    ),
    relatedWorks AS (
      SELECT
        stw.original_work_id AS source_original_work_id,
        ${dbSpecifiedFunctionName.jsonArrayAgg}(stw.id) AS related_work_ids,
        ${dbSpecifiedFunctionName.jsonArrayAgg}(stw.title) AS related_work_titles
      FROM t_work AS stw
      WHERE stw.original_work_id IS NOT NULL
      GROUP BY stw.original_work_id
    )

    SELECT 
      t_work.id,
      t_work.created_at,
      t_work.updated_at,
      t_work.title,
      t_work.circle_id,
      t_circle.name,
      t_work.nsfw,
      t_work.release,
      json_object('id', t_work.circle_id, 'name', t_circle.name) AS circleObj,
      t_work.dl_count,
      t_work.price,
      t_work.review_count,
      t_work.rate_count,
      t_work.rate_average_2dp,
      t_work.rate_count_detail,
      t_work.rank,
      t_work.lyric_status,
      t_work.original_work_id,
      t_work.memo,
      t_work.root_folder,
      relatedWorks.related_work_ids,
      relatedWorks.related_work_titles,
		  workWithVa.vaNames,
		  workWithVa.vaIds,
		  workWithTag.tagNames,
		  workWithTag.tagIds
    FROM t_work
    LEFT JOIN workWithVa ON workWithVa.va_work_id = t_work.id
    LEFT JOIN workWithTag ON workWithTag.tag_work_id = t_work.id
    LEFT JOIN t_circle ON t_circle.id = t_work.circle_id
    LEFT JOIN relatedWorks ON relatedWorks.source_original_work_id = t_work.original_work_id
    ;
  `)
  .then(() => {
    console.log(' * 成功构建数据库结构.');
  })
  .catch((err) => {
    if (err.toString().indexOf('table `t_circle` already exists') !== -1) {
      console.log(' * 数据库结构已经存在.');
    } else {
      throw err;
    }
  });

export { createSchema, dbVersion };

