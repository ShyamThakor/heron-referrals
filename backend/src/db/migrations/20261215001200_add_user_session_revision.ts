import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await sql`alter table users add column session_revision int unsigned not null default 0`.execute(db);
}

export async function down(db: Kysely<Database>): Promise<void> {
  await sql`alter table users drop column session_revision`.execute(db);
}
