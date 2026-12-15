import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateAgeInYears,
  evaluateTriageRules,
  type TriageRuleDefinition,
} from '../../src/triage/rules-engine.js';

describe('calculateAgeInYears', () => {
  it('calculates whole years on submission date in organisation timezone', () => {
    const utcBeforeBirthday = new Date('2026-03-13T23:30:00.000Z');
    assert.equal(calculateAgeInYears('1980-03-14', utcBeforeBirthday, 'UTC'), 45);
    assert.equal(
      calculateAgeInYears('1980-03-14', utcBeforeBirthday, 'Asia/Kolkata'),
      46,
    );
  });
});

describe('evaluateTriageRules', () => {
  const baseRules: TriageRuleDefinition[] = [
    {
      id: 'rule-disabled',
      name: 'Disabled Urgent Rule',
      sortOrder: 1,
      isEnabled: false,
      deletedAt: null,
      conditionLogic: 'and',
      conditions: [{ field: 'urgency', operator: 'equals', value: 'urgent' }],
      outcomeType: 'auto_reject',
      requiredAcceptances: null,
      eligibleGroup: null,
      eligibleUserIds: null,
      priority: null,
      rejectionReason: 'Should be ignored',
    },
    {
      id: 'rule-auto-reject',
      name: 'Auto Reject Minor Derm',
      sortOrder: 2,
      isEnabled: true,
      deletedAt: null,
      conditionLogic: 'and',
      conditions: [
        { field: 'specialty', operator: 'equals', value: 'dermatology' },
        { field: 'urgency', operator: 'not_equals', value: 'urgent' },
        { field: 'patient_age', operator: 'less_than', value: 18 },
      ],
      outcomeType: 'auto_reject',
      requiredAcceptances: null,
      eligibleGroup: null,
      eligibleUserIds: null,
      priority: null,
      rejectionReason: 'Paediatric dermatology not seen at this clinic',
    },
    {
      id: 'rule-senior-cardio',
      name: 'Senior Cardiology',
      sortOrder: 3,
      isEnabled: true,
      deletedAt: null,
      conditionLogic: 'or',
      conditions: [
        { field: 'patient_age', operator: 'greater_than', value: 75 },
        {
          field: 'specialty',
          operator: 'is_one_of',
          value: ['cardiology', 'neurology'],
        },
      ],
      outcomeType: 'require_acceptances',
      requiredAcceptances: 2,
      eligibleGroup: 'all_admins',
      eligibleUserIds: null,
      priority: 'high',
      rejectionReason: null,
    },
  ];

  it('ignores disabled rules and applies first matching enabled rule', () => {
    const result = evaluateTriageRules(
      {
        urgency: 'routine',
        specialty: 'dermatology',
        referringPractice: 'Harbourside Practice',
        patientAgeYears: 12,
      },
      baseRules,
    );
    assert.equal(result.matchedRuleId, 'rule-auto-reject');
    assert.equal(result.outcomeType, 'auto_reject');
    assert.equal(
      result.rejectionReason,
      'Paediatric dermatology not seen at this clinic',
    );
  });

  it('evaluates OR conditions and multiple acceptances', () => {
    const result = evaluateTriageRules(
      {
        urgency: 'urgent',
        specialty: 'cardiology',
        referringPractice: 'Harbourside Practice',
        patientAgeYears: 50,
      },
      baseRules,
    );
    assert.equal(result.matchedRuleId, 'rule-senior-cardio');
    assert.equal(result.outcomeType, 'require_acceptances');
    assert.equal(result.requiredAcceptances, 2);
    assert.equal(result.eligibleGroup, 'all_admins');
    assert.equal(result.priority, 'high');
  });

  it('falls back to default rule when no rule matches', () => {
    const result = evaluateTriageRules(
      {
        urgency: 'routine',
        specialty: 'orthopaedics',
        referringPractice: 'Harbourside Practice',
        patientAgeYears: 40,
      },
      baseRules,
    );
    assert.equal(result.matchedRuleId, null);
    assert.equal(result.matchedRuleName, 'Default rule');
    assert.equal(result.requiredAcceptances, 1);
    assert.equal(result.eligibleGroup, 'all_clinicians');
    assert.equal(result.priority, 'normal');
  });
});
