import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals
    add column urgent_deadline_at datetime(3) null,
    add column booked_at datetime(3) null,
    add column appointment_at datetime(3) null,
    add index referrals_overdue_idx (organisation_id, urgent_deadline_at, id)`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals
    drop index referrals_overdue_idx,
    drop column urgent_deadline_at,
    drop column booked_at,
    drop column appointment_at`.execute(db);
}
