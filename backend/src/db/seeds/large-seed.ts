import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Kysely } from 'kysely';
import { hashPassword } from '../../auth/password.js';
import { isDeadlineDuration, isOrganisationTimezone } from '../../referrals/business-hours.js';
import { parseReferralInstant } from '../../referrals/instant.js';
import type { Database } from '../types.js';
import type { TriageRuleDefinition } from '../../triage/rules-engine.js';
import { DEMO_NAMESPACE, demoId } from './demo-data.js';
import { buildLargeBatch, LARGE_NAMESPACE, largeClinicians, largeId, largeRules, type LargeDataset } from './large-data.js';

const VERSION = 2;
const DEFAULT_COUNT = 200_000;
const DEFAULT_BATCH_SIZE = 500;
export const META_ID = largeId('metadata', 0);
export const ENTITY_TYPE = 'seed_dataset';
export const META_ACTION = 'seed.large_started';
export const BATCH_ACTION = 'seed.large_batch_completed';
export const ORGANISATION_ID = demoId('organisation', 0);

export class LargeSeedError extends Error {}

interface Options {
  count?: number;
  batchSize?: number;
  asOf?: Date;
}

export interface Metadata extends LargeDataset {
  namespace: string;
  version: number;
  count: number;
  batchSize: number;
  rules: TriageRuleDefinition[];
}

export function parseLargeArguments(args: string[]): Options {
  const options: Options = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === '--as-of' && options.asOf === undefined) {
      const date = parseReferralInstant(value);
      if (date && date.getUTCFullYear() >= 1100 && date.getUTCFullYear() <= 9998) {
        options.asOf = date;
        continue;
      }
    }
    if (value && /^[1-9]\d*$/.test(value)) {
      const number = Number(value);
      if (flag === '--count' && options.count === undefined && number <= 1_000_000) {
        options.count = number;
        continue;
      }
      if (flag === '--batch-size' && options.batchSize === undefined && number <= 1_000) {
        options.batchSize = number;
        continue;
      }
    }
    throw new LargeSeedError('Usage: db:seed:large [--count 1–1000000] [--batch-size 1–1000] [--as-of <ISO timestamp with offset, year 1100–9998>]');
  }
  return options;
}

function json(value: Record<string, unknown>): Record<string, unknown> {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export function readMetadata(details: Record<string, unknown>): Metadata {
  let value: Record<string, unknown>;
  try {
    value = json(details);
  } catch {
    throw new LargeSeedError('The large-seed metadata is not valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.namespace !== LARGE_NAMESPACE || (value.version !== 1 && value.version !== VERSION)
    || value.organisationId !== ORGANISATION_ID
    || !Number.isInteger(value.count) || Number(value.count) < 1 || Number(value.count) > 1_000_000
    || !Number.isInteger(value.batchSize) || Number(value.batchSize) < 1 || Number(value.batchSize) > 1_000
    || !parseReferralInstant(value.asOf)
    || !isOrganisationTimezone(value.timezone) || !isDeadlineDuration(value.deadlineHours)
    || value.adminId !== demoId('user', 0) || value.coordinatorId !== demoId('user', 1)
    || value.demoClinicianId !== demoId('user', 2)) {
    throw new LargeSeedError('The large-seed metadata is invalid or uses an incompatible generator version.');
  }
  const metadata = value as unknown as Metadata;
  const generated = largeRules(metadata);
  // Version 1 always used these same fixed definitions, but did not persist them.
  if (metadata.version === 1) return { ...metadata, rules: generated };
  if (!isDeepStrictEqual(metadata.rules, generated)) {
    throw new LargeSeedError('Recorded benchmark rule configuration does not match this generator.');
  }
  return metadata;
}

export async function validateRules(db: Kysely<Database>, metadata: Metadata) {
  const rows = await db.selectFrom('triage_rules').selectAll()
    .where('organisation_id', '=', metadata.organisationId)
    .where('id', 'in', metadata.rules.map(({ id }) => id)).forShare().execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const rule of metadata.rules) {
    const row = byId.get(rule.id);
    if (!row || !row.is_enabled || row.deleted_at !== null) {
      throw new LargeSeedError(`Benchmark rule ${rule.id} is missing, disabled or deleted.`);
    }
    const decoded = (value: unknown): unknown => typeof value === 'string' ? JSON.parse(value) : value;
    const actual: TriageRuleDefinition = {
      id: row.id, name: row.name, sortOrder: row.sort_order, isEnabled: Boolean(row.is_enabled), deletedAt: row.deleted_at,
      conditionLogic: row.condition_logic, conditions: decoded(row.conditions_json) as TriageRuleDefinition['conditions'],
      outcomeType: row.outcome_type, requiredAcceptances: row.required_acceptances, eligibleGroup: row.eligible_group,
      eligibleUserIds: decoded(row.eligible_user_ids_json) as TriageRuleDefinition['eligibleUserIds'],
      priority: row.priority, rejectionReason: row.rejection_reason,
    };
    if (!isDeepStrictEqual(actual, rule)) {
      throw new LargeSeedError(`Benchmark rule ${rule.id} differs from its recorded configuration.`);
    }
  }
}

function requireIds(table: string, ids: readonly string[], rows: readonly { id: string }[], range: string) {
  const found = new Set(rows.map(({ id }) => id));
  const missing = ids.find((id) => !found.has(id));
  if (missing) throw new LargeSeedError(`Committed batch ${range}: ${table} row ${missing} is missing or belongs to another organisation.`);
}

async function validateBatch(db: Kysely<Database>, metadata: Metadata, start: number, end: number) {
  const expected = buildLargeBatch(metadata, start, end, metadata.rules);
  const org = metadata.organisationId;
  const range = `[${start}, ${end})`;
  const referralIds = expected.referrals.map(({ id }) => id);
  const referrals = await db.selectFrom('referrals')
    .select(['id', 'patient_id', 'submitted_by_user_id', 'submission_round'])
    .where('organisation_id', '=', org).where('id', 'in', referralIds).execute();
  requireIds('referrals', referralIds, referrals, range);
  const unlinkedSubmission = referrals.find((row) => row.submission_round > 0 && row.patient_id === null);
  if (unlinkedSubmission) {
    throw new LargeSeedError(`Committed batch ${range}: submitted referral ${unlinkedSubmission.id} has no patient link.`);
  }

  // Keep original synthetic patients in the dataset, while allowing a referral
  // to be relinked to any existing same-tenant patient.
  const patientIds = [...new Set([
    ...expected.patients.map(({ id }) => id),
    ...referrals.flatMap(({ patient_id }) => patient_id === null ? [] : [patient_id]),
  ])];
  if (patientIds.length) requireIds('patients', patientIds, await db.selectFrom('patients').select('id')
    .where('organisation_id', '=', org).where('id', 'in', patientIds).execute(), range);

  // The seed writes exactly round one. Fetch it separately from any subsequent
  // application rounds so the number of returned rows stays bounded.
  const expectedSubmitted = new Set(expected.rounds.map(({ referral_id }) => referral_id));
  if (expected.rounds.length) {
    const rounds = await db.selectFrom('referral_submission_rounds')
      .select(['referral_id', 'submitted_by_user_id', 'snapshot'])
      .where('organisation_id', '=', org).where('submission_round', '=', 1)
      .where('referral_id', 'in', expected.rounds.map(({ referral_id }) => referral_id)).execute();
    const actual = new Map(rounds.map((row) => [row.referral_id, row]));
    for (const round of expected.rounds) {
      const row = actual.get(round.referral_id);
      const snapshot = typeof row?.snapshot === 'string' ? JSON.parse(row.snapshot) : row?.snapshot;
      if (!row || row.submitted_by_user_id !== round.submitted_by_user_id
        || !isDeepStrictEqual(snapshot, JSON.parse(round.snapshot))) {
        throw new LargeSeedError(`Committed batch ${range}: submission round ${round.referral_id}/1 is missing or has a different submitter or snapshot.`);
      }
    }
  }

  for (const row of referrals) {
    if (expectedSubmitted.has(row.id) && (row.submission_round < 1
      || (row.submission_round === 1 && row.submitted_by_user_id !== metadata.coordinatorId))) {
      throw new LargeSeedError(`Committed batch ${range}: referral ${row.id} has an inconsistent current submission.`);
    }
  }
  const currentRounds = referrals.filter((row) => row.submission_round > (expectedSubmitted.has(row.id) ? 1 : 0));
  if (currentRounds.length) {
    const rounds = await db.selectFrom('referral_submission_rounds')
      .select(['referral_id', 'submission_round', 'submitted_by_user_id']).where('organisation_id', '=', org)
      .where((eb) => eb.or(currentRounds.map((row) => eb.and([
        eb('referral_id', '=', row.id), eb('submission_round', '=', row.submission_round),
      ])))).execute();
    const actual = new Map(rounds.map((row) => [row.referral_id, row.submitted_by_user_id]));
    for (const row of currentRounds) {
      if (actual.get(row.id) !== row.submitted_by_user_id) {
        throw new LargeSeedError(`Committed batch ${range}: current submission round ${row.id}/${row.submission_round} is missing or has a different submitter.`);
      }
    }
  }

  if (expected.decisions.length) {
    const decisions = await db.selectFrom('triage_decisions').select(['id', 'referral_id', 'submission_round', 'decided_by_user_id'])
      .where('organisation_id', '=', org).where('id', 'in', expected.decisions.map(({ id }) => id)).execute();
    requireIds('triage_decisions', expected.decisions.map(({ id }) => id), decisions, range);
    const actual = new Map(decisions.map((row) => [row.id, row]));
    for (const decision of expected.decisions) {
      const row = actual.get(decision.id)!;
      if (row.referral_id !== decision.referral_id || row.submission_round !== decision.submission_round
        || row.decided_by_user_id !== decision.decided_by_user_id) {
        throw new LargeSeedError(`Committed batch ${range}: decision ${decision.id} has a different referral, round or voter.`);
      }
    }
  }
}

async function initialise(db: Kysely<Database>, options: Options, now: () => Date): Promise<Metadata> {
  return db.transaction().execute(async (trx) => {
    const organisation = await trx.selectFrom('organisations').select('id').where('id', '=', ORGANISATION_ID)
      .forShare().executeTakeFirst();
    const demo = await trx.selectFrom('audit_logs').selectAll().where('organisation_id', '=', ORGANISATION_ID)
      .where('id', '=', demoId('marker', 0)).executeTakeFirst();
    if (!organisation || demo?.action !== 'seed.demo_completed' || demo.entity_type !== 'organisation'
      || demo.entity_id !== ORGANISATION_ID || json(demo.details).namespace !== DEMO_NAMESPACE) {
      throw new LargeSeedError('The first approved demo organisation is required. Run db:seed:demo first.');
    }

    const existing = await trx.selectFrom('audit_logs').selectAll().where('id', '=', META_ID).executeTakeFirst();
    if (existing && (existing.organisation_id !== ORGANISATION_ID || existing.entity_type !== ENTITY_TYPE
      || existing.entity_id !== META_ID || existing.action !== META_ACTION)) {
      throw new LargeSeedError(`Reserved metadata ID ${META_ID} is occupied by an unexpected record.`);
    }
    const saved = existing && readMetadata(existing.details);
    if (saved && ((options.count !== undefined && options.count !== saved.count)
      || (options.batchSize !== undefined && options.batchSize !== saved.batchSize)
      || (options.asOf !== undefined && options.asOf.toISOString() !== saved.asOf))) {
      throw new LargeSeedError('Resume options differ from the saved count, batch size or reference time.');
    }

    const demoStaff = await trx.selectFrom('users').select(['id', 'role', 'is_active'])
      .where('organisation_id', '=', ORGANISATION_ID)
      .where('id', 'in', [demoId('user', 0), demoId('user', 1), demoId('user', 2)]).execute();
    for (const [ordinal, role] of ['admin', 'coordinator', 'clinician'].entries()) {
      if (!demoStaff.some((user) => user.id === demoId('user', ordinal) && user.role === role && Boolean(user.is_active))) {
        throw new LargeSeedError(`The first demo organisation needs its active seeded ${role} for benchmark assignments.`);
      }
    }
    if (saved) {
      const users = await trx.selectFrom('users').select(['id', 'role', 'is_active'])
        .where('organisation_id', '=', ORGANISATION_ID).where('id', 'in', largeClinicians).execute();
      if (users.length !== largeClinicians.length || users.some((user) => user.role !== 'clinician' || !user.is_active)) {
        throw new LargeSeedError('Existing large-seed metadata has missing or inconsistent benchmark staff.');
      }
      await validateRules(trx, saved);
      return saved;
    }

    const settings = await trx.selectFrom('organisation_settings').selectAll()
      .where('organisation_id', '=', ORGANISATION_ID).executeTakeFirst();
    if (!isOrganisationTimezone(settings?.timezone) || !isDeadlineDuration(settings?.urgent_deadline_business_hours)) {
      throw new LargeSeedError('The demo organisation needs valid timezone and deadline settings.');
    }
    const orphan = await trx.selectFrom('audit_logs').select('id').where('organisation_id', '=', ORGANISATION_ID)
      .where('entity_type', '=', ENTITY_TYPE).where('entity_id', '=', META_ID).limit(1).executeTakeFirst();
    if (orphan) throw new LargeSeedError('Benchmark completion records exist without the dataset metadata.');

    const configuration = {
      namespace: LARGE_NAMESPACE, version: VERSION, organisationId: ORGANISATION_ID,
      count: options.count ?? DEFAULT_COUNT, batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
      asOf: (options.asOf ?? now()).toISOString(), timezone: settings.timezone,
      deadlineHours: settings.urgent_deadline_business_hours,
      adminId: demoId('user', 0), coordinatorId: demoId('user', 1), demoClinicianId: demoId('user', 2),
    };

    const metadata: Metadata = { ...configuration, rules: largeRules(configuration) };

    await trx.insertInto('users').values(await Promise.all(largeClinicians.map(async (id, ordinal) => ({
      id, organisation_id: ORGANISATION_ID, role: 'clinician' as const, is_active: true, name: `Synthetic Benchmark Clinician ${ordinal + 1}`,
      email: `benchmark-clinician-${ordinal + 1}@brook.example.org`, timezone: metadata.timezone,
      password_hash: await hashPassword(randomUUID()),
    })))).execute();
    await trx.insertInto('triage_rules').values(metadata.rules.map((rule) => ({
      id: rule.id, organisation_id: ORGANISATION_ID, name: rule.name, description: 'Synthetic large-seed triage rule',
      sort_order: rule.sortOrder, is_enabled: rule.isEnabled, condition_logic: rule.conditionLogic, conditions_json: JSON.stringify(rule.conditions),
      outcome_type: rule.outcomeType, required_acceptances: rule.requiredAcceptances, eligible_group: rule.eligibleGroup,
      eligible_user_ids_json: rule.eligibleUserIds && JSON.stringify(rule.eligibleUserIds),
      priority: rule.priority, rejection_reason: rule.rejectionReason, deleted_at: null,
    }))).execute();
    await trx.insertInto('audit_logs').values({
      id: META_ID, organisation_id: ORGANISATION_ID, actor_user_id: null, entity_type: ENTITY_TYPE,
      entity_id: META_ID, action: META_ACTION, details: JSON.stringify(metadata),
    }).execute();
    return metadata;
  });
}

export async function countCompletedBatches(db: Kysely<Database>, metadata: Metadata) {
  const markerCount = await db.selectFrom('audit_logs').select((eb) => eb.fn.countAll().as('count'))
    .where('organisation_id', '=', ORGANISATION_ID).where('entity_type', '=', ENTITY_TYPE)
    .where('entity_id', '=', META_ID).where('action', '=', BATCH_ACTION).executeTakeFirstOrThrow();
  const completedBatches = Number(markerCount.count);
  if (completedBatches > Math.ceil(metadata.count / metadata.batchSize)) {
    throw new LargeSeedError('Large-seed completion records exceed the saved dataset size.');
  }
  return completedBatches;
}

export async function readBatchMarker(db: Kysely<Database>, metadata: Metadata, batch: number) {
  const start = batch * metadata.batchSize;
  const end = Math.min(start + metadata.batchSize, metadata.count);
  const marker = await db.selectFrom('audit_logs').selectAll().where('id', '=', largeId('batch', batch)).executeTakeFirst();
  const details = marker && json(marker.details);
  if (marker?.organisation_id !== ORGANISATION_ID || marker.entity_type !== ENTITY_TYPE || marker.entity_id !== META_ID
    || marker.action !== BATCH_ACTION || details?.version !== metadata.version || details.start !== start || details.end !== end) {
    throw new LargeSeedError(`Unexpected or missing completion record for batch [${start}, ${end}).`);
  }
  return { id: marker.id, actor: marker.actor_user_id, start, end };
}

/** Call on the connection holding the large-seed advisory lock. */
export async function seedLarge(
  db: Kysely<Database>, options: Options, progress: (completed: number, total: number) => void,
  now: () => Date = () => new Date(),
) {
  const metadata = await initialise(db, options, now);
  const completedBatches = await countCompletedBatches(db, metadata);
  // Validate the whole recorded prefix before attempting another insert.
  for (let batch = 0; batch < completedBatches; batch++) {
    const { start, end } = await readBatchMarker(db, metadata, batch);
    await db.transaction().execute((trx) => validateBatch(trx, metadata, start, end));
  }

  const resumeAt = Math.min(completedBatches * metadata.batchSize, metadata.count);
  progress(resumeAt, metadata.count);
  for (let start = resumeAt; start < metadata.count; start += metadata.batchSize) {
    const end = Math.min(start + metadata.batchSize, metadata.count);
    const batch = buildLargeBatch(metadata, start, end, metadata.rules);
    try {
      await db.transaction().execute(async (trx) => {
        // Match rule edits: lock the organisation before touching benchmark rule rows.
        await trx.selectFrom('organisations').select('id').where('id', '=', metadata.organisationId)
          .forShare().executeTakeFirstOrThrow();
        await validateRules(trx, metadata);
        if (batch.patients.length) await trx.insertInto('patients').values(batch.patients).execute();
        await trx.insertInto('referrals').values(batch.referrals).execute();
        if (batch.rounds.length) await trx.insertInto('referral_submission_rounds').values(batch.rounds).execute();
        if (batch.decisions.length) await trx.insertInto('triage_decisions').values(batch.decisions).execute();
        await trx.insertInto('audit_logs').values({
          id: largeId('batch', start / metadata.batchSize), organisation_id: ORGANISATION_ID, actor_user_id: null,
          entity_type: ENTITY_TYPE, entity_id: META_ID, action: BATCH_ACTION, details: JSON.stringify({ start, end, version: metadata.version }),
        }).execute();
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        throw new LargeSeedError(`Duplicate key in large-seed batch [${start}, ${end}). Check reserved IDs and references before resuming.`, { cause: error });
      }
      throw error;
    }
    progress(end, metadata.count);
  }
  return metadata;
}
