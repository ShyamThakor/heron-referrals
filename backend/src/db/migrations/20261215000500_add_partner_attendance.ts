import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals
    add column seen_at datetime(3) null,
    add column appointment_reference varchar(255) character set utf8mb4 null,
    add index referrals_org_status_updated_idx (organisation_id, status, updated_at, id)`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals
    drop index referrals_org_status_updated_idx,
    drop column appointment_reference,
    drop column seen_at`.execute(db);
}
