// this migration will only affect on sqlite,
// the migrations in the future will affect both mysql and sqlite
exports.up = async function(knex) {
  await knex.schema.alterTable('t_play_histroy', function(table) {
    table.json('stateTemp').notNullable().defaultTo("{}");
  });
  await knex.raw("UPDATE t_play_histroy SET stateTemp = state;")
  await knex.schema.alterTable('t_play_histroy', function(table) {
    table.dropColumns("state");
    table.renameColumn("stateTemp", "state");
  });
};

exports.down = async function(knex) {
  await knex.schema.alterTable('t_play_histroy', function(table) {
    table.string('stateTemp').notNullable().defaultTo("{}");
  });
  await knex.raw("UPDATE t_play_histroy SET stateTemp = state;")
  await knex.schema.alterTable('t_play_histroy', function(table) {
    table.dropColumns("state");
    table.renameColumn("stateTemp", "state");
  });
};
