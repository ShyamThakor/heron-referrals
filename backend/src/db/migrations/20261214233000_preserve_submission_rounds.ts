import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

const uuidType = sql`char(36) character set ascii collate ascii_bin`;

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema.createTable('referral_submission_rounds')
    .addColumn('organisation_id', uuidType, (column) => column.notNull())
    .addColumn('referral_id', uuidType, (column) => column.notNull())
    .addColumn('submission_round', sql`int unsigned`, (column) => column.notNull())
    .addColumn('submitted_at', 'datetime(3)', (column) => column.notNull())
    .addColumn('submitted_by_user_id', uuidType, (column) => column.notNull())
    .addColumn('snapshot', 'json', (column) => column.notNull())
    .addPrimaryKeyConstraint('referral_submission_rounds_pk', ['organisation_id', 'referral_id', 'submission_round'])
    .addForeignKeyConstraint('submission_rounds_referral_same_organisation_fk',
      ['organisation_id', 'referral_id'], 'referrals', ['organisation_id', 'id'])
    .addForeignKeyConstraint('submission_rounds_submitter_same_organisation_fk',
      ['organisation_id', 'submitted_by_user_id'], 'users', ['organisation_id', 'id'])
    .modifyEnd(sql`ENGINE=InnoDB`)
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('referral_submission_rounds').execute();
}
