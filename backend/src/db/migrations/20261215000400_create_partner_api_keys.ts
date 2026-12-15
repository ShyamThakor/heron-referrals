import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table partner_api_keys (
    id char(36) character set ascii collate ascii_bin primary key,
    organisation_id char(36) character set ascii collate ascii_bin not null,
    secret_hash binary(32) not null,
    scope enum('read-only', 'read-write') not null,
    created_at datetime(3) not null,
    expires_at datetime(3) null,
    revoked_at datetime(3) null,
    unique key partner_api_keys_hash_unique (secret_hash),
    key partner_api_keys_organisation_idx (organisation_id, id),
    constraint partner_api_keys_organisation_fk foreign key (organisation_id) references organisations (id)
  ) engine=InnoDB`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('partner_api_keys').execute();
}
