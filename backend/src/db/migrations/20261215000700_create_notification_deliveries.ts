import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table notification_deliveries (
    id char(36) character set ascii collate ascii_bin primary key,
    organisation_id char(36) character set ascii collate ascii_bin not null,
    referral_id char(36) character set ascii collate ascii_bin not null,
    user_id char(36) character set ascii collate ascii_bin null,
    webhook_id char(36) character set ascii collate ascii_bin null,
    webhook_generation int unsigned null,
    event_id char(64) character set ascii collate ascii_bin not null,
    event_type varchar(40) character set ascii collate ascii_bin not null,
    submission_round int unsigned null,
    public_data json null,
    created_at datetime(3) not null,
    status enum('pending','processing','delivered','failed','skipped') not null default 'pending',
    attempts int unsigned not null default 0,
    last_attempt_at datetime(3) null,
    last_http_status smallint unsigned null,
    failure_code varchar(40) character set ascii null,
    next_attempt_at datetime(3) null,
    dispatch_at datetime(3) null,
    lease_token char(36) character set ascii collate ascii_bin null,
    unique key notification_event_user_unique (event_id, user_id),
    unique key notification_event_webhook_unique (event_id, webhook_id),
    key notification_dispatch_idx (dispatch_at, id),
    key notification_webhook_history_idx (organisation_id, webhook_id, created_at, id),
    constraint notification_referral_fk foreign key (organisation_id, referral_id)
      references referrals (organisation_id, id) on delete cascade,
    constraint notification_user_fk foreign key (organisation_id, user_id)
      references users (organisation_id, id) on delete cascade,
    constraint notification_webhook_fk foreign key (organisation_id, webhook_id)
      references webhook_subscriptions (organisation_id, id),
    constraint notification_one_destination check ((user_id is null) <> (webhook_id is null))
  ) engine=InnoDB`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('notification_deliveries').execute();
}
