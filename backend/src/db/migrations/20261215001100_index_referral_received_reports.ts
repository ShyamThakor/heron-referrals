import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals add index referrals_org_received_idx (organisation_id, received_at, id)`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals drop index referrals_org_received_idx`.execute(db);
}
