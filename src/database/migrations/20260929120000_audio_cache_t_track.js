// 音频缓存改造 Phase 0：新增 t_track 表 + t_work.track_max_seq（高水位计数器）
// 仅加结构，不改变任何现有行为。
exports.up = async function(knex) {
  const hasTrack = await knex.schema.hasTable('t_track');
  if (!hasTrack) {
    await knex.schema.createTable('t_track', function(table) {
      // track 身份 = (work_id, seq)；hash 字符串 "{workId}/{seq}" 不入库
      // rel_path 相对作品目录（作品目录见 t_work.dir，不重复存）
      table.bigIncrements('id');
      table.timestamps(true, true);
      table.bigInteger('work_id').notNullable().defaultTo(0);
      table.integer('seq').notNullable().defaultTo(0);
      table.string('rel_path').notNullable().defaultTo('');
      table.string('ext').notNullable().defaultTo('');
      table.string('file_type').notNullable().defaultTo('unknown');
      table.bigInteger('size').notNullable().defaultTo(0);
      table.bigInteger('mtime').notNullable().defaultTo(0);
      table.float('duration');
      table.bigInteger('duration_probe_mtime');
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
    });
  }

  const hasMaxSeq = await knex.schema.hasColumn('t_work', 'track_max_seq');
  if (!hasMaxSeq) {
    await knex.schema.alterTable('t_work', function(table) {
      table.integer('track_max_seq').notNullable().defaultTo(-1);
    });
  }
};

exports.down = async function(knex) {
  await knex.schema.dropTableIfExists('t_track');
  const hasMaxSeq = await knex.schema.hasColumn('t_work', 'track_max_seq');
  if (hasMaxSeq) {
    await knex.schema.alterTable('t_work', function(table) {
      table.dropColumn('track_max_seq');
    });
  }
};
