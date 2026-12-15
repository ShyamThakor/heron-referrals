import { sql, type Kysely } from 'kysely';
import type { Database } from './types.js';

const guards = '20261214231000_guard_patient_creation';
const leases = '20261214232000_add_extraction_leases';
const snapshots = '20261214233000_preserve_submission_rounds';
const confirmation = '20261215000100_add_referral_field_confirmation';

const deadlines = '20261215000200_add_referral_booking_deadlines';
const deadlineBackfill = '20261215000300_backfill_referral_deadlines';
const partnerKeys = '20261215000400_create_partner_api_keys';
const partnerAttendance = '20261215000500_add_partner_attendance';

const webhooks = '20261215000600_create_webhook_subscriptions';
const deliveries = '20261215000700_create_notification_deliveries';
const live = '20261215000900_enable_live_delivery';
const overdue = '20261215000800_index_overdue_notifications';

const exportsTable = '20261215001000_create_csv_exports';
const receivedIndex = '20261215001100_index_referral_received_reports';
const sessionRevision = '20261215001200_add_user_session_revision';

const loginEmailIndex = '20261215001300_index_login_email';
const reviewedPatient = '20261215001400_add_reviewed_patient_identity';

const triageNoteRound = '20261215001500_add_triage_note_round';

export function missingCutoverMigrations(applied: readonly string[]): string[] {
  return [guards, leases, snapshots, confirmation, deadlines, deadlineBackfill, partnerKeys, partnerAttendance, webhooks, deliveries, overdue, live, exportsTable, receivedIndex, sessionRevision, loginEmailIndex, reviewedPatient, triageNoteRound].filter((name) => !applied.includes(name));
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
  if (pending.has(partnerKeys) && tables.some((table) => table.name === 'partner_api_keys')) {
    incomplete.push(partnerKeys);
  }
  if (pending.has(partnerAttendance) && tables.some((table) => table.name === 'referrals'
    && table.columns.some((column) => ['seen_at', 'appointment_reference'].includes(column.name)))) {
    incomplete.push(partnerAttendance);
  }
  if (pending.has(webhooks) && tables.some((table) => table.name === 'webhook_subscriptions')) {
    incomplete.push(webhooks);
  }
  if (pending.has(deliveries) && tables.some((table) => table.name === 'notification_deliveries')) {
    incomplete.push(deliveries);
  }
  if (pending.has(overdue) && tables.some((table) => table.name === 'referrals'
    && table.columns.some((column) => ['notification_overdue_due', 'overdue_notified_at'].includes(column.name)))) {
    incomplete.push(overdue);
  }
  if (pending.has(exportsTable) && tables.some((table) => table.name === 'csv_exports')) {
    incomplete.push(exportsTable);
  }
  if (pending.has(sessionRevision) && tables.some((table) => table.name === 'users'
    && table.columns.some((column) => column.name === 'session_revision'))) {
    incomplete.push(sessionRevision);
  }
  if (pending.has(reviewedPatient) && tables.some((table) => table.name === 'referrals'
    && table.columns.some((column) => column.name === 'reviewed_patient_identity'))) {
    incomplete.push(reviewedPatient);
  }
  return incomplete;
}
