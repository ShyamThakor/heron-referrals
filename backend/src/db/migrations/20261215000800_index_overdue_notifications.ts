import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals
    add column overdue_notified_at datetime(3) null,
    add column notification_overdue_due datetime(3) generated always as (
      case when overdue_notified_at is null and urgency = 'urgent' and booked_at is null
        and status in ('received','awaiting_triage','on_hold','triaged')
      then urgent_deadline_at end
    ) virtual,
    add index referrals_notification_overdue_idx (notification_overdue_due, id)`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table referrals drop index referrals_notification_overdue_idx,
    drop column notification_overdue_due, drop column overdue_notified_at`.execute(db);
}
