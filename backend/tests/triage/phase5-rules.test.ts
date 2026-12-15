import assert from 'node:assert/strict';
import { it } from 'node:test';
import express, { type RequestHandler } from 'express';
import { createTriageRuleRouter } from '../../src/triage/rule-routes.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { TriageService } from '../../src/triage/triage-service.js';
import { evaluateCondition, type TriageCondition } from '../../src/triage/rules-engine.js';
import { TestDatabase, auditFor, referral, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const admin = user('admin-1', 'admin');
const coordinator = user('coord-1', 'coordinator');
const clinician = user('clin-1', 'clinician');
const foreign = user('other-admin', 'admin', 'org-2');
const practice = { field: 'referring_practice', operator: 'equals', value: 'Clinic A' } as const;
const primary = { field: 'urgency', operator: 'equals', value: 'routine' } as const;

function setup() {
  const db = new TestDatabase({
    organisations: [{ id: 'org-1' }, { id: 'org-2' }],
    organisation_settings: [{ organisation_id: 'org-1', timezone: 'America/New_York', urgent_deadline_business_hours: 48 }],
    users: [admin, user('admin-2', 'admin'), coordinator, clinician, user('clin-2', 'clinician'), user('clin-3', 'clinician'), foreign]
      .map((actor) => ({ id: actor.userId, role: actor.role, organisation_id: actor.organisationId, is_active: true })),
    patients: [{ id: 'patient-1', organisation_id: 'org-1', date_of_birth: '2000-01-06' }],
    referrals: [
      referral('r', { referring_practice: 'Clinic A', referring_practice_confirmed: false }),
      referral('historical', { submitted_at: new Date('2026-01-06T02:00:00Z'), status: 'triaged' }),
      referral('draft', { urgency_confirmed: false }),
    ],
  });
  const audit = auditFor(db);
  const rules = new TriageRuleService(db.db, audit);
  const app = express();
  app.use(express.json());
  const authenticate: RequestHandler = (req, _res, next) => {
    req.auth = [admin, coordinator, clinician, foreign].find((actor) => actor.userId === req.get('x-user'));
    next();
  };
  app.use('/triage-rules', createTriageRuleRouter({ authenticate, ruleService: rules }));
  const http = httpFor(app);
  return {
    db, rules, triage: new TriageService(db.db, rules, audit),
    call: (route: string, actor: typeof admin, method = 'GET', body?: object) => http('/triage-rules' + route, {
      method, headers: { 'x-user': actor.userId, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }),
  };
}

it('matches equality, inequality and membership on each field, with ordered comparisons on age', () => {
  const context = { urgency: 'urgent', specialty: 'cardiology', referringPractice: 'Clinic A', patientAgeYears: 25 } as const;
  for (const [field, match, other] of [
    ['urgency', ' URGENT ', 'routine'], ['specialty', ' CARDIOLOGY ', 'other'],
    ['referring_practice', ' clinic a ', 'Clinic B'], ['patient_age', 25, 26],
  ] as const) {
    const check = (operator: TriageCondition['operator'], value: TriageCondition['value']) =>
      evaluateCondition(context, { field, operator, value });
    assert.equal(check('equals', match), true);
    assert.equal(check('equals', other), false);
    assert.equal(check('not_equals', other), true);
    assert.equal(check('not_equals', match), false);
    assert.equal(check('is_one_of', [other, match]), true);
    assert.equal(check('is_one_of', [other]), false);
  }
  assert.equal(evaluateCondition(context, { field: 'patient_age', operator: 'greater_than', value: 24 }), true);
  assert.equal(evaluateCondition(context, { field: 'patient_age', operator: 'less_than', value: 26 }), true);
  assert.equal(evaluateCondition(context, { field: 'patient_age', operator: 'less_than', value: 25 }), false);
  assert.equal(evaluateCondition(context, { field: 'patient_age', operator: 'greater_than', value: 25 }), false);
});

it('enforces all Admin rule endpoints, persists edits and previews confirmed values in rule order', async () => {
  const { call, db } = setup();
  const input = { name: 'Practice exception', conditions: [primary, practice], outcomeType: 'auto_reject', rejectionReason: 'Synthetic rejection' };
  const make = await call('', admin, 'POST', input);
  assert.equal(make.status, 201);
  const { rule } = await make.json();
  const preview = async (id: string) => {
    const response = await call('/preview', admin, 'POST', { referralId: id });
    assert.equal(response.status, 200);
    return (await response.json()).evaluation;
  };
  assert.equal((await preview('r')).matchedRuleId, null);
  assert.equal((await call('/preview', admin, 'POST', { referralId: 'draft' })).status, 400);
  assert.equal((await call('/preview', foreign, 'POST', { referralId: 'r' })).status, 404);
  assert.deepEqual(await (await call('', foreign)).json(), { rules: [] });
  for (const [path, method, body] of [
    ['', 'GET'], ['', 'POST', input], ['/reorder', 'POST', { orderedIds: [rule.id] }],
    ['/preview', 'POST', { referralId: 'r' }], [`/${rule.id}`, 'PATCH', input],
    [`/${rule.id}/enabled`, 'PATCH', { isEnabled: false }], [`/${rule.id}`, 'DELETE'],
  ] as const) {
    assert.equal((await call(path, coordinator, method, body)).status, 403);
  }
  db.rows('referrals')[0].referring_practice_confirmed = true;
  assert.equal((await preview('r')).outcomeType, 'auto_reject');
  const edited = await call(`/${rule.id}`, admin, 'PATCH', { ...input, conditionLogic: 'or', name: 'Edited' });
  assert.equal(edited.status, 200);
  db.rows('referrals')[0].referring_practice_confirmed = false;
  assert.equal((await preview('r')).matchedRuleName, 'Edited');
  const fallback = await call('', admin, 'POST', { name: 'Clinicians', outcomeType: 'require_acceptances', conditions: [] });
  assert.equal(fallback.status, 201);
  const second = (await fallback.json()).rule.id;
  assert.equal((await call('/reorder', admin, 'POST', { orderedIds: [second, rule.id] })).status, 200);
  assert.equal((await preview('r')).matchedRuleId, second);
  assert.equal((await call(`/${second}/enabled`, admin, 'PATCH', { isEnabled: false })).status, 200);
  assert.equal((await preview('r')).matchedRuleId, rule.id);
  assert.equal((await call(`/${rule.id}`, admin, 'DELETE')).status, 204);
  assert.equal((await preview('r')).matchedRuleName, 'Default rule');
  assert.ok(db.rows('triage_rules').find((row) => row.id === rule.id)?.deleted_at);
});

it('uses age in whole years on the organisation-local submission day in preview', async () => {
  const { rules } = setup();
  const rule = await rules.createRule(admin, { name: 'Before birthday', conditions: [
    { field: 'patient_age', operator: 'equals', value: 25 },
  ], outcomeType: 'require_acceptances' });
  assert.equal((await rules.previewForReferral('org-1', 'historical')).matchedRuleId, rule.id);
});

it('supports all Admins and three Clinicians, and rejects insufficient capacity on enable or submit', async () => {
  const { db, rules, triage } = setup();
  const base = { name: 'Acceptance', conditions: [primary], outcomeType: 'require_acceptances' as const };
  await assert.rejects(rules.createRule(admin, { ...base, eligibleGroup: 'all_admins', requiredAcceptances: 3 }), { statusCode: 400 });
  const disabled = await rules.createRule(admin, { ...base, eligibleGroup: 'all_admins', requiredAcceptances: 3, isEnabled: false });
  await assert.rejects(rules.setRuleEnabled(admin, disabled.id, true), { statusCode: 400 });
  const admins = await rules.createRule(admin, { ...base, eligibleGroup: 'all_admins', requiredAcceptances: 2 });
  await assert.rejects(triage.submitForTriage(admin, 'r', { expectedVersion: 1, expectedSubmissionRound: 0 }), { statusCode: 409 });
  await rules.setRuleEnabled(admin, admins.id, false);
  const three = await rules.createRule(admin, { ...base, eligibleGroup: 'all_clinicians', requiredAcceptances: 3 });
  await triage.submitForTriage(coordinator, 'r', { expectedVersion: 1, expectedSubmissionRound: 0 });
  for (const i of [1, 2, 3]) {
    await triage.recordDecision(user(`clin-${i}`, 'clinician'), 'r', { decision: 'accept', submissionRound: 1 });
    assert.equal(db.rows('referrals')[0].status, i === 3 ? 'triaged' : 'awaiting_triage');
  }
  assert.equal(JSON.parse(db.rows('referral_submission_rounds')[0].snapshot).evaluation.matchedRuleId, three.id);
});
