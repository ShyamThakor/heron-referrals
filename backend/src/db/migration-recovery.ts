import { sql, type Kysely } from 'kysely';
import type { Database } from './types.js';

const guards = '20261214231000_guard_patient_creation';
const leases = '20261214232000_add_extraction_leases';
const snapshots = '20261214233000_preserve_submission_rounds';
const confirmation = '20261215000100_add_referral_field_confirmation';

const deadlines = '20261215000200_add_referral_booking_deadlines';
const deadlineBackfill = '20261215000300_backfill_referral_deadlines';

export function missingCutoverMigrations(applied: readonly string[]): string[] {
  return [guards, leases, snapshots, confirmation, deadlines, deadlineBackfill].filter((name) => !applied.includes(name));
}

export async function requireCutoverMigrations(db: Kysely<Database>): Promise<void> {
  const applied = await sql<{ name: string }>`select name from kysely_migration`.execute(db);
  const missing = missingCutoverMigrations(applied.rows.map((row) => row.name));
  if (missing.length) {
    console.error('Startup requires recorded migration completion', { missing });
    throw new Error('Required cutover migrations are missing');
  }
}

interface MigrationState {
  name: string;
  executedAt?: Date;
}

interface SchemaTable {
  name: string;
  columns: readonly { name: string }[];
}

export function incompleteHardeningMigrations(
  migrations: readonly MigrationState[],
  tables: readonly SchemaTable[],
): string[] {
  const pending = new Set(migrations.filter((migration) => !migration.executedAt).map((migration) => migration.name));
  const documents = tables.find((table) => table.name === 'referral_documents');
  const leaseColumns = ['processing_token', 'processing_expires_at', 'processing_attempts', 'recovery_after'];
  const incomplete: string[] = [];
  if (pending.has(guards) && tables.some((table) => table.name === 'patient_identity_guards')) {
    incomplete.push(guards);
  }
  if (pending.has(leases) && documents?.columns.some((column) => leaseColumns.includes(column.name))) {
    incomplete.push(leases);
  }
  if (pending.has(snapshots) && tables.some((table) => table.name === 'referral_submission_rounds')) {
    incomplete.push(snapshots);
  }
  if (pending.has(confirmation) && tables.some((table) => table.name === 'referrals'
    && table.columns.some((column) => ['urgency_confirmed', 'specialty_confirmed', 'referring_practice_confirmed'].includes(column.name)))) {
    incomplete.push(confirmation);
  }
  if (pending.has(deadlines) && tables.some((table) => table.name === 'referrals'
    && table.columns.some((column) => ['urgent_deadline_at', 'booked_at', 'appointment_at'].includes(column.name)))) {
    incomplete.push(deadlines);
  }
  return incomplete;
}
