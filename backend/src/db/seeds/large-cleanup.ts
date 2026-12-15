import { sql, type DeleteResult, type Kysely, type Selectable } from 'kysely';
import { isDeepStrictEqual } from 'node:util';
import type { Database } from '../types.js';
import { demoId, DEMO_NAMESPACE } from './demo-data.js';
import { buildLargeBatch, largeClinicians, largeId, largePatientReferralRange } from './large-data.js';
import {
  countCompletedBatches, ENTITY_TYPE, LargeSeedError, META_ACTION, META_ID, ORGANISATION_ID,
  readBatchMarker, readMetadata, validateRules, type Metadata,
} from './large-seed.js';
import { withCleanup } from './large-lock.js';

const SCAN_SIZE = 500;
type Batch = ReturnType<typeof buildLargeBatch>;
type Counts = {
  patients: number; referrals: number; submissionRounds: number; decisions: number;
  benchmarkRules: number; benchmarkUsers: number; batchMarkers: number; metadataRecords: number;
};

export function parseCleanupArguments(args: string[]) {
  if (!args.length || (args.length === 1 && args[0] === '--dry-run')) return false;
  if (args.length === 1 && args[0] === '--confirm') return true;
  throw new LargeSeedError('Usage: db:seed:large:cleanup [--dry-run | --confirm]');
}

function conflict(message: string): never {
  throw new LargeSeedError(`Large-seed cleanup refused: ${message} No records were changed.`);
}

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function normalise(value: unknown, expected: unknown, field: string): unknown {
  if (typeof expected === 'boolean' && typeof value === 'number') return Boolean(value);
  if ((field === 'date_of_birth' || field === 'letter_date') && value instanceof Date) return value.toISOString().slice(0, 10);
  if (field === 'snapshot' || field.endsWith('_json')) return decode(value);
  return value;
}

function matches(actual: object, expected: object) {
  const fields = actual as Record<string, unknown>;
  return Object.entries(expected).every(([key, value]) =>
    isDeepStrictEqual(normalise(fields[key], value, key), normalise(value, value, key)));
}

function verify<T extends object, E extends object>(
  table: string, actual: T[], expected: E[], key: (row: T | E) => string,
) {
  const found = new Map(actual.map((row) => [key(row), row]));
  for (const row of expected) {
    const id = key(row);
    const existing = found.get(id);
    if (!existing || !matches(existing, row)) conflict(`${table} ${id} is missing, changed or belongs to another organisation.`);
  }
  if (actual.length !== expected.length) conflict(`${table} contains additional application records in a benchmark range.`);
}

const idOf = (row: { id: string }) => row.id;
const roundKey = (row: { referral_id: string; submission_round: number | undefined }) =>
  `${row.referral_id}/${row.submission_round}`;

async function verifyBatch(db: Kysely<Database>, metadata: Metadata, start: number, end: number, batch: Batch, committed: boolean) {
  const org = metadata.organisationId;
  const referralIds = batch.referrals.map(idOf);
  const patientIds = batch.patients.map(idOf);
  const referrals = await db.selectFrom('referrals').selectAll()
    .where('organisation_id', '=', org).where('id', 'in', referralIds).forUpdate().execute();
  const patients = patientIds.length ? await db.selectFrom('patients').selectAll()
    .where('organisation_id', '=', org).where('id', 'in', patientIds).forUpdate().execute() : [];
  if (!committed) {
    if (referrals.length || patients.length) conflict(`reserved rows exist in uncommitted range [${start}, ${end}).`);
    return;
  }

  verify('referrals', referrals, batch.referrals, idOf);
  verify('patients', patients, batch.patients, idOf);
  const rounds = await db.selectFrom('referral_submission_rounds').selectAll()
    .where('organisation_id', '=', org).where('referral_id', 'in', referralIds).limit(batch.rounds.length + 1).forUpdate().execute();
  verify('submission rounds', rounds, batch.rounds, roundKey);
  const decisions = await db.selectFrom('triage_decisions').selectAll()
    .where('organisation_id', '=', org).where('referral_id', 'in', referralIds).limit(batch.decisions.length + 1).forUpdate().execute();
  verify('decisions', decisions, batch.decisions, idOf);

  const [document, extraction, note] = await Promise.all([
    db.selectFrom('referral_documents').select('referral_id').where('organisation_id', '=', org)
      .where('referral_id', 'in', referralIds).limit(1).executeTakeFirst(),
    db.selectFrom('referral_extractions').select('referral_id').where('organisation_id', '=', org)
      .where('referral_id', 'in', referralIds).limit(1).executeTakeFirst(),
    db.selectFrom('triage_notes').select('referral_id').where('organisation_id', '=', org)
      .where('referral_id', 'in', referralIds).limit(1).executeTakeFirst(),
  ]);
  if (document || extraction || note) conflict(`range [${start}, ${end}) has documents, notes or extractions.`);

  if (patientIds.length) {
    // A patient's referrals may straddle seed batches. Only the generator's
    // committed links for these exact patients are allowed.
    const [from, to] = largePatientReferralRange(start, end, metadata.count);
    const candidates = from === start && to === end ? batch : buildLargeBatch(metadata, from, to, metadata.rules);
    const allowed = new Map(candidates.referrals.map((referral) => [referral.id, referral.patient_id]));
    const linked = await db.selectFrom('referrals').select(['id', 'patient_id']).where('organisation_id', '=', org)
      .where('patient_id', 'in', patientIds).limit(allowed.size + 1).forUpdate().execute();
    const external = linked.find((row) => allowed.get(row.id) !== row.patient_id);
    if (external) conflict(`referral ${external.id} outside the benchmark links to a benchmark patient.`);
  }
}

function namesBenchmarkUser(value: unknown): boolean {
  const ids = decode(value);
  return Array.isArray(ids) && ids.some((id) => largeClinicians.includes(id));
}

function snapshotReferencesBenchmark(snapshot: Selectable<Database['referral_submission_rounds']>['snapshot'], ruleIds: Set<string>) {
  const value = decode(snapshot) as Exclude<Selectable<Database['referral_submission_rounds']>['snapshot'], string> | null;
  return (value?.evaluation?.matchedRuleId != null && ruleIds.has(value.evaluation.matchedRuleId))
    || (value?.rule?.id != null && ruleIds.has(value.rule.id))
    || namesBenchmarkUser(value?.evaluation?.eligibleUserIds) || namesBenchmarkUser(value?.rule?.eligibleUserIds);
}

interface ReferenceCounts { referrals: number; rounds: number; decisions: number }
async function checkExternalReferences(db: Kysely<Database>, metadata: Metadata, expected: ReferenceCounts) {
  const org = metadata.organisationId;
  const ruleIds = new Set(metadata.rules.map(idOf));
  let referralReferences = 0;
  let roundReferences = 0;
  // Scan only projected relationship fields, in SQL-bounded keyset pages.
  let lastId = '';
  for (;;) {
    const page = await db.selectFrom('referrals').select(['id', 'deciding_rule_id', 'submitted_by_user_id', 'eligible_user_ids_json'])
      .where('organisation_id', '=', org).where('id', '>', lastId).orderBy('id').limit(SCAN_SIZE).execute();
    for (const row of page) {
      if ((row.deciding_rule_id && ruleIds.has(row.deciding_rule_id))
        || (row.submitted_by_user_id && largeClinicians.includes(row.submitted_by_user_id))
        || namesBenchmarkUser(row.eligible_user_ids_json)) referralReferences++;
    }
    if (page.length < SCAN_SIZE) break;
    lastId = page.at(-1)!.id;
  }
  if (referralReferences !== expected.referrals) conflict('other referrals reference benchmark rules or users.');

  let lastReferral = '';
  let lastRound = 0;
  for (;;) {
    const page = await db.selectFrom('referral_submission_rounds')
      .select(['referral_id', 'submission_round', 'submitted_by_user_id', 'snapshot']).where('organisation_id', '=', org)
      .where((eb) => eb.or([eb('referral_id', '>', lastReferral),
        eb.and([eb('referral_id', '=', lastReferral), eb('submission_round', '>', lastRound)])]))
      .orderBy('referral_id').orderBy('submission_round').limit(SCAN_SIZE).execute();
    for (const row of page) {
      if (largeClinicians.includes(row.submitted_by_user_id) || snapshotReferencesBenchmark(row.snapshot, ruleIds)) roundReferences++;
    }
    if (page.length < SCAN_SIZE) break;
    lastReferral = page.at(-1)!.referral_id;
    lastRound = page.at(-1)!.submission_round;
  }
  if (roundReferences !== expected.rounds) conflict('other submission rounds reference benchmark rules or users.');

  lastId = '';
  for (;;) {
    const page = await db.selectFrom('triage_rules').select(['id', 'eligible_user_ids_json'])
      .where('organisation_id', '=', org).where('id', '>', lastId).orderBy('id').limit(SCAN_SIZE).execute();
    if (page.some((row) => !ruleIds.has(row.id) && namesBenchmarkUser(row.eligible_user_ids_json))) {
      conflict('another triage rule names a benchmark clinician.');
    }
    if (page.length < SCAN_SIZE) break;
    lastId = page.at(-1)!.id;
  }
  const voters = await db.selectFrom('triage_decisions').select((eb) => eb.fn.countAll().as('count'))
    .where('organisation_id', '=', org).where('decided_by_user_id', 'in', largeClinicians).executeTakeFirstOrThrow();
  if (Number(voters.count) !== expected.decisions) conflict('other decisions reference benchmark users.');

  const note = await db.selectFrom('triage_notes').select('id').where('organisation_id', '=', org)
    .where('author_user_id', 'in', largeClinicians).limit(1).executeTakeFirst();
  if (note) conflict('a benchmark user authored a clinical note.');
}

type AuditCursor = { id: string; created_at: Date };

export function cleanupAuditPage(db: Kysely<Database>, organisationId: string, cursor?: AuditCursor) {
  let query = db.selectFrom('audit_logs').select(['id', 'created_at', 'entity_id', 'entity_type', 'actor_user_id', 'action', 'details'])
    .where('organisation_id', '=', organisationId);
  if (cursor) {
    query = query.where((eb) => eb.or([
      eb('created_at', '>', cursor.created_at),
      eb.and([eb('created_at', '=', cursor.created_at), eb('id', '>', cursor.id)]),
    ]));
  }
  return query.orderBy('created_at').orderBy('id').limit(SCAN_SIZE);
}

// The reference is only a lookup hint. Verify the UUID and the already
// validated committed range, so a staff record with a SCALE reference cannot match.
function seededOrdinal(reference: string | null, count: number) {
  const suffix = /^SCALE-([1-9][0-9]*)$/.exec(reference ?? '')?.[1];
  const ordinal = Number(suffix) - 1;
  return Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < count ? ordinal : undefined;
}

async function checkApplicationAudit(db: Kysely<Database>, metadata: Metadata, counts: Counts) {
  const org = metadata.organisationId;
  const ruleIds = new Set(metadata.rules.map(idOf));
  const ruleOrUser = (id: string) => ruleIds.has(id) || largeClinicians.includes(id);
  let cursor: AuditCursor | undefined;
  for (;;) {
    const page = await cleanupAuditPage(db, org, cursor).execute();
    const entityIds = new Set<string>();
    const patientIds = new Set<string>();
    const decisionIds = new Set<string>();
    for (const event of page) {
      if (ruleOrUser(event.entity_id) || (event.actor_user_id && ruleOrUser(event.actor_user_id))) {
        conflict(`audit event ${event.id} references a benchmark rule or user.`);
      }
      entityIds.add(event.entity_id);
      if (event.entity_type !== 'referral') continue;
      const detail = decode(event.details) as Record<string, unknown> | null;
      switch (event.action) {
        case 'referral.patient_linked':
          if (typeof detail?.patientId === 'string') patientIds.add(detail.patientId);
          break;
        case 'referral.submitted':
        case 'referral.resubmitted':
        case 'referral.auto_rejected':
          if (typeof detail?.decidingRuleId === 'string' && ruleIds.has(detail.decidingRuleId)) {
            conflict(`audit event ${event.id} references a benchmark rule in details.decidingRuleId.`);
          }
          break;
        case 'referral.triage_accept':
        case 'referral.triage_reject':
        case 'referral.triage_on_hold':
          if (typeof detail?.decisionId === 'string') decisionIds.add(detail.decisionId);
          break;
      }
    }
    if (page.length === 0) break;

    const patients = await db.selectFrom('patients').select(['id', 'clinic_mrn']).where('organisation_id', '=', org)
      .where('id', 'in', [...new Set([...entityIds, ...patientIds])]).execute();
    for (const { id, clinic_mrn } of patients) {
      const ordinal = seededOrdinal(clinic_mrn, counts.patients);
      if (ordinal !== undefined && id === largeId('patient', ordinal)) {
        const location = patientIds.has(id) ? ' in details.patientId' : '';
        conflict(`application audit history references benchmark patient ${id}${location}.`);
      }
    }

    const decisions = await db.selectFrom('triage_decisions').select(['id', 'referral_id']).where('organisation_id', '=', org)
      .where('id', 'in', [...new Set([...entityIds, ...decisionIds])]).execute();
    const referrals = await db.selectFrom('referrals').select(['id', 'external_reference']).where('organisation_id', '=', org)
      .where('id', 'in', [...new Set([...entityIds, ...decisions.map((row) => row.referral_id)])]).execute();
    const referralOrdinals = new Map<string, number>();
    for (const { id, external_reference } of referrals) {
      const ordinal = seededOrdinal(external_reference, counts.referrals);
      if (ordinal === undefined || id !== largeId('referral', ordinal)) continue;
      if (entityIds.has(id)) conflict(`application audit history references benchmark referral ${id}.`);
      referralOrdinals.set(id, ordinal);
    }
    for (const { id, referral_id } of decisions) {
      const ordinal = referralOrdinals.get(referral_id);
      if (ordinal !== undefined && (id === largeId('decision', ordinal * 2) || id === largeId('decision', ordinal * 2 + 1))) {
        const location = decisionIds.has(id) ? ' in details.decisionId' : '';
        conflict(`application audit history references benchmark decision ${id}${location}.`);
      }
    }

    if (page.length < SCAN_SIZE) break;
    cursor = page.at(-1)!;
  }
}

/** Run on the pinned advisory-lock connection, inside the cleanup transaction. */
export async function cleanupLarge(db: Kysely<Database>, confirm = false): Promise<Counts> {
  const org = ORGANISATION_ID;
  const organisation = await db.selectFrom('organisations').select('id').where('id', '=', org).forUpdate().executeTakeFirst();
  const demo = await db.selectFrom('audit_logs').selectAll().where('organisation_id', '=', org)
    .where('id', '=', demoId('marker', 0)).executeTakeFirst();
  const details = decode(demo?.details) as { namespace?: string } | undefined;
  if (!organisation || demo?.action !== 'seed.demo_completed' || demo.entity_type !== 'organisation'
    || demo.entity_id !== org || details?.namespace !== DEMO_NAMESPACE) conflict('first demo organisation ownership could not be verified.');
  const record = await db.selectFrom('audit_logs').selectAll().where('id', '=', META_ID).forUpdate().executeTakeFirst();
  if (!record || record.organisation_id !== org || record.entity_type !== ENTITY_TYPE
    || record.entity_id !== META_ID || record.action !== META_ACTION || record.actor_user_id !== null) {
    conflict('dataset metadata is missing or has unexpected ownership.');
  }
  const metadata = readMetadata(record.details);
  const completed = await countCompletedBatches(db, metadata);

  await validateRules(db, metadata);
  const rules = await db.selectFrom('triage_rules').select(['id', 'description', 'created_at', 'updated_at'])
    .where('organisation_id', '=', org).where('id', 'in', metadata.rules.map(idOf)).execute();
  if (rules.some((row) => row.description !== 'Synthetic large-seed triage rule' || +row.created_at !== +row.updated_at)) {
    conflict('benchmark rules have been edited.');
  }
  const users = await db.selectFrom('users').select(['id', 'name', 'email', 'timezone', 'role', 'is_active', 'created_at', 'updated_at'])
    .where('organisation_id', '=', org).where('id', 'in', largeClinicians).forUpdate().execute();
  verify('users', users, largeClinicians.map((id, ordinal) => ({
    id, name: `Synthetic Benchmark Clinician ${ordinal + 1}`, email: `benchmark-clinician-${ordinal + 1}@brook.example.org`,
    timezone: metadata.timezone, role: 'clinician', is_active: true,
  })), idOf);
  if (users.some((row) => +row.created_at !== +row.updated_at)) conflict('benchmark users have been edited.');

  const counts: Counts = {
    patients: 0, referrals: 0, submissionRounds: 0, decisions: 0, benchmarkRules: metadata.rules.length,
    benchmarkUsers: largeClinicians.length, batchMarkers: completed, metadataRecords: 1,
  };
  const references: ReferenceCounts = { referrals: 0, rounds: 0, decisions: 0 };
  const ruleIds = new Set(metadata.rules.map(idOf));

  for (let start = 0; start < metadata.count; start += metadata.batchSize) {
    const index = start / metadata.batchSize;
    const end = Math.min(start + metadata.batchSize, metadata.count);
    const committed = index < completed;
    if (committed) {
      const marker = await readBatchMarker(db, metadata, index);
      if (marker.actor !== null) conflict(`completion marker for [${start}, ${end}) has an unexpected actor.`);
    } else {
      const marker = await db.selectFrom('audit_logs').select('id').where('id', '=', largeId('batch', index)).executeTakeFirst();
      if (marker) conflict(`unexpected completion marker for [${start}, ${end}).`);
    }
    const batch = buildLargeBatch(metadata, start, end, metadata.rules);
    await verifyBatch(db, metadata, start, end, batch, committed);
    if (!committed) continue;
    counts.patients += batch.patients.length;
    counts.referrals += batch.referrals.length;
    counts.submissionRounds += batch.rounds.length;
    counts.decisions += batch.decisions.length;
    references.referrals += batch.referrals.filter((row) => (row.deciding_rule_id && ruleIds.has(row.deciding_rule_id))
      || (row.submitted_by_user_id && largeClinicians.includes(row.submitted_by_user_id))
      || namesBenchmarkUser(row.eligible_user_ids_json)).length;
    references.rounds += batch.rounds.filter((row) => largeClinicians.includes(row.submitted_by_user_id)
      || snapshotReferencesBenchmark(row.snapshot, ruleIds)).length;
    references.decisions += batch.decisions.filter((row) => largeClinicians.includes(row.decided_by_user_id)).length;
  }

  await checkExternalReferences(db, metadata, references);
  await checkApplicationAudit(db, metadata, counts);
  if (!confirm) return counts;

  const deleted: Counts = {
    patients: 0, referrals: 0, submissionRounds: 0, decisions: 0,
    benchmarkRules: 0, benchmarkUsers: 0, batchMarkers: 0, metadataRecords: 0,
  };
  function recordDelete(entity: keyof Counts, expected: number, result: DeleteResult) {
    if (result.numDeletedRows !== BigInt(expected)) {
      throw new LargeSeedError(`Expected to delete ${expected} ${entity} rows, but MySQL reported ${result.numDeletedRows}. Cleanup was aborted.`);
    }
    deleted[entity] += Number(result.numDeletedRows);
  }

  const committedEnd = Math.min(completed * metadata.batchSize, metadata.count);
  // Complete each dependency level before deleting patients that may be shared
  // by multiple batches. Markers are deleted in the same transaction.
  for (let start = 0; start < committedEnd; start += metadata.batchSize) {
    const batch = buildLargeBatch(metadata, start, Math.min(start + metadata.batchSize, committedEnd), metadata.rules);
    if (batch.decisions.length) {
      recordDelete('decisions', batch.decisions.length, await db.deleteFrom('triage_decisions').where('organisation_id', '=', org)
        .where('id', 'in', batch.decisions.map(idOf)).executeTakeFirst());
    }
    if (batch.rounds.length) {
      recordDelete('submissionRounds', batch.rounds.length, await db.deleteFrom('referral_submission_rounds')
        .where('organisation_id', '=', org).where('submission_round', '=', 1)
        .where('referral_id', 'in', batch.rounds.map(({ referral_id }) => referral_id)).executeTakeFirst());
    }
    recordDelete('referrals', batch.referrals.length, await db.deleteFrom('referrals').where('organisation_id', '=', org)
      .where('id', 'in', batch.referrals.map(idOf)).executeTakeFirst());
  }
  for (let start = 0; start < committedEnd; start += metadata.batchSize) {
    const { patients } = buildLargeBatch(metadata, start, Math.min(start + metadata.batchSize, committedEnd), metadata.rules);
    if (patients.length) {
      recordDelete('patients', patients.length, await db.deleteFrom('patients').where('organisation_id', '=', org)
        .where('id', 'in', patients.map(idOf)).executeTakeFirst());
    }
    recordDelete('batchMarkers', 1, await db.deleteFrom('audit_logs').where('organisation_id', '=', org)
      .where('id', '=', largeId('batch', start / metadata.batchSize)).executeTakeFirst());
  }
  recordDelete('benchmarkRules', counts.benchmarkRules, await db.deleteFrom('triage_rules').where('organisation_id', '=', org)
    .where('id', 'in', [...ruleIds]).executeTakeFirst());
  recordDelete('benchmarkUsers', counts.benchmarkUsers, await db.deleteFrom('users').where('organisation_id', '=', org)
    .where('id', 'in', largeClinicians).executeTakeFirst());
  recordDelete('metadataRecords', counts.metadataRecords, await db.deleteFrom('audit_logs').where('organisation_id', '=', org)
    .where('id', '=', META_ID).executeTakeFirst());
  if (!isDeepStrictEqual(deleted, counts)) throw new LargeSeedError('Deleted row totals differ from validated totals. Cleanup was aborted.');

  return deleted;
}

/** Explicit transaction control preserves the primary failure even if rollback fails. */
export async function runCleanupTransaction(connection: Kysely<Database>, confirm: boolean) {
  await sql`set transaction isolation level repeatable read`.execute(connection);
  await sql`start transaction`.execute(connection);
  let committed = false;
  return withCleanup(async () => {
    const result = await cleanupLarge(connection, confirm);
    await sql`commit`.execute(connection);
    committed = true;
    return result;
  }, async () => {
    if (!committed) await sql`rollback`.execute(connection);
  }, 'roll back the benchmark cleanup');
}
