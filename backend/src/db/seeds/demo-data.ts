import { createHash } from 'node:crypto';
import type { Insertable } from 'kysely';
import type { Database, ReferralSpecialty, ReferralStatus, ReferralUrgency, TriageDecisionType, UserRole } from '../types.js';
import { calculateBusinessDeadline, DEFAULT_DEADLINE_HOURS } from '../../referrals/business-hours.js';
import { calculateAgeInYears, evaluateTriageRules, type TriageRuleDefinition } from '../../triage/rules-engine.js';

export const DEMO_NAMESPACE = 'heron-referrals:demo';
export const DEMO_AS_OF = '2026-12-15T12:00:00.000Z';
export const DEMO_PASSWORD = 'HeronLocalDemo!2026';

type Row<T extends keyof Database> = Insertable<Database[T]>;

export function demoId(entity: string, ordinal: number): string {
  const bytes = createHash('sha256').update(`${DEMO_NAMESPACE}:${entity}:${ordinal}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const offset = (date: Date, milliseconds: number) => new Date(+date + milliseconds);
const stamps = (date: Date) => ({ created_at: date, updated_at: date });
const dateOnly = (date: Date) => date.toISOString().slice(0, 10);

const TEAM = [
  ['admin', 'Avery', 'admin'], ['coordinator', 'Morgan', 'coordinator'],
  ['clinician1', 'Rowan', 'clinician'], ['clinician2', 'Taylor', 'clinician'],
] as const satisfies readonly (readonly [string, string, UserRole])[];

const SPECIALTIES = ['cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other'] as const;
const URGENCIES = ['routine', 'soon', 'urgent'] as const;

interface Scenario {
  status: ReferralStatus;
  specialty?: ReferralSpecialty;
  urgency?: ReferralUrgency;
  unlinked?: boolean;
  partial?: boolean;
  autoReject?: boolean;
  resubmitted?: boolean;
  recent?: boolean;
  lateBooking?: boolean;
}

const SCENARIOS: readonly Scenario[] = [
  { status: 'received', unlinked: true }, { status: 'received', unlinked: true },
  { status: 'received' }, { status: 'received' }, { status: 'received' },
  { status: 'awaiting_triage', specialty: 'cardiology' },
  { status: 'awaiting_triage', specialty: 'dermatology', partial: true },
  { status: 'awaiting_triage', specialty: 'orthopaedics' },
  { status: 'awaiting_triage', specialty: 'neurology', resubmitted: true },
  { status: 'awaiting_triage', specialty: 'gastroenterology' },
  { status: 'on_hold' }, { status: 'on_hold' }, { status: 'on_hold' },
  { status: 'rejected' }, { status: 'rejected', autoReject: true },
  { status: 'triaged', urgency: 'urgent' }, { status: 'triaged', urgency: 'urgent', recent: true },
  { status: 'triaged', urgency: 'routine' }, { status: 'triaged', urgency: 'soon' },
  { status: 'booked', urgency: 'urgent', lateBooking: true }, { status: 'booked' }, { status: 'booked' },
  { status: 'seen' }, { status: 'seen' },
];

function demoTenant(index: number, name: string, domain: string, timezone: string, asOf: Date) {
  const id = (entity: string, ordinal = 0) => demoId(entity, index * 1_000 + ordinal);
  const organisationId = id('organisation');
  const created = offset(asOf, -90 * DAY);
  const organisation: Row<'organisations'> = { id: organisationId, name, ...stamps(created) };
  const settings: Row<'organisation_settings'> = {
    id: id('settings'), organisation_id: organisationId, timezone,
    urgent_deadline_business_hours: DEFAULT_DEADLINE_HOURS, ...stamps(created),
  };
  const users = TEAM.map(([account, firstName, role], ordinal): Omit<Row<'users'>, 'password_hash'> => ({
    id: id('user', ordinal), organisation_id: organisationId, role, timezone, is_active: true,
    name: `${firstName} ${index === 0 ? 'Demo Brook' : 'Demo Vale'}`,
    email: `${account}@${domain}`, ...stamps(created),
  }));
  const coordinator = users[1]!;
  const clinicians = [users[2]!.id, users[3]!.id];

  const patients = Array.from({ length: 18 }, (_, ordinal) => ({
    id: id('patient', ordinal), organisation_id: organisationId,
    full_name: `Demo ${index === 0 ? 'Brook' : 'Vale'} Patient ${ordinal + 1}`,
    date_of_birth: `${asOf.getUTCFullYear() - 24 - ordinal * 2}-06-15`,
    clinic_mrn: `DEMO-${index + 1}-${ordinal + 1}`, ...stamps(created),
  }));

  const rejectedPractice = 'Demo Out-of-Area Practice';
  const definitions: TriageRuleDefinition[] = [
    {
      id: id('rule', 0), name: 'Out-of-area referrals', sortOrder: 10, isEnabled: true, deletedAt: null,
      conditionLogic: 'and', conditions: [{ field: 'referring_practice', operator: 'equals', value: rejectedPractice }],
      outcomeType: 'auto_reject', requiredAcceptances: null, eligibleGroup: null,
      eligibleUserIds: null, priority: null, rejectionReason: 'Synthetic out-of-area referral.',
    },
    {
      id: id('rule', 1), name: 'Named cardiology reviewer', sortOrder: 20, isEnabled: true, deletedAt: null,
      conditionLogic: 'and', conditions: [{ field: 'specialty', operator: 'equals', value: 'cardiology' }],
      outcomeType: 'require_acceptances', requiredAcceptances: 1, eligibleGroup: 'named_users',
      eligibleUserIds: [clinicians[0]!], priority: 'high', rejectionReason: null,
    },
    {
      id: id('rule', 2), name: 'Two dermatology reviews', sortOrder: 30, isEnabled: true, deletedAt: null,
      conditionLogic: 'and', conditions: [{ field: 'specialty', operator: 'equals', value: 'dermatology' }],
      outcomeType: 'require_acceptances', requiredAcceptances: 2, eligibleGroup: 'all_clinicians',
      eligibleUserIds: null, priority: 'normal', rejectionReason: null,
    },
  ];
  const rules: Row<'triage_rules'>[] = definitions.map((rule) => ({
    id: rule.id, organisation_id: organisationId, name: rule.name, description: null, sort_order: rule.sortOrder,
    is_enabled: rule.isEnabled, condition_logic: rule.conditionLogic, conditions_json: JSON.stringify(rule.conditions),
    outcome_type: rule.outcomeType, required_acceptances: rule.requiredAcceptances,
    eligible_group: rule.eligibleGroup, eligible_user_ids_json: rule.eligibleUserIds && JSON.stringify(rule.eligibleUserIds),
    priority: rule.priority, rejection_reason: rule.rejectionReason, deleted_at: rule.deletedAt, ...stamps(created),
  }));
  const rounds: Row<'referral_submission_rounds'>[] = [];
  const decisions: Row<'triage_decisions'>[] = [];

  const referrals: Required<Row<'referrals'>>[] = SCENARIOS.map((scenario, ordinal) => {
    const referralId = id('referral', ordinal);
    const patient = patients[(ordinal + patients.length - 2) % patients.length]!;
    const received = offset(asOf, scenario.recent ? -4 * 60 * MINUTE : -(ordinal + 1) * DAY);
    const urgency = scenario.urgency ?? URGENCIES[ordinal % URGENCIES.length]!;
    const specialty = scenario.specialty ?? SPECIALTIES[ordinal % SPECIALTIES.length]!;
    const practice = scenario.autoReject ? rejectedPractice : 'Demo Riverside Practice';
    const submitted = scenario.status !== 'received';
    const confirmed = !scenario.unlinked;
    const deadline = urgency === 'urgent' && confirmed ? calculateBusinessDeadline(received, timezone, DEFAULT_DEADLINE_HOURS) : null;
    const row: Required<Row<'referrals'>> = {
      reviewed_patient_identity: null,
      id: referralId, organisation_id: organisationId, patient_id: confirmed ? patient.id : null,
      status: scenario.status, received_at: received, urgent_deadline_at: deadline,
      booked_at: null, appointment_at: null, referring_practice: practice, referring_doctor: 'Dr Demo River',
      letter_date: dateOnly(received), urgency, specialty, priority: null,
      urgency_confirmed: confirmed, specialty_confirmed: confirmed, referring_practice_confirmed: confirmed,
      external_reference: `DEMO-${index + 1}-${ordinal + 1}`, version: confirmed ? 2 : 1,
      seen_at: null, appointment_reference: null, overdue_notified_at: null,
      submitted_by_user_id: null, submitted_at: null, submission_round: 0,
      deciding_rule_id: null, deciding_rule_name: null, required_acceptances: null,
      eligible_group: null, eligible_user_ids_json: null, on_hold_comment: null, rejection_reason: null,
      triaged_at: null, ...stamps(received),
    };
    if (!submitted) return row;

    const roundCount = scenario.resubmitted ? 2 : 1;
    const addDecision = (round: number, voter: number, decision: TriageDecisionType, date: Date, comment: string | null) => {
      decisions.push({
        id: id('decision', ordinal * 10 + round * 2 + voter), organisation_id: organisationId, referral_id: referralId,
        submission_round: round, decided_by_user_id: clinicians[voter]!, decision, comment, decided_at: date, created_at: date,
      });
    };

    for (let round = 1; round <= roundCount; round++) {
      const submittedAt = offset(received, round * 30 * MINUTE);
      const evaluation = evaluateTriageRules({
        urgency, specialty, referringPractice: practice,
        patientAgeYears: calculateAgeInYears(patient.date_of_birth, submittedAt, timezone),
      }, definitions);
      rounds.push({
        organisation_id: organisationId, referral_id: referralId, submission_round: round,
        submitted_at: submittedAt, submitted_by_user_id: coordinator.id,
        snapshot: JSON.stringify({ evaluation, rule: definitions.find((rule) => rule.id === evaluation.matchedRuleId) ?? null }),
      });
      if (round < roundCount) {
        addDecision(round, 1, 'on_hold', offset(submittedAt, MINUTE), 'Synthetic request for more information.');
        continue;
      }
      Object.assign(row, {
        submitted_by_user_id: coordinator.id, submitted_at: submittedAt, submission_round: round,
        deciding_rule_id: evaluation.matchedRuleId, deciding_rule_name: evaluation.matchedRuleName,
        required_acceptances: evaluation.requiredAcceptances, eligible_group: evaluation.eligibleGroup,
        eligible_user_ids_json: evaluation.eligibleUserIds && JSON.stringify(evaluation.eligibleUserIds),
        priority: evaluation.priority, rejection_reason: evaluation.rejectionReason, updated_at: submittedAt,
        version: round === 2 ? 5 : 3,
      });
      const decidedAt = offset(submittedAt, MINUTE);
      if (scenario.status === 'on_hold' || (scenario.status === 'rejected' && !scenario.autoReject)) {
        const hold = scenario.status === 'on_hold';
        const comment = hold ? 'Synthetic request for more information.' : 'Synthetic manual rejection.';
        addDecision(round, 0, hold ? 'on_hold' : 'reject', decidedAt, comment);
        Object.assign(row, { on_hold_comment: hold ? comment : null, rejection_reason: hold ? null : comment,
          updated_at: decidedAt, version: 4 });
      }
      if (scenario.partial || scenario.status === 'triaged' || scenario.status === 'booked' || scenario.status === 'seen') {
        const accepted = scenario.partial ? 1 : evaluation.requiredAcceptances!;
        for (let voter = 0; voter < accepted; voter++) {
          addDecision(round, voter, 'accept', offset(decidedAt, voter * MINUTE), null);
        }
        const lastDecision = offset(decidedAt, (accepted - 1) * MINUTE);
        // The application increments the referral version only when the final vote changes status.
        if (!scenario.partial) Object.assign(row, { triaged_at: lastDecision, updated_at: lastDecision, version: 4 });
      }
    }

    if (scenario.status === 'booked' || scenario.status === 'seen') {
      const booked = scenario.lateBooking ? offset(asOf, -DAY) : offset(row.triaged_at!, MINUTE);
      const appointment = offset(asOf, (scenario.status === 'seen' ? -2 : 3) * DAY);
      Object.assign(row, {
        booked_at: booked, appointment_at: appointment, version: scenario.status === 'seen' ? 6 : 5,
        updated_at: scenario.status === 'seen' ? offset(appointment, 30 * MINUTE) : booked,
      });
    }
    return row;
  });

  const note: Row<'triage_notes'> = {
    id: id('note'), organisation_id: organisationId, referral_id: referrals[10]!.id,
    author_user_id: clinicians[0]!, note_text: 'Synthetic private note for the demo. No real patient information.',
    ...stamps(referrals[10]!.updated_at!),
  };
  return { organisation, settings, users, patients, rules, referrals, rounds, decisions, note, markerId: id('marker') };
}

export function buildDemoDataset(asOf: Date) {
  return [
    demoTenant(0, 'Demo Brook Clinic', 'brook.example.org', 'Europe/London', asOf),
    demoTenant(1, 'Demo Vale Clinic', 'vale.example.org', 'Asia/Kolkata', asOf),
  ];
}
