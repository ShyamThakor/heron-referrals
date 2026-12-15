import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table notification_deliveries drop check notification_one_destination,
    add constraint notification_destination check (
      (event_type = 'referral.updated' and user_id is null and webhook_id is null)
      or (event_type <> 'referral.updated' and ((user_id is null) <> (webhook_id is null)))
    )`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  // MySQL rejects this reversal if live delivery history exists.
  await sql`alter table notification_deliveries drop check notification_destination,
    add constraint notification_one_destination check (
      (user_id is null) <> (webhook_id is null)
    )`.execute(db);
}
