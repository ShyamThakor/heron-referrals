import { createHash } from 'node:crypto';
import type { Insertable } from 'kysely';
import type { Database, ReferralSpecialty, ReferralStatus, ReferralUrgency, TriageDecisionType } from '../types.js';
import { calculateBusinessDeadline } from '../../referrals/business-hours.js';
import { evaluateTriageRules, type TriageRuleDefinition } from '../../triage/rules-engine.js';

export const LARGE_NAMESPACE = 'heron-referrals:large';

export function largeId(entity: string, ordinal: number): string {
  const bytes = createHash('sha256').update(`${LARGE_NAMESPACE}:${entity}:${ordinal}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

type Row<T extends keyof Database> = Insertable<Database[T]>;

export interface LargeDataset {
  organisationId: string;
  asOf: string;
  timezone: string;
  deadlineHours: number;
  adminId: string;
  coordinatorId: string;
  demoClinicianId: string;
}

const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const offset = (date: Date, ms: number) => new Date(+date + ms);
const dateOnly = (date: Date) => date.toISOString().slice(0, 10);
const stamps = (date: Date) => ({ created_at: date, updated_at: date });

const PRACTICES = ['Synthetic North Practice', 'Synthetic West Practice', 'Synthetic Central Practice',
  'Synthetic East Practice', 'Synthetic Out-of-Area Practice', 'Synthetic South Practice'] as const;
const SPECIALTIES: readonly ReferralSpecialty[] = [
  'cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other',
];
// Twenty referrals across ten patients, including single referrals and repeat visits.
const PATIENT_OFFSETS = [0, 1, 2, 3, 4, 5, 5, 6, 6, 7, 7, 7, 8, 8, 8, 8, 9, 9, 9, 9];
export function largePatientReferralRange(start: number, end: number, count: number) {
  const size = PATIENT_OFFSETS.length;
  return [Math.floor(start / size) * size, Math.min(count, Math.ceil(end / size) * size)] as const;
}

const STATUS_WINDOWS: Record<ReferralStatus, readonly [number, number]> = {
  received: [0, 90], awaiting_triage: [0, 150], on_hold: [7, 240], rejected: [3, 729],
  triaged: [0, 220], booked: [3, 729], seen: [18, 729],
};

function mix(value: number): number {
  return (Math.imul(value ^ (value >>> 16), 0x45d9f3b) >>> 0);
}

function statusFor(ordinal: number): ReferralStatus {
  const band = ordinal * 37 % 100;
  if (band < 8) return 'received';
  if (band < 25) return 'awaiting_triage';
  if (band < 30) return 'on_hold';
  if (band < 35) return 'rejected';
  if (band < 50) return 'triaged';
  return band < 75 ? 'booked' : 'seen';
}

function urgencyFor(ordinal: number): ReferralUrgency {
  const band = (ordinal * 71 + Math.floor(ordinal / 100) * 23) % 100;
  return band < 75 ? 'routine' : band < 93 ? 'soon' : 'urgent';
}

export const largeClinicians = [largeId('clinician', 0), largeId('clinician', 1)];

export function largeRules(dataset: LargeDataset): TriageRuleDefinition[] {
  const definitions = [
    [0, 'Synthetic named review', 'named_users', 1, [dataset.demoClinicianId, largeClinicians[0]!]],
    [1, 'Synthetic Admin review', 'all_admins', 1, null],
    [2, 'Synthetic two-clinician review', 'all_clinicians', 2, null],
    [3, 'Synthetic general review', 'all_clinicians', 1, null],
    [4, 'Synthetic out-of-area rejection', null, null, null],
  ] satisfies [number, string, TriageRuleDefinition['eligibleGroup'], number | null, string[] | null][];
  return definitions.map(([index, name, group, threshold, named]): TriageRuleDefinition => ({
    id: largeId('rule', index), name, isEnabled: true, deletedAt: null,
    sortOrder: (index + 1) * 10_000, conditionLogic: 'and',
    conditions: [{ field: 'referring_practice', operator: 'equals', value: PRACTICES[index]! }],
    outcomeType: group === null ? 'auto_reject' : 'require_acceptances',
    eligibleGroup: group, requiredAcceptances: threshold,
    eligibleUserIds: named, priority: group === null ? null : 'normal',
    rejectionReason: group === null ? 'Synthetic out-of-area referral.' : null,
  }));
}

export function buildLargeBatch(
  dataset: LargeDataset, start: number, end: number, rules: TriageRuleDefinition[] = largeRules(dataset),
) {
  const asOf = new Date(dataset.asOf);
  const org = dataset.organisationId;
  const patients: Row<'patients'>[] = [];
  const referrals: Required<Row<'referrals'>>[] = [];
  const rounds: Row<'referral_submission_rounds'>[] = [];
  const decisions: Row<'triage_decisions'>[] = [];

  for (let ordinal = start; ordinal < end; ordinal++) {
    const patientSlot = ordinal % PATIENT_OFFSETS.length;
    const patientOffset = PATIENT_OFFSETS[patientSlot]!;
    const patientOrdinal = Math.floor(ordinal / PATIENT_OFFSETS.length) * 10 + patientOffset;
    const patientId = largeId('patient', patientOrdinal);
    if (patientSlot === 0 || PATIENT_OFFSETS[patientSlot - 1] !== patientOffset) {
      patients.push({
        id: patientId, organisation_id: org, full_name: `Synthetic Patient ${patientOrdinal + 1}`,
        date_of_birth: `${asOf.getUTCFullYear() - 8 - mix(patientOrdinal) % 82}-06-15`,
        clinic_mrn: `SCALE-${patientOrdinal + 1}`, ...stamps(offset(asOf, -730 * DAY)),
      });
    }

    const status = statusFor(ordinal);
    const urgency = urgencyFor(ordinal);
    const specialty = SPECIALTIES[Math.floor(Math.sqrt(mix(ordinal + 11) % 3_600) / 10)]!;
    const submitted = status !== 'received';
    const linked = submitted || mix(ordinal + 7) % 3 !== 0;
    const [earliest, latest] = STATUS_WINDOWS[status];
    // Shared day and minute slots give genuine ties within and across batches.
    const slot = mix(Math.floor(ordinal / 20) + 17);
    const daysAgo = earliest + slot % (latest - earliest + 1);
    const receivedAt = offset(asOf, -daysAgo * DAY - (120 + slot % 36 * 20) * MINUTE);
    const choice = mix(ordinal + 31) % 100;
    const practice = status === 'rejected' && choice < 35 ? PRACTICES[4]
      : PRACTICES[choice < 28 ? 0 : choice < 40 ? 1 : choice < 62 ? 2 : choice < 90 ? 3 : 5]!;
    const id = largeId('referral', ordinal);
    const confirmed = linked;
    const deadline = confirmed && urgency === 'urgent'
      ? calculateBusinessDeadline(receivedAt, dataset.timezone, dataset.deadlineHours) : null;
    const row: Required<Row<'referrals'>> = {
      reviewed_patient_identity: null,
      id, organisation_id: org, patient_id: linked ? patientId : null, status, received_at: receivedAt,
      urgent_deadline_at: deadline, booked_at: null, appointment_at: null,
      referring_practice: practice, referring_doctor: `Dr Synthetic ${slot % 48 + 1}`, letter_date: dateOnly(receivedAt),
      urgency, specialty, urgency_confirmed: confirmed, specialty_confirmed: confirmed, referring_practice_confirmed: confirmed,
      priority: null, external_reference: `SCALE-${ordinal + 1}`, version: confirmed ? 2 : 1,
      seen_at: null, appointment_reference: null, overdue_notified_at: null,
      submitted_by_user_id: null, submitted_at: null, submission_round: 0, deciding_rule_id: null,
      deciding_rule_name: null, required_acceptances: null, eligible_group: null, eligible_user_ids_json: null,
      on_hold_comment: null, rejection_reason: null, triaged_at: null, ...stamps(receivedAt),
    };
    referrals.push(row);
    if (!submitted) continue;

    const submittedAt = offset(receivedAt, 30 * MINUTE);
    // All benchmark conditions use referring practice. Age is unused by these rules.
    const evaluation = evaluateTriageRules({ urgency, specialty, referringPractice: practice, patientAgeYears: 0 }, rules);
    rounds.push({
      organisation_id: org, referral_id: id, submission_round: 1, submitted_at: submittedAt,
      submitted_by_user_id: dataset.coordinatorId,
      snapshot: JSON.stringify({ evaluation, rule: rules.find((rule) => rule.id === evaluation.matchedRuleId) ?? null }),
    });
    Object.assign(row, {
      submitted_by_user_id: dataset.coordinatorId, submitted_at: submittedAt, submission_round: 1,
      deciding_rule_id: evaluation.matchedRuleId, deciding_rule_name: evaluation.matchedRuleName,
      required_acceptances: evaluation.requiredAcceptances, eligible_group: evaluation.eligibleGroup,
      eligible_user_ids_json: evaluation.eligibleUserIds && JSON.stringify(evaluation.eligibleUserIds),
      priority: evaluation.priority, rejection_reason: evaluation.rejectionReason, updated_at: submittedAt, version: 3,
    });

    if (evaluation.outcomeType === 'auto_reject') continue;
    const threshold = evaluation.requiredAcceptances!;
    if (status === 'awaiting_triage' && (threshold === 1 || choice % 2 === 0)) continue;
    const type: TriageDecisionType = status === 'on_hold' ? 'on_hold' : status === 'rejected' ? 'reject' : 'accept';
    const finalAcceptance = type === 'accept' && status !== 'awaiting_triage';
    const voters = evaluation.eligibleGroup === 'all_admins' ? [dataset.adminId]
      : evaluation.eligibleUserIds ?? [dataset.demoClinicianId, ...largeClinicians];
    const count = finalAcceptance ? threshold : 1;
    const comment = type === 'accept' ? null : 'Synthetic triage decision.';
    for (let vote = 0; vote < count; vote++) {
      const decidedAt = offset(submittedAt, (vote + 1) * MINUTE);
      decisions.push({
        id: largeId('decision', ordinal * 2 + vote), organisation_id: org, referral_id: id,
        submission_round: 1, decided_by_user_id: voters[(ordinal + vote) % voters.length]!, decision: type,
        comment, decided_at: decidedAt, created_at: decidedAt,
      });
    }
    if (status === 'awaiting_triage') continue;
    const decidedAt = decisions.at(-1)!.decided_at!;
    row.updated_at = decidedAt;
    row.version++;
    if (type === 'on_hold') row.on_hold_comment = comment;
    if (type === 'reject') row.rejection_reason = comment;
    if (finalAcceptance) row.triaged_at = decidedAt;
    if (status === 'booked' || status === 'seen') {
      row.booked_at = offset(decidedAt, DAY);
      row.appointment_at = status === 'seen' ? offset(row.booked_at, 7 * DAY) : offset(asOf, (1 + slot % 21) * DAY);
      row.updated_at = status === 'seen' ? offset(row.appointment_at, 30 * MINUTE) : row.booked_at;
      row.version += status === 'seen' ? 2 : 1;
    }
  }
  return { patients, referrals, rounds, decisions };
}
