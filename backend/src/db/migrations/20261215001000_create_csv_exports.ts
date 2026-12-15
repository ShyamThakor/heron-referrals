import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`create table csv_exports (
    id char(36) character set ascii collate ascii_bin primary key,
    organisation_id char(36) character set ascii collate ascii_bin not null,
    user_id char(36) character set ascii collate ascii_bin not null,
    query_string varchar(2048) not null,
    status enum('pending','processing','ready','failed','expired') not null default 'pending',
    attempts int unsigned not null default 0,
    lease_token char(36) character set ascii collate ascii_bin null,
    dispatch_at datetime(3) null,
    lease_until datetime(3) null,
    expires_at datetime(3) not null,
    cleanup_at datetime(3) null,
    created_at datetime(3) not null,
    row_count int unsigned null,
    byte_count int unsigned null,
    unique key csv_exports_org_id_unique (organisation_id, id),
    key csv_exports_dispatch_idx (dispatch_at, id),
    key csv_exports_cleanup_idx (cleanup_at, id),
    key csv_exports_owner_idx (organisation_id, user_id, created_at, id),
    key csv_exports_org_status_idx (organisation_id, status),
    constraint csv_exports_user_fk foreign key (organisation_id, user_id) references users (organisation_id, id)
  ) engine=InnoDB`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('csv_exports').execute();
}
