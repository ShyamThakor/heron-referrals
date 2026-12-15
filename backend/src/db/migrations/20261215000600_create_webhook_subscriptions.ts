import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table webhook_subscriptions (
    id char(36) character set ascii collate ascii_bin primary key,
    organisation_id char(36) character set ascii collate ascii_bin not null,
    url varchar(2048) character set ascii not null,
    events json not null,
    active boolean not null,
    generation int unsigned not null,
    encrypted_secret varbinary(128) not null,
    previous_encrypted_secret varbinary(128) null,
    secret_activates_at datetime(3) null,
    created_at datetime(3) not null,
    updated_at datetime(3) not null,
    unique key webhook_subscriptions_org_id_unique (organisation_id, id),
    constraint webhook_subscriptions_org_fk foreign key (organisation_id) references organisations (id)
  ) engine=InnoDB`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('webhook_subscriptions').execute();
}
