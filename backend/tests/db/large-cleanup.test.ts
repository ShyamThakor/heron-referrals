import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Kysely, MysqlDialect, type MysqlPoolConnection, type MysqlQueryResult } from 'kysely';
import { buildDemoDataset, DEMO_AS_OF } from '../../src/db/seeds/demo-data.js';
import { cleanupAuditPage, cleanupLarge, parseCleanupArguments, runCleanupTransaction } from '../../src/db/seeds/large-cleanup.js';
import { largeClinicians, largeId } from '../../src/db/seeds/large-data.js';
import { withLargeSeedLock } from '../../src/db/seeds/large-lock.js';
import { seedLarge } from '../../src/db/seeds/large-seed.js';
import type { Database } from '../../src/db/types.js';
import { auditFor, TestDatabase, user } from '../helpers/database.js';
import { ReferralReviewService } from '../../src/referrals/review-service.js';
import { KyselyPatientMatchingRepository, PatientMatchingService } from '../../src/patients/matching.js';

const asOf = new Date(DEMO_AS_OF);
const [brook, vale] = buildDemoDataset(asOf);
const org = brook!.organisation.id;
const quiet = () => {};
const seedOptions = { count: 22, batchSize: 7, asOf };

type FixtureArgs = ConstructorParameters<typeof TestDatabase>;
function fixture(onInsert?: FixtureArgs[1], onDelete?: FixtureArgs[3]) {
  const tenants = [brook!, vale!];
  return new TestDatabase(structuredClone({
    organisations: tenants.map((tenant) => tenant.organisation),
    organisation_settings: tenants.map((tenant) => tenant.settings),
    referrals: tenants.flatMap((tenant) => tenant.referrals),
    patients: tenants.flatMap((tenant) => tenant.patients),
    triage_rules: tenants.flatMap((tenant) => tenant.rules),
    triage_notes: tenants.map((tenant) => tenant.note),
    referral_submission_rounds: tenants.flatMap((tenant) => tenant.rounds),
    triage_decisions: tenants.flatMap((tenant) => tenant.decisions),
    users: tenants.flatMap((tenant) => tenant.users),
    audit_logs: tenants.map((tenant) => ({
      id: tenant.markerId, organisation_id: tenant.organisation.id, action: 'seed.demo_completed',
      entity_type: 'organisation', entity_id: tenant.organisation.id, created_at: asOf, details: { namespace: 'heron-referrals:demo' },
    })),
  }), (table, rows) => {
    if (table === 'users' || table === 'triage_rules' || table === 'audit_logs') {
      for (const row of rows) {
        row.created_at ??= asOf;
        row.updated_at ??= asOf;
      }
    }
    onInsert?.(table, rows);
  }, undefined, onDelete);
}

const TABLES = ['organisations', 'organisation_settings', 'users', 'patients', 'referrals', 'triage_rules', 'triage_notes',
  'referral_submission_rounds', 'triage_decisions', 'audit_logs', 'referral_documents', 'referral_extractions',
  'patient_identity_guards'] as const;
const snapshot = (db: TestDatabase) => structuredClone(Object.fromEntries(TABLES.map((table) => [table, db.rows(table)])));
const cleanup = (db: TestDatabase, confirm?: boolean) => db.db.transaction().execute((trx) => cleanupLarge(trx, confirm));

it('defaults to dry run and only accepts an explicit standalone confirmation flag', async () => {
  assert.equal(parseCleanupArguments([]), false);
  assert.equal(parseCleanupArguments(['--dry-run']), false);
  assert.equal(parseCleanupArguments(['--confirm']), true);
  for (const args of [['--apply'], ['--confirm', '--dry-run'], ['--confirm=true']]) {
    assert.throws(() => parseCleanupArguments(args), /Usage/);
  }
  const db = fixture(undefined, () => assert.fail('Dry run attempted a delete'));
  const original = snapshot(db);
  await seedLarge(db.db, seedOptions, quiet);
  const before = snapshot(db);
  const counts = await cleanup(db);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(counts, {
    patients: before.patients!.length - original.patients!.length,
    referrals: 22, submissionRounds: before.referral_submission_rounds!.length - original.referral_submission_rounds!.length,
    decisions: before.triage_decisions!.length - original.triage_decisions!.length,
    benchmarkRules: 5, benchmarkUsers: 2, batchMarkers: 4, metadataRecords: 1,
  });
});

it('deletes only benchmark IDs in dependency order with batch-bounded deletes', async () => {
  const deletions: [keyof Database, number][] = [];
  const db = fixture(undefined, (table, rows) => { deletions.push([table, rows.length]); });
  // A matching prefix is not ownership, in either tenant.
  db.rows('referrals').push({ ...brook!.referrals[0], id: 'staff-created', external_reference: 'SCALE-1' });
  db.rows('patients').push({ ...vale!.patients[0], id: 'other-patient', clinic_mrn: 'SCALE-1' });
  db.rows('referrals').push({ ...vale!.referrals[0], id: 'other-referral', patient_id: 'other-patient', external_reference: 'SCALE-1' });
  db.rows('patient_identity_guards').push({ organisation_id: org, identity_key: 'existing-guard' });
  const original = snapshot(db);
  await seedLarge(db.db, seedOptions, quiet);
  const expected = await cleanup(db);
  assert.deepEqual(await cleanup(db, true), expected);
  assert.deepEqual(snapshot(db), original);
  const tables = deletions.map(([name]) => name);
  assert.ok(tables.lastIndexOf('referrals') < tables.indexOf('patients'));
  assert.deepEqual(tables.slice(0, 3), ['triage_decisions', 'referral_submission_rounds', 'referrals']);
  assert.deepEqual(tables.slice(-3), ['triage_rules', 'users', 'audit_logs']);
  assert.ok(deletions.every(([table, count]) => count <= (table === 'triage_decisions' ? 14 : 7)));
});

it('cleans an interrupted seed from its committed prefix and leaves unrelated data intact', async () => {
  const db = fixture((table, rows) => {
    if (table === 'audit_logs' && rows[0]?.id === largeId('batch', 1)) throw new Error('Seed interrupted');
  });
  const original = snapshot(db);
  await assert.rejects(seedLarge(db.db, seedOptions, quiet), /Seed interrupted/);
  const out = await cleanup(db, true);
  assert.equal(out.referrals, 7);
  assert.equal(out.batchMarkers, 1);
  assert.deepEqual(snapshot(db), original);
});

it('refuses missing and corrupted metadata, changed records and missing batch markers', async () => {
  const db = fixture();
  await assert.rejects(cleanup(db, true), /metadata is missing/);
  await seedLarge(db.db, seedOptions, quiet);
  const seeded = snapshot(db);
  const meta = () => db.rows('audit_logs').find(({ id }) => id === largeId('metadata', 0))!;
  const details = meta().details;
  meta().details = JSON.stringify({ ...JSON.parse(details), namespace: 'unexpected' });
  await assert.rejects(cleanup(db, true), /metadata is invalid/);
  meta().details = details;
  const marker = db.rows('audit_logs').find(({ id }) => id === largeId('batch', 3))!;
  db.rows('audit_logs').splice(db.rows('audit_logs').indexOf(marker), 1);
  await assert.rejects(cleanup(db, true), /reserved rows exist in uncommitted range/);
  db.rows('audit_logs').push(marker);
  const referral = db.rows('referrals').find(({ id }) => id === largeId('referral', 0))!;
  referral.version++;
  await assert.rejects(cleanup(db, true), /referrals .* is missing, changed/);
  referral.version--;
  assert.deepEqual(snapshot(db), seeded);
});

for (const type of ['patient link', 'document', 'note', 'relocated decision', 'external historical rule', 'external named clinician', 'audit'] as const) {
  it(`refuses an unexpected ${type} without deleting data`, async () => {
    const db = fixture(undefined, () => assert.fail('Validation failed to block deletion'));
    await seedLarge(db.db, seedOptions, quiet);
    const referralId = largeId('referral', 1);
    switch (type) {
      case 'patient link':
        db.rows('referrals').push({ ...brook!.referrals[0], id: 'external', patient_id: largeId('patient', 0) });
        break;
      case 'document':
        db.rows('referral_documents').push({ organisation_id: org, referral_id: referralId });
        break;
      case 'note':
        db.rows('triage_notes').push({ organisation_id: org, referral_id: referralId });
        break;
      case 'relocated decision': {
        const decision = db.rows('triage_decisions').find(({ id }) => id === largeId('decision', 2))!;
        decision.referral_id = brook!.referrals[0]!.id;
        break;
      }
      case 'external historical rule':
        db.rows('referral_submission_rounds').push({
          organisation_id: org, referral_id: brook!.referrals[0]!.id, submission_round: 1,
          submitted_by_user_id: brook!.users[1]!.id, snapshot: { evaluation: { matchedRuleId: largeId('rule', 0) } },
        });
        break;
      case 'external named clinician':
        db.rows('triage_rules').push({ organisation_id: org, id: 'new-rule', eligible_user_ids_json: JSON.stringify([largeClinicians[0]]) });
        break;
      case 'audit':
        db.rows('audit_logs').push({ id: 'external-audit', organisation_id: org, entity_id: referralId, entity_type: 'referral', action: 'referral.updated', created_at: asOf });
        break;
    }
    const before = snapshot(db);
    await assert.rejects(cleanup(db, true), /cleanup refused/);
    assert.deepEqual(snapshot(db), before);
  });
}

it('rolls back all earlier deletes after a later failure and allows a safe retry', async () => {
  let fail = true;
  const db = fixture(undefined, (table) => {
    if (fail && table === 'patients') throw new Error('Delete failed after referrals');
  });
  const original = snapshot(db);
  await seedLarge(db.db, seedOptions, quiet);
  const before = snapshot(db);
  await assert.rejects(cleanup(db, true), /Delete failed after referrals/);
  assert.deepEqual(snapshot(db), before);
  fail = false;
  await cleanup(db, true);
  assert.deepEqual(snapshot(db), original);
});

it('uses the seed advisory lock for cleanup and preserves a primary error if rollback and release also fail', async (t) => {
  const queries: string[] = [];
  const primary = new Error('Primary cleanup failure');
  const messages = t.mock.method(console, 'error', () => {});
  let lockHeld = false;
  let breakRelease = false;
  const db = new Kysely<Database>({
    dialect: new MysqlDialect({ pool: {
      getConnection(callback) {
        const connection = {
          query(statement: string, _parameters: readonly unknown[], done: (error: unknown, result: MysqlQueryResult) => void) {
            queries.push(statement);
            if (statement.includes('get_lock')) {
              if (lockHeld) return done(null, [{ acquired: 0 }]);
              lockHeld = true;
              return done(null, [{ acquired: 1 }]);
            }
            if (statement.includes('release_lock') && !breakRelease) {
              lockHeld = false;
              return done(null, [{ released: 1 }]);
            }
            if (statement.startsWith('select') && statement.includes('organisations')) return done(primary, []);
            if (statement === 'rollback' || statement.includes('release_lock')) return done(new Error('Cleanup failure'), []);
            return done(null, []);
          },
          release() {},
        } as MysqlPoolConnection;
        callback(null, connection);
      },
      end: (callback) => callback(null),
    } }),
  });
  try {
    let acquired!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { acquired = resolve; });
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const activeSeed = withLargeSeedLock(db, async () => {
      acquired();
      await blocked;
    });
    try {
      await Promise.race([started, activeSeed]);
      await assert.rejects(withLargeSeedLock(db, (connection) => runCleanupTransaction(connection, true)), /acquire the large-seed lock/);
      assert.equal(queries.length, 2);
    } finally {
      finish();
      await activeSeed;
    }
    breakRelease = true;
    await assert.rejects(withLargeSeedLock(db, (connection) => runCleanupTransaction(connection, true)), (error) => error === primary);
    assert.ok(queries.includes('start transaction'));
    assert.ok(queries.includes('rollback'));
    assert.ok(queries.at(-1)?.includes('release_lock'));
    assert.equal(messages.mock.callCount(), 2);
  } finally {
    await db.destroy();
  }
});

it('refuses a historical benchmark patient link recorded by the application after staff relink the referral', async () => {
  const db = fixture(undefined, () => assert.fail('Historical references must prevent any deletion'));
  await seedLarge(db.db, seedOptions, quiet);
  const staffReferral = { ...brook!.referrals[0]!, id: 'staff-referral', patient_id: null };
  db.rows('referrals').push(staffReferral);
  const otherPatient = brook!.patients[0]!.id;
  const coordinator = user(brook!.users[1]!.id, 'coordinator', org);
  const review = new ReferralReviewService(db.db, new PatientMatchingService(new KyselyPatientMatchingRepository(db.db)), auditFor(db));
  // Exercise keyset pagination through audit rows with the same timestamp.
  for (let i = 0; i < 510; i++) db.rows('audit_logs').push({
    id: `audit-${String(i).padStart(4, '0')}`, organisation_id: org, entity_id: staffReferral.id,
    entity_type: 'referral', action: 'referral.updated', created_at: asOf,
  });
  const first = await review.confirmPatient(coordinator, staffReferral.id, {
    patientId: largeId('patient', 0), expectedVersion: staffReferral.version,
  });
  assert.equal(first.patient.id, largeId('patient', 0));
  await review.confirmPatient(coordinator, staffReferral.id, {
    patientId: otherPatient, expectedVersion: staffReferral.version + 1,
  });
  assert.equal(db.rows('referrals').find(({ id }) => id === staffReferral.id)!.patient_id, otherPatient);
  const history = db.rows('audit_logs').filter(({ action, entity_id }) => action === 'referral.patient_linked' && entity_id === staffReferral.id);
  assert.deepEqual(history.map(({ details }) => JSON.parse(details).patientId), [largeId('patient', 0), otherPatient]);
  for (const event of history) event.created_at = asOf;
  // Place the two real application events after the first page of timestamp ties.
  history[0]!.id = 'history-a';
  history[1]!.id = 'history-b';
  const before = snapshot(db);
  await assert.rejects(cleanup(db, true), /audit history references benchmark patient .* in details.patientId/);
  assert.deepEqual(snapshot(db), before);
});

for (const { action, key, id } of [
  { action: 'referral.submitted', key: 'decidingRuleId', id: largeId('rule', 0) },
  { action: 'referral.resubmitted', key: 'decidingRuleId', id: largeId('rule', 0) },
  { action: 'referral.auto_rejected', key: 'decidingRuleId', id: largeId('rule', 4) },
  { action: 'referral.triage_accept', key: 'decisionId', id: largeId('decision', 2) },
  { action: 'referral.triage_reject', key: 'decisionId', id: largeId('decision', 2) },
  { action: 'referral.triage_on_hold', key: 'decisionId', id: largeId('decision', 2) },
]) {
  it(`refuses a benchmark reference through ${action} details.${key}`, async () => {
    const db = fixture(undefined, () => assert.fail('Historical references must prevent any deletion'));
    await seedLarge(db.db, seedOptions, quiet);
    db.rows('audit_logs').push({
      id: 'history', organisation_id: org, entity_id: brook!.referrals[0]!.id, entity_type: 'referral',
      action, details: { [key]: id }, created_at: asOf,
    });
    const before = snapshot(db);
    await assert.rejects(cleanup(db, true), new RegExp(`references benchmark .*details\\.${key}|references a benchmark rule in details\\.${key}`));
    assert.deepEqual(snapshot(db), before);
  });
}

it('preserves nonmatching history, including other tenants and fields on unrelated actions', async () => {
  const db = fixture();
  db.rows('patients').push({ ...brook!.patients[0], id: 'staff-patient', clinic_mrn: 'SCALE-1' });
  const audit = { entity_id: brook!.referrals[0]!.id, entity_type: 'referral', created_at: asOf };
  db.rows('audit_logs').push(
    { ...audit, id: 'foreign', organisation_id: vale!.organisation.id, action: 'referral.patient_linked',
      details: { patientId: largeId('patient', 0) } },
    { ...audit, id: 'unrelated-action', organisation_id: org, action: 'referral.updated',
      details: { patientId: largeId('patient', 0) } },
    { ...audit, id: 'unrelated-patient', organisation_id: org, action: 'referral.patient_linked',
      details: { patientId: 'staff-patient' } },
  );
  // Avoid the seeded MRN unique key while still proving that the reference format alone is not ownership.
  db.rows('patients').at(-1)!.clinic_mrn = 'SCALE-9999';
  const before = snapshot(db);
  await seedLarge(db.db, seedOptions, quiet);
  await cleanup(db, true);
  assert.deepEqual(snapshot(db), before);
});

for (const kind of ['patients', 'batchMarkers', 'metadataRecords'] as const) {
  it(`rolls back and retries when the reported ${kind} deletion count is wrong`, async () => {
    let fail = true;
    const db = fixture(undefined, (table, rows) => {
      if (!fail) return;
      if (kind === 'patients' && table === 'patients') return BigInt(rows.length - 1);
      if (kind === 'batchMarkers' && table === 'audit_logs' && rows[0]?.action === 'seed.large_batch_completed') return 0n;
      if (kind === 'metadataRecords' && table === 'audit_logs' && rows[0]?.action === 'seed.large_started') return 0n;
    });
    const original = snapshot(db);
    await seedLarge(db.db, seedOptions, quiet);
    const before = snapshot(db);
    await assert.rejects(cleanup(db, true), new RegExp(`Expected to delete .* ${kind} rows, but MySQL reported`));
    assert.deepEqual(snapshot(db), before);
    fail = false;
    assert.ok((await cleanup(db, true))[kind] > 0);
    assert.deepEqual(snapshot(db), original);
  });
}

it('compiles the tenant audit scan with a bounded timestamp and ID cursor without a database connection', () => {
  const db = new Kysely<Database>({
    dialect: new MysqlDialect({ pool: {
      getConnection: () => assert.fail('Compiling SQL must not acquire a connection'),
      end: (callback) => callback(null),
    } }),
  });
  const query = cleanupAuditPage(db, org, { created_at: asOf, id: 'cursor-id' }).compile();
  assert.match(query.sql, /where `organisation_id` = \? and \(`created_at` > \? or \(`created_at` = \? and `id` > \?\)\) order by `created_at`, `id` limit \?/);
  assert.deepEqual(query.parameters, [org, asOf, asOf, 'cursor-id', 500]);
});
