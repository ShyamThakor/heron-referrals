import assert from 'node:assert/strict';
import { it } from 'node:test';
import { verifyPassword } from '../../src/auth/password.js';
import type { SubmissionSnapshot } from '../../src/db/types.js';
import { buildDemoDataset, DEMO_AS_OF, DEMO_PASSWORD, demoId } from '../../src/db/seeds/demo-data.js';
import { DemoSeedConflict, parseDemoArguments, seedDemo } from '../../src/db/seeds/demo-seed.js';
import { bookingDetails } from '../../src/referrals/booking.js';
import { calculateBusinessDeadline, isOrganisationTimezone } from '../../src/referrals/business-hours.js';
import { validRuleConditions, validRuleOutcome } from '../../src/triage/rules-engine.js';
import { TestDatabase } from '../helpers/database.js';

const asOf = new Date(DEMO_AS_OF);

it('generates repeatable fixtures and validates explicit reference instants', () => {
  assert.deepEqual(buildDemoDataset(asOf), buildDemoDataset(new Date(DEMO_AS_OF)));
  assert.match(demoId('organisation', 0), /^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.notEqual(demoId('organisation', 0), demoId('user', 0));
  assert.notEqual(demoId('organisation', 0), demoId('organisation', 1));
  assert.equal(parseDemoArguments([]).toISOString(), DEMO_AS_OF);
  assert.equal(parseDemoArguments(['--as-of', '2026-12-15T17:30:00+05:30']).toISOString(), DEMO_AS_OF);
  for (const args of [['--as-of'], ['--as-of', 'tomorrow'], ['--as-of', '2026-02-30T12:00:00Z'],
    ['--as-of', '2026-12-15T12:00:00'], ['--count', '200000']]) {
    assert.throws(() => parseDemoArguments(args), /Usage/);
  }
  const later = buildDemoDataset(new Date('2027-01-01T12:00:00Z'));
  const original = buildDemoDataset(asOf);
  assert.deepEqual(later.map((tenant) => tenant.referrals.map(({ id }) => id)),
    original.map((tenant) => tenant.referrals.map(({ id }) => id)));
  assert.notDeepEqual(later[0]!.referrals[0]!.received_at, original[0]!.referrals[0]!.received_at);
});

it('builds two isolated datasets with valid workflow relationships, timestamps and deadlines', () => {
  const tenants = buildDemoDataset(asOf);
  assert.equal(tenants.length, 2);
  assert.equal(new Set(tenants.map(({ settings }) => settings.timezone)).size, 2);
  const ids = new Set<string>();
  for (const { organisation, settings, users, patients, rules, referrals, rounds, decisions, note, markerId } of tenants) {
    const organisationId = organisation.id;
    assert.equal(users.length, 4);
    assert.deepEqual(users.map(({ role }) => role).sort(), ['admin', 'clinician', 'clinician', 'coordinator']);
    assert.ok(users.every(({ email }) => email.endsWith('.example.org')));
    assert.equal(patients.length, 18);
    assert.equal(referrals.length, 24);
    assert.ok(isOrganisationTimezone(settings.timezone));
    for (const id of [organisationId, markerId, ...[settings, ...users, ...patients, ...rules, ...referrals, ...decisions, note].map((row) => row.id)]) {
      assert.equal(ids.has(id), false);
      ids.add(id);
    }
    for (const row of [settings, ...users, ...patients, ...rules, ...referrals, ...rounds, ...decisions, note]) {
      assert.equal(row.organisation_id, organisationId);
    }
    assert.deepEqual([...new Set(referrals.map(({ status }) => status))].sort(),
      ['awaiting_triage', 'booked', 'on_hold', 'received', 'rejected', 'seen', 'triaged']);
    assert.equal(new Set(referrals.map(({ specialty }) => specialty)).size, 6);
    assert.equal(new Set(referrals.map(({ urgency }) => urgency)).size, 3);
    assert.ok(referrals.some(({ patient_id }) => patient_id === null));
    assert.ok(referrals.filter(({ patient_id }) => patient_id).length > new Set(referrals.map(({ patient_id }) => patient_id)).size);
    const scenarios = new Set<string>();
    const votes = new Set<string>();
    for (const referral of referrals) {
      const ownRounds = rounds.filter(({ referral_id }) => referral_id === referral.id);
      const ownVotes = decisions.filter(({ referral_id }) => referral_id === referral.id);
      assert.ok(referral.received_at! <= referral.updated_at! && referral.updated_at! <= asOf);
      const patient = patients.find(({ id }) => id === referral.patient_id);
      if (referral.patient_id) assert.ok(patient);
      assert.deepEqual(referral.urgent_deadline_at, referral.urgency === 'urgent' && referral.urgency_confirmed
        ? calculateBusinessDeadline(referral.received_at!, settings.timezone, settings.urgent_deadline_business_hours!)
        : null);
      assert.equal(ownRounds.length, referral.submission_round);
      if (ownRounds.length) {
        assert.ok(patient && referral.urgency_confirmed && referral.specialty_confirmed);
        assert.equal(referral.submitted_by_user_id, users.find(({ role }) => role === 'coordinator')!.id);
        assert.deepEqual(referral.submitted_at, ownRounds.at(-1)!.submitted_at);
        assert.equal(referral.deciding_rule_id, (JSON.parse(ownRounds.at(-1)!.snapshot) as SubmissionSnapshot).evaluation.matchedRuleId);
      }
      for (const [index, round] of ownRounds.entries()) {
        assert.equal(round.submission_round, index + 1);
        assert.equal(round.submitted_by_user_id, referral.submitted_by_user_id);
        assert.ok(round.submitted_at > referral.received_at!);
        const { evaluation, rule } = JSON.parse(round.snapshot) as SubmissionSnapshot;
        scenarios.add(evaluation.matchedRuleId === null ? 'default' : evaluation.eligibleGroup ?? evaluation.outcomeType);
        if (rule) {
          assert.ok(rules.some(({ id }) => id === rule.id));
          assert.ok(validRuleConditions(rule.conditionLogic, rule.conditions, rule.outcomeType));
          assert.ok(validRuleOutcome(rule));
        }
        const roundVotes = ownVotes.filter(({ submission_round }) => submission_round === round.submission_round);
        for (const vote of roundVotes) {
          const voter = users.find(({ id }) => id === vote.decided_by_user_id);
          assert.equal(voter?.role, 'clinician');
          if (evaluation.eligibleGroup === 'named_users') assert.ok(evaluation.eligibleUserIds!.includes(voter!.id));
          else assert.equal(evaluation.eligibleGroup, 'all_clinicians');
          assert.ok(vote.decided_at! >= round.submitted_at && vote.decided_at! <= asOf);
          const key = `${vote.referral_id}:${vote.submission_round}:${vote.decided_by_user_id}`;
          assert.equal(votes.has(key), false);
          votes.add(key);
        }
        if (evaluation.outcomeType === 'auto_reject') {
          assert.equal(referral.status, 'rejected');
          assert.equal(roundVotes.length, 0);
        }
        if (round.submission_round < referral.submission_round!) {
          assert.equal(roundVotes[0]?.decision, 'on_hold');
          assert.ok(roundVotes[0]!.decided_at! < ownRounds[index + 1]!.submitted_at);
        }
      }
      if (referral.triaged_at) {
        assert.equal(ownVotes.filter((vote) => vote.submission_round === referral.submission_round && vote.decision === 'accept').length,
          referral.required_acceptances);
      }
      if (referral.booked_at) {
        assert.ok(referral.triaged_at! < referral.booked_at && referral.booked_at < referral.appointment_at!);
        assert.equal(referral.appointment_at! < asOf, referral.status === 'seen');
      }
    }
    assert.equal(votes.size, decisions.length);
    assert.deepEqual([...scenarios].sort(), ['all_clinicians', 'auto_reject', 'default', 'named_users']);
    assert.ok(referrals.some(({ status, submission_round }) => status === 'awaiting_triage' && submission_round === 2));
    assert.ok(referrals.some(({ status, id }) => status === 'rejected' && decisions.some((vote) => vote.referral_id === id && vote.decision === 'reject')));
    assert.ok(referrals.some(({ status, required_acceptances, id }) => status === 'awaiting_triage' && required_acceptances === 2
      && decisions.filter((vote) => vote.referral_id === id && vote.decision === 'accept').length === 1));
    assert.ok(referrals.some((row) => bookingDetails(row, asOf).bookedAfterDeadline));
    const urgentTriaged = referrals.filter(({ status, urgency }) => status === 'triaged' && urgency === 'urgent');
    assert.deepEqual(urgentTriaged.map((row) => bookingDetails(row, asOf).overdue).sort(), [false, true]);
    assert.ok(referrals.some(({ id }) => id === note.referral_id));
    assert.ok(decisions.some((vote) => vote.referral_id === note.referral_id && vote.decided_by_user_id === note.author_user_id));
  }
});

it('writes a complete seed once and preserves edits on a matching rerun', async () => {
  const db = new TestDatabase({ organisations: [{ id: 'unrelated', name: 'Unrelated' }] });
  assert.equal((await seedDemo(db.db, asOf)).created, true);
  assert.equal(db.rows('organisations').length, 3);
  assert.equal(db.rows('users').length, 8);
  assert.equal(db.rows('patients').length, 36);
  assert.equal(db.rows('referrals').length, 48);
  assert.equal(db.rows('audit_logs').length, 2);
  assert.equal(db.rows('triage_notes').length, 2);
  assert.equal(db.rows('referral_documents').length, 0);
  assert.equal(db.rows('referral_extractions').length, 0);
  for (const { password_hash } of db.rows('users')) assert.ok(await verifyPassword(DEMO_PASSWORD, password_hash));
  assert.equal(new Set(db.rows('users').map(({ password_hash }) => password_hash)).size, 8);
  db.rows('referrals')[0]!.referring_practice = 'Edited in demo';
  const originalRows = structuredClone(db.rows('referrals'));
  assert.equal((await seedDemo(db.db, asOf)).created, false);
  assert.deepEqual(db.rows('referrals'), originalRows);
  await assert.rejects(seedDemo(db.db, new Date('2026-12-16T12:00:00Z')), DemoSeedConflict);
  assert.deepEqual(db.rows('referrals'), originalRows);
  assert.deepEqual(db.rows('organisations')[0], { id: 'unrelated', name: 'Unrelated' });
  assert.equal(db.rows('users').length, 8);
});

it('refuses partially or unexpectedly occupied reserved organisations before writing', async () => {
  const occupants = buildDemoDataset(asOf).map(({ organisation }) => ({ id: organisation.id, name: 'Existing clinic' }));
  for (const organisations of [occupants.slice(0, 1), occupants]) {
    const db = new TestDatabase({ organisations: structuredClone(organisations) });
    await assert.rejects(seedDemo(db.db, asOf), DemoSeedConflict);
    assert.deepEqual(db.rows('organisations'), organisations);
    assert.equal(db.rows('users').length, 0);
    assert.equal(db.rows('audit_logs').length, 0);
  }
});

const [brook, vale] = buildDemoDataset(asOf);
const historicalRound = brook!.rounds.find((round) => round.submission_round === 1
  && brook!.rounds.some((later) => later.referral_id === round.referral_id && later.submission_round === 2))!;

for (const { table, key, diagnostic } of [
  { table: 'organisation_settings', key: { id: brook!.settings.id },
    diagnostic: /expected organisation_settings row .* is missing/ },
  { table: 'referrals', key: { id: brook!.referrals[0]!.id },
    diagnostic: /expected referrals row .* is missing/ },
  { table: 'referral_submission_rounds',
    key: { referral_id: historicalRound.referral_id, submission_round: historicalRound.submission_round },
    diagnostic: /expected submission round .*\/1 is missing/ },
] as const) {
  it(`refuses a rerun when ${table} is incomplete despite both completion records`, async () => {
    const db = new TestDatabase();
    await seedDemo(db.db, asOf);
    const rows = db.rows(table);
    const index = rows.findIndex((row) => Object.entries(key).every(([column, value]) => row[column] === value));
    assert.ok(index >= 0);
    rows.splice(index, 1);
    const remaining = structuredClone(rows);
    const markers = structuredClone(db.rows('audit_logs'));
    assert.equal(markers.length, 2);
    await assert.rejects(seedDemo(db.db, asOf), diagnostic);
    assert.deepEqual(db.rows(table), remaining);
    assert.deepEqual(db.rows('audit_logs'), markers);
  });
}

it('preserves new records, relinked patients and later submission rounds on a valid rerun', async () => {
  const db = new TestDatabase();
  await seedDemo(db.db, asOf);
  const referrals = db.rows('referrals');
  const rounds = db.rows('referral_submission_rounds');
  const patients = db.rows('patients');
  const newPatient = { ...patients[0], id: 'new-patient', clinic_mrn: 'NEW-MRN' };
  patients.push(newPatient);
  referrals[0]!.patient_id = newPatient.id;
  referrals.push({ ...referrals[0], id: 'new-referral', external_reference: 'NEW-REF' });
  const latest = rounds.find((round) => round.referral_id === historicalRound.referral_id && round.submission_round === 2)!;
  rounds.push({ ...latest, submission_round: 3 });
  referrals.find((row) => row.id === latest.referral_id)!.submission_round = 3;
  const expected = structuredClone({ referrals, rounds, patients });
  assert.equal((await seedDemo(db.db, asOf)).created, false);
  assert.deepEqual(db.rows('referrals'), expected.referrals);
  assert.deepEqual(db.rows('referral_submission_rounds'), expected.rounds);
  assert.deepEqual(db.rows('patients'), expected.patients);
});

it('rejects wrong-tenant identities and mismatched historical relationships', async () => {
  const db = new TestDatabase();
  await seedDemo(db.db, asOf);
  const referral = db.rows('referrals')[0]!;
  referral.organisation_id = vale!.organisation.id;
  await assert.rejects(seedDemo(db.db, asOf), /expected referrals row .* belongs to another organisation/);
  assert.equal(db.rows('referrals')[0]!.organisation_id, vale!.organisation.id);
  referral.organisation_id = brook!.organisation.id;
  referral.patient_id = vale!.patients[0]!.id;
  await assert.rejects(seedDemo(db.db, asOf), /expected patients row .* belongs to another organisation/);
  referral.patient_id = brook!.patients[0]!.id;

  const decision = db.rows('triage_decisions')[0]!;
  decision.submission_round += 1;
  await assert.rejects(seedDemo(db.db, asOf), /decision .* has a different referral, round or voter/);
  assert.equal(db.rows('triage_decisions')[0]!.submission_round, decision.submission_round);
});
