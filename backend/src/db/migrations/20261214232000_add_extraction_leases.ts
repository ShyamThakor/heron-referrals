import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('referral_documents')
    .addColumn('processing_token', sql`char(36) character set ascii collate ascii_bin`)
    .addColumn('processing_expires_at', 'datetime(3)')
    .addColumn('processing_attempts', sql`tinyint unsigned`, (column) => column.notNull().defaultTo(0))
    .addColumn('recovery_after', 'datetime(3)')
    .execute();

  await db.schema.createIndex('referral_documents_recovery_idx')
    .on('referral_documents').columns(['processing_status', 'recovery_after', 'created_at']).execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropIndex('referral_documents_recovery_idx').on('referral_documents').execute();
  await db.schema.alterTable('referral_documents')
    .dropColumn('recovery_after')
    .dropColumn('processing_attempts')
    .dropColumn('processing_expires_at')
    .dropColumn('processing_token')
    .execute();
}
