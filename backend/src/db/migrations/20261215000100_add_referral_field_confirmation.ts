import type { Kysely } from 'kysely';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('referrals')
    .addColumn('urgency_confirmed', 'boolean', (column) => column.notNull().defaultTo(false))
    .addColumn('specialty_confirmed', 'boolean', (column) => column.notNull().defaultTo(false))
    .addColumn('referring_practice_confirmed', 'boolean', (column) => column.notNull().defaultTo(false))
    .execute();
}

export async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('referrals')
    .dropColumn('referring_practice_confirmed')
    .dropColumn('specialty_confirmed')
    .dropColumn('urgency_confirmed')
    .execute();
}
