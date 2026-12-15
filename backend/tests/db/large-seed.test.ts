import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Kysely, MysqlDialect, sql, type MysqlPoolConnection, type MysqlQueryResult } from 'kysely';
import { bookingDetails } from '../../src/referrals/booking.js';
import { calculateBusinessDeadline } from '../../src/referrals/business-hours.js';
import { buildDemoDataset, DEMO_AS_OF, demoId } from '../../src/db/seeds/demo-data.js';
import { buildLargeBatch, largeClinicians, largeId, type LargeDataset } from '../../src/db/seeds/large-data.js';
import { parseLargeArguments, seedLarge } from '../../src/db/seeds/large-seed.js';
import { withLargeSeedLock } from '../../src/db/seeds/large-lock.js';
import type { Database, SubmissionSnapshot } from '../../src/db/types.js';
import { TestDatabase } from '../helpers/database.js';

const demo = buildDemoDataset(new Date(DEMO_AS_OF))[0]!;
const dataset: LargeDataset = {
  organisationId: demo.organisation.id, asOf: DEMO_AS_OF, timezone: 'Europe/London', deadlineHours: 48,
  adminId: demo.users[0]!.id, coordinatorId: demo.users[1]!.id, demoClinicianId: demo.users[2]!.id,
};
const asOf = new Date(dataset.asOf);

function fixture(
  beforeInsert?: ConstructorParameters<typeof TestDatabase>[1],
  afterSelect?: ConstructorParameters<typeof TestDatabase>[2],
) {
  return new TestDatabase({
    organisations: [demo.organisation, { id: demoId('organisation', 1000), name: 'Other tenant' }],
    organisation_settings: [demo.settings],
    users: demo.users,
    referrals: demo.referrals,
    audit_logs: [{
      id: demo.markerId, organisation_id: demo.organisation.id, action: 'seed.demo_completed',
      entity_type: 'organisation', entity_id: demo.organisation.id, details: { namespace: 'heron-referrals:demo' },
    }],
  }, beforeInsert, afterSelect);
}

it('parses bounded options and rejects invalid or duplicate arguments', () => {
  assert.deepEqual(parseLargeArguments([]), {});
  assert.deepEqual(parseLargeArguments(['--count', '13', '--batch-size', '3', '--as-of', DEMO_AS_OF]),
    { count: 13, batchSize: 3, asOf });
  for (const args of [['--count', '0'], ['--count', '1000001'], ['--batch-size', '1001'],
    ['--batch-size', '1.5'], ['--count', '1', '--count', '2'], ['--as-of', 'tomorrow'], ['--unknown']]) {
    assert.throws(() => parseLargeArguments(args), /Usage/);
  }
});

it('generates deterministic, partition-independent data with the target distributions and timestamp ties', () => {
  const batch = buildLargeBatch(dataset, 0, 1000);
  const split = [buildLargeBatch(dataset, 0, 503), buildLargeBatch(dataset, 503, 1000)];
  for (const key of ['patients', 'referrals', 'rounds', 'decisions'] as const) {
    assert.deepEqual(batch[key], [...split[0]![key], ...split[1]![key]]);
  }
  assert.notEqual(largeId('referral', 0), demoId('referral', 0));
  assert.notEqual(largeId('referral', 0), largeId('patient', 0));
  assert.equal(batch.patients.length, 500);
  assert.equal(new Set(batch.referrals.map(({ id }) => id)).size, 1000);
  const count = (value: string) => batch.referrals.filter((row) => row.status === value || row.urgency === value).length;
  assert.deepEqual(['received', 'awaiting_triage', 'on_hold', 'rejected', 'triaged', 'booked', 'seen'].map(count),
    [80, 170, 50, 50, 150, 250, 250]);
  assert.deepEqual(['routine', 'soon', 'urgent'].map(count), [750, 180, 70]);
  assert.equal(new Set(batch.referrals.map(({ specialty }) => specialty)).size, 6);
  assert.ok(batch.referrals.some((row) => row.patient_id === null && row.status === 'received'));
  assert.ok(batch.referrals.some((row) => +asOf - +row.received_at > 700 * 86_400_000));
  assert.ok(new Set(batch.referrals.map(({ received_at }) => +received_at)).size < 1000);
  assert.ok(new Set(batch.referrals.map(({ updated_at }) => +updated_at)).size < 1000);
  assert.ok(new Set(batch.referrals.flatMap(({ patient_id }) => patient_id ? [patient_id] : [])).size < 1000);
});

it('generates tenant-safe references, valid voters, and coherent workflow dates', () => {
  const { patients, referrals, rounds, decisions } = buildLargeBatch(dataset, 0, 500);
  const patientsById = new Set(patients.map(({ id }) => id));
  const approvalGroups = new Set<string>();
  let partial = false;
  let historicalDemoVoter = false;
  for (const row of [...patients, ...referrals, ...rounds, ...decisions]) assert.equal(row.organisation_id, dataset.organisationId);
  for (const row of referrals) {
    if (row.patient_id) assert.ok(patientsById.has(row.patient_id));
    assert.ok(row.received_at <= row.updated_at && row.updated_at <= asOf);
    const round = rounds.find(({ referral_id }) => referral_id === row.id);
    const votes = decisions.filter(({ referral_id }) => referral_id === row.id);
    if (!round) {
      assert.equal(row.status, 'received');
      assert.equal(votes.length, 0);
    } else {
      const { evaluation } = JSON.parse(round.snapshot) as SubmissionSnapshot;
      assert.equal(round.submitted_by_user_id, dataset.coordinatorId);
      assert.equal(round.submission_round, row.submission_round);
      assert.equal(evaluation.matchedRuleId, row.deciding_rule_id);
      if (evaluation.eligibleGroup) approvalGroups.add(evaluation.eligibleGroup);
      assert.equal(new Set(votes.map(({ decided_by_user_id }) => decided_by_user_id)).size, votes.length);
      for (const vote of votes) {
        assert.equal(vote.submission_round, round.submission_round);
        assert.ok(vote.decided_at! > round.submitted_at);
        const eligible = evaluation.eligibleGroup === 'all_admins' ? [dataset.adminId]
          : evaluation.eligibleUserIds ?? [dataset.demoClinicianId, ...largeClinicians];
        assert.ok(eligible.includes(vote.decided_by_user_id));
      }
      if (row.status === 'awaiting_triage' && votes.length) {
        assert.ok(votes.length < row.required_acceptances!);
        partial = true;
      }
      if (row.status === 'rejected') {
        assert.equal(votes.length, evaluation.outcomeType === 'auto_reject' ? 0 : 1);
      }
      if (row.triaged_at) {
        assert.equal(votes.filter(({ decision }) => decision === 'accept').length, row.required_acceptances);
        historicalDemoVoter ||= votes.some(({ decided_by_user_id }) => decided_by_user_id === dataset.demoClinicianId);
      }
    }
    if (row.booked_at) {
      assert.ok(row.triaged_at! < row.booked_at && row.booked_at < row.appointment_at!);
      assert.equal(row.appointment_at! < asOf, row.status === 'seen');
      assert.equal(bookingDetails(row, asOf).overdue, false);
    }
    if (row.urgency === 'urgent' && row.urgency_confirmed) {
      assert.deepEqual(row.urgent_deadline_at, calculateBusinessDeadline(row.received_at, dataset.timezone, dataset.deadlineHours));
    } else assert.equal(row.urgent_deadline_at, null);
  }
  assert.deepEqual([...approvalGroups].sort(), ['all_admins', 'all_clinicians', 'named_users']);
  assert.ok(partial && historicalDemoVoter);
});

it('rolls back a failed batch and resumes committed ranges without overwriting edits', async () => {
  let fail = true;
  const db = fixture((table, rows) => {
    if (fail && table === 'audit_logs' && rows[0]?.id === largeId('batch', 1)) throw new Error('Injected write failure');
  });
  const progress: number[] = [];
  const report = (completed: number) => progress.push(completed);
  await assert.rejects(seedLarge(db.db, { count: 13, batchSize: 5 }, report, () => asOf), /Injected write failure/);
  assert.deepEqual(progress, [0, 5]);
  assert.equal(db.rows('referrals').length, 29);
  assert.equal(db.rows('patients').length, 5);
  const firstBatch = buildLargeBatch(dataset, 0, 5);
  assert.deepEqual(db.rows('referral_submission_rounds'), firstBatch.rounds);
  assert.deepEqual(db.rows('triage_decisions'), firstBatch.decisions);
  assert.equal(db.rows('audit_logs').filter(({ action }) => action === 'seed.large_batch_completed').length, 1);
  db.rows('referrals')[24]!.referring_practice = 'User edit';
  fail = false;
  const metadata = await seedLarge(db.db, {}, report, () => new Date('2027-01-01T12:00:00Z'));
  assert.equal(metadata.asOf, DEMO_AS_OF);
  assert.deepEqual(progress, [0, 5, 5, 10, 13]);
  assert.equal(db.rows('referrals').length, 37);
  assert.equal(db.rows('referrals')[24]!.referring_practice, 'User edit');
  assert.equal(db.rows('audit_logs').filter(({ action }) => action === 'seed.large_batch_completed').length, 3);
  const snapshot = structuredClone(db.rows('referrals'));
  await seedLarge(db.db, {}, report);
  assert.deepEqual(db.rows('referrals'), snapshot);
  for (const options of [{ count: 12 }, { batchSize: 4 }, { asOf: new Date('2027-01-01T12:00:00Z') }]) {
    await assert.rejects(seedLarge(db.db, options, report), /Resume options differ/);
  }
  assert.deepEqual(db.rows('referrals').slice(0, 24), demo.referrals);
});

it('rejects missing demo ownership, reserved keys and unexpected completion ranges', async () => {
  const options = { count: 4, batchSize: 2, asOf };
  const report = () => {};
  await assert.rejects(seedLarge(new TestDatabase().db, options, report), /first approved demo organisation/);

  const db = fixture((table, rows) => {
    if (table === 'referrals' && rows.some(({ id }) => id === largeId('referral', 2))) {
      throw Object.assign(new Error('Duplicate seed key'), { code: 'ER_DUP_ENTRY' });
    }
  });
  await assert.rejects(seedLarge(db.db, options, report), /Duplicate key in large-seed batch \[2, 4\)/);
  assert.equal(db.rows('referrals').length, 26);
  const marker = db.rows('audit_logs').find(({ id }) => id === largeId('batch', 0))!;
  marker.id = largeId('batch', 1);
  await assert.rejects(seedLarge(db.db, options, report), /Unexpected or missing completion record/);
  assert.equal(db.rows('referrals').length, 26);

  const occupied = fixture();
  occupied.rows('audit_logs').push({ id: largeId('metadata', 0), organisation_id: demoId('organisation', 1000) });
  await assert.rejects(seedLarge(occupied.db, options, report), /Reserved metadata ID/);
  assert.equal(occupied.rows('users').length, 4);
});

it('pins the lock and work to one connection, rejects contention and releases after failure', async () => {
  let owner: number | undefined;
  let connections = 0;
  const queries: [number, string][] = [];
  const db = new Kysely<Database>({
    dialect: new MysqlDialect({ pool: {
      getConnection(callback) {
        const id = ++connections;
        const connection = {
          query(statement: string, _parameters: readonly unknown[], done: (error: unknown, result: MysqlQueryResult) => void) {
            queries.push([id, statement]);
            if (statement.includes('get_lock')) {
              if (owner !== undefined) return done(null, [{ acquired: 0 }]);
              owner = id;
              return done(null, [{ acquired: 1 }]);
            }
            if (statement.includes('release_lock')) {
              assert.equal(owner, id);
              owner = undefined;
              return done(null, [{ released: 1 }]);
            }
            done(null, []);
          },
          release() {},
        } as MysqlPoolConnection;
        callback(null, connection);
      },
      end: (callback) => callback(null),
    } }),
  });
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const first = withLargeSeedLock(db, async (connection) => {
    await connection.transaction().execute(async (trx) => { await sql`select 1`.execute(trx); });
    start();
    await blocked;
    throw new Error('First seed failed');
  });
  try {
    await Promise.race([started, first]);
    await assert.rejects(withLargeSeedLock(db, async () => assert.fail('Unexpected concurrent writer')), /acquire the large-seed lock/);
    finish();
    await assert.rejects(first, /First seed failed/);
    assert.equal(owner, undefined);
    assert.equal(await withLargeSeedLock(db, async () => 'retry'), 'retry');
    assert.deepEqual(queries.slice(0, 6).map(([id]) => id), [1, 1, 1, 1, 2, 1]);
  } finally {
    finish();
    await first.catch(() => {});
    await db.destroy();
  }
});

const validationOptions = { count: 12, batchSize: 5, asOf };
const earlyBatch = buildLargeBatch(dataset, 0, 5);
const firstReferral = earlyBatch.referrals[0]!;
const firstRound = earlyBatch.rounds[0]!;
const firstDecision = earlyBatch.decisions[0]!;
const quiet = () => {};

for (const { table, key, message, partial } of [
  { table: 'referrals', key: { id: firstReferral.id }, message: /Committed batch \[0, 5\): referrals row .* is missing/, partial: false },
  { table: 'patients', key: { id: earlyBatch.patients[0]!.id }, message: /Committed batch \[0, 5\): patients row .* is missing/, partial: true },
  { table: 'referral_submission_rounds', key: { referral_id: firstRound.referral_id, submission_round: 1 },
    message: /Committed batch \[0, 5\): submission round .* is missing/, partial: true },
  { table: 'triage_decisions', key: { id: firstDecision.id }, message: /Committed batch \[0, 5\): triage_decisions row .* is missing/, partial: false },
] as const) {
  it(`detects missing committed ${table} with its marker retained on a ${partial ? 'partial resume' : 'complete rerun'}`, async () => {
    const db = fixture((name, rows) => {
      if (partial && name === 'audit_logs' && rows[0]?.id === largeId('batch', 1)) throw new Error('Interrupted');
    });
    if (partial) await assert.rejects(seedLarge(db.db, validationOptions, quiet), /Interrupted/);
    else await seedLarge(db.db, validationOptions, quiet);
    const rows = db.rows(table);
    const index = rows.findIndex((row) => Object.entries(key).every(([column, value]) => row[column] === value));
    assert.ok(index >= 0);
    rows.splice(index, 1);
    const markers = structuredClone(db.rows('audit_logs'));
    const referrals = structuredClone(db.rows('referrals'));
    await assert.rejects(seedLarge(db.db, {}, () => assert.fail('Must validate before reporting progress')), message);
    assert.deepEqual(db.rows('audit_logs'), markers);
    assert.deepEqual(db.rows('referrals'), referrals);
  });
}

it('rejects wrong ownership and mislinked historical decisions', async () => {
  const db = fixture();
  await seedLarge(db.db, validationOptions, quiet);
  const referral = db.rows('referrals').find(({ id }) => id === firstReferral.id)!;
  referral.organisation_id = demoId('organisation', 1000);
  await assert.rejects(seedLarge(db.db, {}, quiet), /referrals row .* belongs to another organisation/);
  db.rows('referrals').find(({ id }) => id === firstReferral.id)!.organisation_id = dataset.organisationId;
  const decision = db.rows('triage_decisions').find(({ id }) => id === firstDecision.id)!;
  decision.decided_by_user_id = demo.users[3]!.id;
  await assert.rejects(seedLarge(db.db, {}, quiet), /decision .* has a different referral, round or voter/);
});

it('preserves edits, patient relinks and added rounds with batch-bounded validation reads', async () => {
  let validating = false;
  const reads: [string, number][] = [];
  const db = fixture(undefined, (table, count) => {
    if (validating) reads.push([table, count]);
  });
  await seedLarge(db.db, { count: 31, batchSize: 5, asOf }, quiet);
  const referral = db.rows('referrals').find(({ id }) => id === firstRound.referral_id)!;
  const newPatient = { id: 'user-created-patient', organisation_id: dataset.organisationId };
  db.rows('patients').push(newPatient);
  referral.patient_id = newPatient.id;
  referral.referring_practice = 'Staff edit';
  referral.status = 'awaiting_triage';
  referral.submission_round = 41;
  for (let round = 2; round <= 41; round++) {
    db.rows('referral_submission_rounds').push({ ...firstRound, submission_round: round });
  }
  db.rows('triage_decisions').push({ ...firstDecision, id: 'additional-decision', submission_round: 40 });
  const saved = structuredClone(referral);
  validating = true;
  await seedLarge(db.db, {}, quiet);
  assert.deepEqual(db.rows('referrals').find(({ id }) => id === referral.id), saved);
  assert.equal(db.rows('referral_submission_rounds').filter(({ referral_id }) => referral_id === referral.id).length, 41);
  assert.ok(db.rows('triage_decisions').some(({ id }) => id === 'additional-decision'));
  for (const table of ['referrals', 'patients', 'referral_submission_rounds', 'triage_decisions']) {
    const counts = reads.filter(([name]) => name === table).map(([, count]) => count);
    assert.ok(counts.length > 1);
    assert.ok(counts.every((count) => count <= 10), `${table} returned more than two rows per batch item`);
  }
});

for (const drift of [
  { label: 'configuration change', change: { required_acceptances: 2 }, message: /differs from its recorded configuration/ },
  { label: 'disable', change: { is_enabled: false }, message: /missing, disabled or deleted/ },
  { label: 'soft deletion', change: { deleted_at: asOf }, message: /missing, disabled or deleted/ },
]) {
  it(`rejects benchmark rule ${drift.label} between batches without overwriting it`, async () => {
    let interrupted = true;
    const db = fixture((table, rows) => {
      if (interrupted && table === 'audit_logs' && rows[0]?.id === largeId('batch', 1)) throw new Error('Interrupted');
    });
    await assert.rejects(seedLarge(db.db, validationOptions, quiet), /Interrupted/);
    interrupted = false;
    const rule = db.rows('triage_rules').find(({ id }) => id === largeId('rule', 0))!;
    Object.assign(rule, drift.change);
    const expected = structuredClone({
      rules: db.rows('triage_rules'), referrals: db.rows('referrals'), markers: db.rows('audit_logs'),
    });
    await assert.rejects(seedLarge(db.db, {}, quiet), drift.message);
    assert.deepEqual({
      rules: db.rows('triage_rules'), referrals: db.rows('referrals'), markers: db.rows('audit_logs'),
    }, expected);
  });
}

it('validates version-one batches against their fixed definitions and can resume them', async () => {
  let interrupted = true;
  const db = fixture((table, rows) => {
    if (interrupted && table === 'audit_logs' && rows[0]?.id === largeId('batch', 1)) throw new Error('Interrupted');
  });
  await assert.rejects(seedLarge(db.db, validationOptions, quiet), /Interrupted/);
  interrupted = false;
  const metadata = db.rows('audit_logs').find(({ action }) => action === 'seed.large_started')!;
  const { rules, ...legacy } = JSON.parse(metadata.details);
  assert.equal(rules.length, 5);
  metadata.details = JSON.stringify({ ...legacy, version: 1 });
  const first = db.rows('audit_logs').find(({ id }) => id === largeId('batch', 0))!;
  first.details = JSON.stringify({ ...JSON.parse(first.details), version: 1 });
  const progress: number[] = [];
  await seedLarge(db.db, {}, (completed) => progress.push(completed));
  assert.deepEqual(progress, [5, 10, 12]);
  assert.ok(db.rows('audit_logs').filter(({ action }) => action === 'seed.large_batch_completed')
    .every(({ details }) => JSON.parse(details).version === 1));
});

it('rechecks rules before the next transaction during an invocation', async () => {
  const db = fixture();
  await assert.rejects(seedLarge(db.db, validationOptions, (completed) => {
    if (completed === 5) db.rows('triage_rules').find(({ id }) => id === largeId('rule', 0))!.is_enabled = false;
  }), /missing, disabled or deleted/);
  assert.equal(db.rows('referrals').length, demo.referrals.length + 5);
  assert.equal(db.rows('audit_logs').filter(({ action }) => action === 'seed.large_batch_completed').length, 1);
});

it('rejects a seeded submission that loses its patient link', async () => {
  const db = fixture();
  await seedLarge(db.db, validationOptions, quiet);
  const lookup = () => db.rows('referrals').find(({ id }) => id === firstRound.referral_id)!;
  assert.ok(lookup().patient_id);
  lookup().patient_id = null;
  await assert.rejects(seedLarge(db.db, {}, quiet), new RegExp(`submitted referral ${firstRound.referral_id} has no patient link`));
  assert.equal(lookup().patient_id, null);
});

it('allows unlinked intake until it is submitted and rejects loss of the patient link afterward', async () => {
  const db = fixture();
  await seedLarge(db.db, validationOptions, quiet);
  const lookup = () => db.rows('referrals').find(({ id }) => id === firstReferral.id)!;
  assert.equal(lookup().submission_round, 0);
  lookup().patient_id = null;
  await seedLarge(db.db, {}, quiet);
  assert.equal(lookup().patient_id, null);

  Object.assign(lookup(), {
    status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: dataset.coordinatorId,
    patient_id: earlyBatch.patients[0]!.id,
  });
  db.rows('referral_submission_rounds').push({ ...firstRound, referral_id: firstReferral.id });
  await seedLarge(db.db, {}, quiet);
  lookup().patient_id = null;
  await assert.rejects(seedLarge(db.db, {}, quiet), new RegExp(`submitted referral ${firstReferral.id} has no patient link`));
  assert.equal(lookup().patient_id, null);
});

it('locks the organisation before benchmark rules at initialisation and before every batch insert', async () => {
  const db = fixture((table, rows) => {
    if (table === 'audit_logs' && rows[0]?.action === 'seed.large_batch_completed') {
      assert.deepEqual(db.locks.slice(-2), ['organisations', 'triage_rules']);
    }
  });
  await seedLarge(db.db, { count: 6, batchSize: 5, asOf }, quiet);
  assert.deepEqual(db.locks, ['organisations', 'organisations', 'triage_rules', 'organisations', 'triage_rules']);

  db.locks.length = 0;
  await seedLarge(db.db, {}, quiet);
  assert.deepEqual(db.locks, ['organisations', 'triage_rules']);
});
