import type { Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('referrals').addColumn('reviewed_patient_identity', 'json').execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('referrals').dropColumn('reviewed_patient_identity').execute();
}
