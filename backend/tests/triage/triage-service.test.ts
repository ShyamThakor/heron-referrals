import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditFor, referral, TestDatabase, user } from '../helpers/database.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { TriageService } from '../../src/triage/triage-service.js';

const coordinator = user('coord-1', 'coordinator');
const firstClinician = user('clin-1', 'clinician');
const secondClinician = user('clin-2', 'clinician');
const admin = user('admin-1', 'admin');

function setup(overrides: Parameters<typeof referral>[1] = {}) {
  const db = new TestDatabase({
    organisations: [{ id: 'org-1' }],
    users: [firstClinician, secondClinician, admin].map((actor) => ({ id: actor.userId, role: actor.role, organisation_id: actor.organisationId, is_active: true })),
    referrals: [referral('ref-1', overrides)],
    patients: [{ id: 'patient-1', organisation_id: 'org-1', date_of_birth: '1980-01-01' }],
  });
  const audit = auditFor(db);
  const rules = new TriageRuleService(db.db, audit);
  return { db, rules, triage: new TriageService(db.db, rules, audit) };
}

const waiting = {
  status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: coordinator.userId,
  eligible_group: 'all_clinicians', required_acceptances: 2,
};

describe('submission and decision concurrency', () => {
  it('serializes two concurrent acceptances and immediately reaches the threshold of two', async () => {
    const { db, triage } = setup(waiting);
    const results = await Promise.all([firstClinician, secondClinician].map((clinician) =>
      triage.recordDecision(clinician, 'ref-1', { decision: 'accept', submissionRound: 1 }),
    ));
    assert.deepEqual(results.map(({ status }) => status).sort(), ['awaiting_triage', 'triaged']);
    assert.equal(db.rows('referrals')[0].status, 'triaged');
    assert.equal(new Set(db.rows('triage_decisions').map((row) => row.decided_by_user_id)).size, 2);
    assert.deepEqual(db.locks, ['referrals', 'referrals']);
  });

  it('requires the second versioned reviewer to reload after a concurrent acceptance', async () => {
    const { db, triage } = setup(waiting);
    const input = { decision: 'accept' as const, submissionRound: 1, expectedVersion: 1 };
    const results = await Promise.allSettled([firstClinician, secondClinician].map((clinician) =>
      triage.recordDecision(clinician, 'ref-1', input)));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter((result) => result.status === 'rejected' && result.reason.currentVersion === 2).length, 1);
    const remaining = results[0].status === 'rejected' ? firstClinician : secondClinician;
    await triage.recordDecision(remaining, 'ref-1', { ...input, expectedVersion: 2 });
    assert.equal(db.rows('referrals')[0].status, 'triaged');
    assert.equal(db.rows('triage_decisions').length, 2);
  });

  it('keeps rejection final when it races an acceptance', async () => {
    const { db, triage } = setup({ ...waiting, required_acceptances: 1 });
    const [reject, accept] = await Promise.allSettled([
      triage.recordDecision(firstClinician, 'ref-1', { decision: 'reject', comment: 'Outside service', submissionRound: 1 }),
      triage.recordDecision(secondClinician, 'ref-1', { decision: 'accept', submissionRound: 1 }),
    ]);
    assert.equal(reject.status, 'fulfilled');
    assert.equal(accept.status, 'rejected');
    if (accept.status === 'rejected') assert.equal(accept.reason.statusCode, 409);
    assert.equal(db.rows('referrals')[0].status, 'rejected');
    assert.deepEqual(db.rows('triage_decisions').map((row) => row.decision), ['reject']);
  });

  it('allows only one simultaneous resubmission and rejects a decision from the previous round', async () => {
    const { db, triage } = setup({ ...waiting, status: 'on_hold' });
    const results = await Promise.allSettled([
      triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 1, expectedSubmissionRound: 1 }),
      triage.submitForTriage(admin, 'ref-1', { expectedVersion: 1, expectedSubmissionRound: 1 }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const failed = results.find((result) => result.status === 'rejected');
    assert.equal(failed?.reason.statusCode, 409);
    assert.equal(db.rows('referrals')[0].submission_round, 2);
    assert.equal(db.rows('referral_submission_rounds').length, 1);
    assert.equal(db.rows('audit_logs').filter((row) => row.action === 'referral.resubmitted').length, 1);
    await assert.rejects(
      triage.recordDecision(firstClinician, 'ref-1', { decision: 'accept', submissionRound: 1 }),
      { statusCode: 409 },
    );
    assert.equal(db.rows('triage_decisions').length, 0);
    assert.equal(db.rows('referrals')[0].status, 'awaiting_triage');
  });

  it('rejects a decision without a positive submission round', async () => {
    const { db, triage } = setup(waiting);
    await assert.rejects(triage.recordDecision(firstClinician, 'ref-1', { decision: 'accept', submissionRound: 0 }), { statusCode: 400 });
    assert.equal(db.rows('triage_decisions').length, 0);
  });
});

describe('submission history', () => {
  it('retains immutable rule snapshots and decisions across editing, deletion and resubmission', async () => {
    const { db, rules, triage } = setup();
    const original = {
      name: 'Original', conditions: [], outcomeType: 'require_acceptances',
      requiredAcceptances: 2, eligibleGroup: 'all_clinicians',
    } as const;
    const rule = await rules.createRule(admin, { ...original, conditions: [] });
    await triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 1, expectedSubmissionRound: 0 });
    await triage.recordDecision(firstClinician, 'ref-1', { decision: 'accept', comment: 'Internal assessment', submissionRound: 1 });
    await triage.recordDecision(secondClinician, 'ref-1', { decision: 'on_hold', comment: 'Need details', submissionRound: 1 });
    await rules.updateRule(admin, rule.id, { ...original, name: 'Revised', conditions: [] });
    await triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 4, expectedSubmissionRound: 1 });
    await triage.recordDecision(firstClinician, 'ref-1', { decision: 'accept', submissionRound: 2 });
    assert.equal(db.rows('referrals')[0].status, 'awaiting_triage');
    await triage.recordDecision(secondClinician, 'ref-1', { decision: 'on_hold', comment: 'Need more details', submissionRound: 2 });
    await rules.deleteRule(admin, rule.id);
    await triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 7, expectedSubmissionRound: 2 });
    await triage.recordDecision(firstClinician, 'ref-1', { decision: 'accept', submissionRound: 3 });

    const history = await triage.getSubmissionHistory(coordinator, 'ref-1');
    assert.equal(history.currentSubmissionRound, 3);
    assert.deepEqual(history.rounds.map(({ decidingRuleName, requiredAcceptances }) => [decidingRuleName, requiredAcceptances]),
      [['Original', 2], ['Revised', 2], ['Default rule', 1]]);
    assert.deepEqual(history.rounds.map((round) => round.decisions.length), [2, 2, 1]);
    assert.equal(history.rounds[0].rule?.id, rule.id);
    assert.equal(history.rounds[0].decisions.find((decision) => decision.decision === 'accept')?.comment, null);
    assert.equal(history.rounds[0].onHoldComment, 'Need details');
    assert.ok(history.rounds.every((round) => round.submittedAt instanceof Date && round.hasRuleSnapshot));
    assert.ok(history.rounds.flatMap((round) => round.decisions).every((decision) => decision.decidedAt instanceof Date));
    assert.equal(db.rows('referrals')[0].status, 'triaged');
  });

  it('persists an automatic rejection as a final, audited submission round', async () => {
    const { db, rules, triage } = setup();
    const rule = await rules.createRule(admin, {
      name: 'Outside service', outcomeType: 'auto_reject', rejectionReason: 'Specialty not offered',
      conditions: [{ field: 'specialty', operator: 'equals', value: 'dermatology' }],
    });
    const submission = await triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 1, expectedSubmissionRound: 0 });
    assert.equal(submission.status, 'rejected');
    assert.equal(db.rows('referrals')[0].rejection_reason, 'Specialty not offered');
    assert.equal(db.rows('audit_logs').filter((event) => event.action === 'referral.auto_rejected').length, 1);
    await assert.rejects(triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 2, expectedSubmissionRound: 1 }), { statusCode: 409 });
    await rules.deleteRule(admin, rule.id);
    const history = await triage.getSubmissionHistory(coordinator, 'ref-1');
    assert.equal(history.rounds[0].outcome, 'auto_reject');
    assert.equal(history.rounds[0].rejectionReason, 'Specialty not offered');
    assert.equal(history.rounds[0].decidingRuleId, rule.id);
  });

  it('reports known legacy round data without inventing a rule snapshot', async () => {
    const { db, triage } = setup({ ...waiting, submission_round: 2 });
    db.rows('audit_logs').push({
      id: 'audit-1', organisation_id: 'org-1', entity_type: 'referral', entity_id: 'ref-1',
      action: 'referral.submitted', actor_user_id: coordinator.userId, created_at: new Date(),
      details: { submissionRound: 1, decidingRuleName: 'Legacy rule', status: 'awaiting_triage' },
    });
    db.rows('triage_decisions').push({
      id: 'decision-1', organisation_id: 'org-1', referral_id: 'ref-1', submission_round: 1,
      decision: 'on_hold', comment: 'Legacy reason', decided_at: new Date(), decided_by_user_id: firstClinician.userId,
    });
    const history = await triage.getSubmissionHistory(coordinator, 'ref-1');
    assert.equal(history.rounds[0].hasRuleSnapshot, false);
    assert.equal(history.rounds[0].decidingRuleName, 'Legacy rule');
    assert.equal(history.rounds[0].onHoldComment, 'Legacy reason');
  });
});

it('rejects stale submission and reassignment without writing a round or audit', async () => {
  const { db, triage } = setup({ ...waiting, status: 'on_hold', version: 4 });
  await assert.rejects(triage.submitForTriage(coordinator, 'ref-1', {
    expectedVersion: 3, expectedSubmissionRound: 1,
  }), { statusCode: 409 });
  Object.assign(db.rows('referrals')[0], { status: 'awaiting_triage', submission_round: 2 });
  await assert.rejects(triage.reassignTriage(admin, 'ref-1', ['clin-1', 'clin-2'], {
    expectedVersion: 4, expectedSubmissionRound: 1,
  }), { statusCode: 409 });
  assert.equal(db.rows('audit_logs').length, 0);
  assert.equal(db.rows('referral_submission_rounds').length, 0);
});

it('excludes a named Admin submitter and requires enough active distinct voters', async () => {
  const { db, rules, triage } = setup();
  await rules.createRule(admin, {
    name: 'Named', conditions: [], outcomeType: 'require_acceptances', requiredAcceptances: 2,
    eligibleGroup: 'named_users', eligibleUserIds: [admin.userId, firstClinician.userId],
  });
  const state = { expectedVersion: 1, expectedSubmissionRound: 0 };
  await assert.rejects(triage.submitForTriage(admin, 'ref-1', state), { statusCode: 409 });
  assert.equal(db.rows('referral_submission_rounds').length, 0);
  assert.equal(db.rows('referrals')[0].status, 'received');
  await triage.submitForTriage(coordinator, 'ref-1', state);
  assert.equal(db.rows('referral_submission_rounds').length, 1);
});
