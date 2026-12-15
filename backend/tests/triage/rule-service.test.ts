import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateTriageRules } from '../../src/triage/rules-engine.js';
import { TriageRuleService, type UpsertTriageRuleInput } from '../../src/triage/rule-service.js';
import { auditFor, TestDatabase, user } from '../helpers/database.js';

const admin = user('admin-1', 'admin');
const base: UpsertTriageRuleInput = {
  name: 'Urgent referrals',
  conditions: [{ field: 'urgency', operator: 'equals', value: 'urgent' }],
  outcomeType: 'require_acceptances',
};
const context = { urgency: 'urgent', specialty: 'cardiology', referringPractice: null, patientAgeYears: 40 } as const;

function setup() {
  const db = new TestDatabase({
    organisations: [{ id: 'org-1' }],
    users: [
      { id: 'clin-1', organisation_id: 'org-1', role: 'clinician', is_active: true },
      { id: 'coord-1', organisation_id: 'org-1', role: 'coordinator', is_active: true },
      { id: 'inactive', organisation_id: 'org-1', role: 'clinician', is_active: false },
      { id: 'foreign', organisation_id: 'org-2', role: 'clinician', is_active: true },
    ],
  });
  return { db, service: new TriageRuleService(db.db, auditFor(db)) };
}

describe('triage rule writes and evaluation', () => {
  it('rejects malformed structures, operators, operands and impossible conjunctions', async () => {
    const { db, service } = setup();
    const inputs = [
      { conditions: [null] },
      { conditions: [{ field: 'age', operator: 'equals', value: 10 }] },
      { conditions: [{ field: 'urgency', operator: 'greater_than', value: 'routine' }] },
      { conditions: [{ field: 'specialty', operator: 'is_one_of', value: [] }] },
      { conditions: [{ field: 'patient_age', operator: 'not_equals', value: 'none' }] },
      { conditions: [{ field: 'patient_age', operator: 'equals', value: ['20'] }] },
      { conditionLogic: 'xor' },
      { isEnabled: 'true' },
      { conditionLogic: 'or', conditions: [] },
      { conditions: [
        { field: 'patient_age', operator: 'greater_than', value: 20 },
        { field: 'patient_age', operator: 'less_than', value: 21 },
      ] },
    ];
    for (const patch of inputs) {
      await assert.rejects(service.createRule(admin, { ...base, ...patch } as UpsertTriageRuleInput), { statusCode: 400 });
    }
    assert.equal(db.rows('triage_rules').length, 0);
  });

  it('rejects invalid acceptance counts, named users and conflicting outcomes', async () => {
    const { service } = setup();
    for (const requiredAcceptances of [0, 4, 1.5]) {
      await assert.rejects(service.createRule(admin, { ...base, requiredAcceptances }), { statusCode: 400 });
    }
    for (const eligibleUserIds of [['coord-1'], ['inactive'], ['foreign'], ['clin-1', 'clin-1']]) {
      await assert.rejects(service.createRule(admin, { ...base, eligibleGroup: 'named_users', eligibleUserIds }), { statusCode: 400 });
    }
    await assert.rejects(service.createRule(admin, {
      ...base, requiredAcceptances: 2, eligibleGroup: 'named_users', eligibleUserIds: ['clin-1'],
    }), { statusCode: 400 });
    await assert.rejects(service.createRule(admin, {
      ...base, outcomeType: 'auto_reject', rejectionReason: 'Outside service', priority: 'high',
    }), { statusCode: 400 });
    await assert.rejects(service.createRule(admin, {
      ...base, conditions: [], outcomeType: 'auto_reject', rejectionReason: 'Outside service',
    }), { statusCode: 400 });

    const named = await service.createRule(admin, { ...base, eligibleGroup: 'named_users', eligibleUserIds: ['clin-1'] });
    assert.deepEqual(named.eligibleUserIds, ['clin-1']);
  });

  it('ignores malformed, disabled and deleted stored rules and auto-rejects only a valid match', async () => {
    const { db, service } = setup();
    const valid = await service.createRule(admin, {
      ...base, outcomeType: 'auto_reject', rejectionReason: 'Outside service',
      conditions: [{ field: 'patient_age', operator: 'greater_than', value: 39 }],
    });
    db.rows('triage_rules').push({
      ...db.rows('triage_rules')[0], id: 'malformed', sort_order: 0,
      conditions_json: [{ field: 'patient_age', operator: 'not_equals', value: 'nonnumeric' }],
    });
    assert.equal(evaluateTriageRules(context, await service.listRules('org-1')).matchedRuleId, valid.id);
    await service.setRuleEnabled(admin, valid.id, false);
    assert.equal(evaluateTriageRules(context, await service.listRules('org-1')).matchedRuleId, null);
    await service.deleteRule(admin, valid.id);
    assert.equal(evaluateTriageRules(context, await service.listRules('org-1')).outcomeType, 'require_acceptances');
  });

  it('preserves distinct ordering through concurrent adds and rejects duplicate reorder entries', async () => {
    const { service } = setup();
    const [first, second] = await Promise.all([
      service.createRule(admin, base),
      service.createRule(admin, { ...base, name: 'Next rule' }),
    ]);
    assert.notEqual(first.sortOrder, second.sortOrder);
    await assert.rejects(service.reorderRules(admin, [first.id, first.id]), { statusCode: 400 });
    await service.reorderRules(admin, [second.id, first.id]);
    assert.equal(evaluateTriageRules(context, await service.listRules('org-1')).matchedRuleId, second.id);
  });
});
