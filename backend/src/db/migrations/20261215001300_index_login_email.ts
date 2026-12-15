import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table users add index users_login_email_idx (email)`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table users drop index users_login_email_idx`.execute(db);
}
