import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

const uuidType = sql`char(36) character set ascii collate ascii_bin`;
const tableOptions = sql`ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`;

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('triage_rules')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('name', 'varchar(255)', (column) => column.notNull())
    .addColumn('description', 'varchar(1000)')
    .addColumn('sort_order', sql`int unsigned`, (column) => column.notNull())
    .addColumn('is_enabled', 'boolean', (column) =>
      column.notNull().defaultTo(true),
    )
    .addColumn(
      'condition_logic',
      sql`enum('and', 'or')`,
      (column) => column.notNull().defaultTo('and'),
    )
    .addColumn('conditions_json', 'json', (column) => column.notNull())
    .addColumn(
      'outcome_type',
      sql`enum('require_acceptances', 'auto_reject')`,
      (column) => column.notNull(),
    )
    .addColumn('required_acceptances', sql`tinyint unsigned`)
    .addColumn(
      'eligible_group',
      sql`enum('all_clinicians', 'all_admins', 'named_users')`,
    )
    .addColumn('eligible_user_ids_json', 'json')
    .addColumn('priority', sql`enum('low', 'normal', 'high', 'urgent')`)
    .addColumn('rejection_reason', 'varchar(1000)')
    .addColumn('deleted_at', 'datetime(3)')
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('updated_at', 'datetime(3)', (column) =>
      column
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP(3)`)
        .modifyEnd(sql`ON UPDATE CURRENT_TIMESTAMP(3)`),
    )
    .addUniqueConstraint('triage_rules_organisation_id_unique', [
      'organisation_id',
      'id',
    ])
    .addForeignKeyConstraint(
      'triage_rules_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('triage_rules_organisation_order_idx')
    .on('triage_rules')
    .columns(['organisation_id', 'is_enabled', 'deleted_at', 'sort_order'])
    .execute();

  await db.schema
    .alterTable('referrals')
    .addColumn('submitted_by_user_id', uuidType)
    .addColumn('submitted_at', 'datetime(3)')
    .addColumn('submission_round', sql`int unsigned`, (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn('deciding_rule_id', uuidType)
    .addColumn('deciding_rule_name', 'varchar(255)')
    .addColumn('required_acceptances', sql`tinyint unsigned`)
    .addColumn(
      'eligible_group',
      sql`enum('all_clinicians', 'all_admins', 'named_users')`,
    )
    .addColumn('eligible_user_ids_json', 'json')
    .addColumn('on_hold_comment', 'varchar(1000)')
    .addColumn('rejection_reason', 'varchar(1000)')
    .addColumn('triaged_at', 'datetime(3)')
    .execute();

  await db.schema
    .alterTable('referrals')
    .addForeignKeyConstraint(
      'referrals_submitted_by_same_organisation_fk',
      ['organisation_id', 'submitted_by_user_id'],
      'users',
      ['organisation_id', 'id'],
    )
    .execute();

  await db.schema
    .alterTable('referrals')
    .addForeignKeyConstraint(
      'referrals_deciding_rule_same_organisation_fk',
      ['organisation_id', 'deciding_rule_id'],
      'triage_rules',
      ['organisation_id', 'id'],
    )
    .execute();

  await db.schema
    .createTable('triage_decisions')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('referral_id', uuidType, (column) => column.notNull())
    .addColumn('submission_round', sql`int unsigned`, (column) =>
      column.notNull().defaultTo(1),
    )
    .addColumn('decided_by_user_id', uuidType, (column) => column.notNull())
    .addColumn(
      'decision',
      sql`enum('accept', 'reject', 'on_hold')`,
      (column) => column.notNull(),
    )
    .addColumn('comment', 'varchar(1000)')
    .addColumn('decided_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addUniqueConstraint('triage_decisions_round_user_unique', [
      'referral_id',
      'submission_round',
      'decided_by_user_id',
    ])
    .addForeignKeyConstraint(
      'triage_decisions_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .addForeignKeyConstraint(
      'triage_decisions_referral_same_organisation_fk',
      ['organisation_id', 'referral_id'],
      'referrals',
      ['organisation_id', 'id'],
    )
    .addForeignKeyConstraint(
      'triage_decisions_user_same_organisation_fk',
      ['organisation_id', 'decided_by_user_id'],
      'users',
      ['organisation_id', 'id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('triage_decisions_organisation_referral_idx')
    .on('triage_decisions')
    .columns(['organisation_id', 'referral_id', 'submission_round', 'decided_at'])
    .execute();

  await db.schema
    .createTable('triage_notes')
    .addColumn('id', uuidType, (column) => column.notNull().primaryKey())
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('referral_id', uuidType, (column) => column.notNull())
    .addColumn('author_user_id', uuidType, (column) => column.notNull())
    .addColumn('note_text', 'text', (column) => column.notNull())
    .addColumn('created_at', 'datetime(3)', (column) =>
      column.notNull().defaultTo(sql`CURRENT_TIMESTAMP(3)`),
    )
    .addColumn('updated_at', 'datetime(3)', (column) =>
      column
        .notNull()
        .defaultTo(sql`CURRENT_TIMESTAMP(3)`)
        .modifyEnd(sql`ON UPDATE CURRENT_TIMESTAMP(3)`),
    )
    .addForeignKeyConstraint(
      'triage_notes_organisation_fk',
      ['organisation_id'],
      'organisations',
      ['id'],
    )
    .addForeignKeyConstraint(
      'triage_notes_referral_same_organisation_fk',
      ['organisation_id', 'referral_id'],
      'referrals',
      ['organisation_id', 'id'],
    )
    .addForeignKeyConstraint(
      'triage_notes_author_same_organisation_fk',
      ['organisation_id', 'author_user_id'],
      'users',
      ['organisation_id', 'id'],
    )
    .modifyEnd(tableOptions)
    .execute();

  await db.schema
    .createIndex('triage_notes_organisation_referral_idx')
    .on('triage_notes')
    .columns(['organisation_id', 'referral_id', 'created_at'])
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('triage_notes').execute();
  await db.schema.dropTable('triage_decisions').execute();
  await db.schema
    .alterTable('referrals')
    .dropConstraint('referrals_deciding_rule_same_organisation_fk')
    .execute();
  await db.schema
    .alterTable('referrals')
    .dropConstraint('referrals_submitted_by_same_organisation_fk')
    .execute();
  await db.schema
    .alterTable('referrals')
    .dropColumn('triaged_at')
    .dropColumn('rejection_reason')
    .dropColumn('on_hold_comment')
    .dropColumn('eligible_user_ids_json')
    .dropColumn('eligible_group')
    .dropColumn('required_acceptances')
    .dropColumn('deciding_rule_name')
    .dropColumn('deciding_rule_id')
    .dropColumn('submission_round')
    .dropColumn('submitted_at')
    .dropColumn('submitted_by_user_id')
    .execute();
  await db.schema.dropTable('triage_rules').execute();
}
