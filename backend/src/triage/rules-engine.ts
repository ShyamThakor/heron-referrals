import type {
  ReferralPriority,
  ReferralSpecialty,
  ReferralUrgency,
  TriageConditionLogic,
  TriageEligibleGroup,
  TriageOutcomeType,
} from '../db/types.js';

export type TriageConditionField =
  | 'urgency'
  | 'specialty'
  | 'referring_practice'
  | 'patient_age';

export type TriageConditionOperator =
  | 'equals'
  | 'not_equals'
  | 'greater_than'
  | 'less_than'
  | 'is_one_of';

export interface TriageCondition {
  field: TriageConditionField;
  operator: TriageConditionOperator;
  value: string | number | Array<string | number>;
}

export interface TriageRuleDefinition {
  id: string;
  name: string;
  sortOrder: number;
  isEnabled: boolean;
  deletedAt: Date | null;
  conditionLogic: TriageConditionLogic;
  conditions: TriageCondition[] | null;
  outcomeType: TriageOutcomeType;
  requiredAcceptances: number | null;
  eligibleGroup: TriageEligibleGroup | null;
  eligibleUserIds: string[] | null;
  priority: ReferralPriority | null;
  rejectionReason: string | null;
}

export interface TriageEvaluationContext {
  urgency: ReferralUrgency | null;
  specialty: ReferralSpecialty | null;
  referringPractice: string | null;
  patientAgeYears: number;
}

export interface TriageEvaluationResult {
  matchedRuleId: string | null;
  matchedRuleName: string;
  outcomeType: TriageOutcomeType;
  requiredAcceptances: number | null;
  eligibleGroup: TriageEligibleGroup | null;
  eligibleUserIds: string[] | null;
  priority: ReferralPriority | null;
  rejectionReason: string | null;
}

const urgencyValues = ['routine', 'soon', 'urgent'];
const specialtyValues = ['cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other'];
const priorities = ['low', 'normal', 'high', 'urgent'];
const groups = ['all_clinicians', 'all_admins', 'named_users'];

function normalizeText(value: string): string {
  return value.trim().toLowerCase();
}

function isAgeValue(value: unknown): value is string | number {
  return (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim())))
    && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
}

export function isValidTriageCondition(value: unknown): value is TriageCondition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { field, operator, value: operand } = value as Record<string, unknown>;
  if (field !== 'patient_age' && field !== 'urgency' && field !== 'specialty' && field !== 'referring_practice') {
    return false;
  }
  if (operator !== 'equals' && operator !== 'not_equals' && operator !== 'is_one_of'
    && (field !== 'patient_age' || (operator !== 'greater_than' && operator !== 'less_than'))) {
    return false;
  }

  const validOperand = (item: unknown) => {
    if (field === 'patient_age') return isAgeValue(item);
    if (typeof item !== 'string' || !item.trim() || item.trim().length > 255) return false;
    const normalized = normalizeText(item);
    if (field === 'urgency') return urgencyValues.includes(normalized);
    if (field === 'specialty') return specialtyValues.includes(normalized);
    return true;
  };
  if (operator === 'is_one_of') {
    return Array.isArray(operand) && operand.length > 0 && operand.every(validOperand);
  }
  return validOperand(operand);
}

function matchesValue(actual: string | number, condition: TriageCondition): boolean {
  const comparable = typeof actual === 'number' ? actual : normalizeText(actual);
  const normalize = typeof actual === 'number' ? Number : (value: string | number) => normalizeText(String(value));
  switch (condition.operator) {
    case 'equals': return comparable === normalize(condition.value as string | number);
    case 'not_equals': return comparable !== normalize(condition.value as string | number);
    case 'greater_than': return typeof actual === 'number' && actual > Number(condition.value);
    case 'less_than': return typeof actual === 'number' && actual < Number(condition.value);
    case 'is_one_of': return (condition.value as Array<string | number>).some((value) => normalize(value) === comparable);
  }
}

function canMatchField(field: TriageConditionField, conditions: TriageCondition[]): boolean {
  const candidates = conditions.flatMap((condition) => Array.isArray(condition.value) ? condition.value : [condition.value]);
  if (field === 'patient_age') {
    // A comparison of whole years can only change at an operand or immediately next to it.
    const ageCandidates = [0, ...candidates.flatMap((value) => {
      const age = Number(value);
      return [age - 1, age, age + 1];
    })].filter((age) => Number.isSafeInteger(age) && age >= 0);
    return ageCandidates.some((age) => conditions.every((condition) => matchesValue(age, condition)));
  }

  if (field === 'referring_practice' && conditions.every((condition) => condition.operator === 'not_equals')) {
    return true;
  }
  const options = field === 'urgency' ? urgencyValues : field === 'specialty' ? specialtyValues : candidates;
  return options.some((option) => conditions.every((condition) => matchesValue(option, condition)));
}

export function validRuleConditions(logic: unknown, conditions: unknown, outcome: unknown): conditions is TriageCondition[] {
  if ((logic !== 'and' && logic !== 'or') || !Array.isArray(conditions) || !conditions.every(isValidTriageCondition)) {
    return false;
  }
  if (conditions.length === 0) return logic === 'and' && outcome === 'require_acceptances';
  if (logic === 'or') return conditions.some((condition) => canMatchField(condition.field, [condition]));

  const fields = new Set(conditions.map((condition) => condition.field));
  return [...fields].every((field) => canMatchField(field, conditions.filter((condition) => condition.field === field)));
}

export function validRuleOutcome(rule: Pick<TriageRuleDefinition,
'outcomeType' | 'requiredAcceptances' | 'eligibleGroup' | 'eligibleUserIds' | 'priority' | 'rejectionReason'>): boolean {
  if (rule.outcomeType === 'auto_reject') {
    return typeof rule.rejectionReason === 'string' && rule.rejectionReason.trim().length > 0
      && rule.rejectionReason.trim().length <= 1000 && rule.requiredAcceptances === null
      && rule.eligibleGroup === null && rule.eligibleUserIds === null && rule.priority === null;
  }
  if (rule.outcomeType !== 'require_acceptances' || rule.rejectionReason !== null
    || rule.requiredAcceptances === null || !Number.isInteger(rule.requiredAcceptances)
    || rule.requiredAcceptances < 1 || rule.requiredAcceptances > 3
    || !rule.eligibleGroup || !groups.includes(rule.eligibleGroup)
    || !rule.priority || !priorities.includes(rule.priority)) {
    return false;
  }
  if (rule.eligibleGroup !== 'named_users') return rule.eligibleUserIds === null;
  return Array.isArray(rule.eligibleUserIds)
    && rule.eligibleUserIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 36 && id.trim() === id)
    && rule.eligibleUserIds.length >= rule.requiredAcceptances
    && new Set(rule.eligibleUserIds).size === rule.eligibleUserIds.length;
}

export function calculateAgeInYears(
  dateOfBirth: string,
  submissionDate: Date,
  timeZone: string,
): number {
  const dobMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth.trim());
  if (!dobMatch) {
    throw new Error('Invalid date of birth for age calculation');
  }
  const dobYear = Number(dobMatch[1]);
  const dobMonth = Number(dobMatch[2]);
  const dobDay = Number(dobMatch[3]);

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(submissionDate);
  const refYear = Number(parts.find((part) => part.type === 'year')?.value);
  const refMonth = Number(parts.find((part) => part.type === 'month')?.value);
  const refDay = Number(parts.find((part) => part.type === 'day')?.value);

  let age = refYear - dobYear;
  if (refMonth < dobMonth || (refMonth === dobMonth && refDay < dobDay)) {
    age -= 1;
  }
  return Math.max(0, age);
}

function getFieldValue(
  context: TriageEvaluationContext,
  field: TriageConditionField,
): string | number | null {
  switch (field) {
    case 'urgency':
      return context.urgency;
    case 'specialty':
      return context.specialty;
    case 'referring_practice':
      return context.referringPractice;
    case 'patient_age':
      return context.patientAgeYears;
  }
}

export function evaluateCondition(
  context: TriageEvaluationContext,
  condition: TriageCondition,
): boolean {
  if (!isValidTriageCondition(condition)) return false;
  const actual = getFieldValue(context, condition.field);
  return actual !== null && actual !== undefined
    && (typeof actual !== 'number' || Number.isSafeInteger(actual))
    && matchesValue(actual, condition);
}

export function evaluateRule(
  context: TriageEvaluationContext,
  rule: TriageRuleDefinition,
): boolean {
  if (!validRuleConditions(rule.conditionLogic, rule.conditions, rule.outcomeType)) return false;
  if (rule.conditions.length === 0) {
    return true;
  }
  if (rule.conditionLogic === 'or') {
    return rule.conditions.some((cond) => evaluateCondition(context, cond));
  }
  return rule.conditions.every((cond) => evaluateCondition(context, cond));
}

export function evaluateTriageRules(
  context: TriageEvaluationContext,
  rules: TriageRuleDefinition[],
): TriageEvaluationResult {
  const activeRules = rules
    .filter((rule) => rule.isEnabled && rule.deletedAt === null && validRuleOutcome(rule))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));

  for (const rule of activeRules) {
    if (evaluateRule(context, rule)) {
      return {
        matchedRuleId: rule.id,
        matchedRuleName: rule.name,
        outcomeType: rule.outcomeType,
        requiredAcceptances: rule.requiredAcceptances,
        eligibleGroup: rule.eligibleGroup,
        eligibleUserIds: rule.eligibleUserIds,
        priority: rule.priority,
        rejectionReason: rule.rejectionReason,
      };
    }
  }

  return {
    matchedRuleId: null,
    matchedRuleName: 'Default rule',
    outcomeType: 'require_acceptances',
    requiredAcceptances: 1,
    eligibleGroup: 'all_clinicians',
    eligibleUserIds: null,
    priority: 'normal',
    rejectionReason: null,
  };
}
