import type { CsvExportsTable } from '../exports/types.js';
import type { NotificationDeliveriesTable, WebhookSubscriptionsTable } from '../notifications/types.js';
import type { ColumnType, Generated } from 'kysely';
import type { TriageEvaluationResult, TriageRuleDefinition } from '../triage/rules-engine.js';

export type UserRole = 'admin' | 'coordinator' | 'clinician';

export type ReferralStatus =
  | 'received'
  | 'awaiting_triage'
  | 'on_hold'
  | 'rejected'
  | 'triaged'
  | 'booked'
  | 'seen';

export type ReferralUrgency = 'routine' | 'soon' | 'urgent';

export type ReferralSpecialty =
  | 'cardiology'
  | 'dermatology'
  | 'orthopaedics'
  | 'neurology'
  | 'gastroenterology'
  | 'other';

export type ReferralPriority = 'low' | 'normal' | 'high' | 'urgent';

export type DocumentProcessingStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed';

export type TriageConditionLogic = 'and' | 'or';
export type TriageOutcomeType = 'require_acceptances' | 'auto_reject';
export type TriageEligibleGroup = 'all_clinicians' | 'all_admins' | 'named_users';
export type TriageDecisionType = 'accept' | 'reject' | 'on_hold';

export interface OrganisationsTable {
  id: string;
  name: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface UsersTable {
  id: string;
  organisation_id: string;
  name: string;
  email: string;
  password_hash: string;
  role: UserRole;
  timezone: string;
  is_active: Generated<boolean>;
  session_revision: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface OrganisationSettingsTable {
  id: string;
  organisation_id: string;
  timezone: string;
  urgent_deadline_business_hours: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface AuditLogsTable {
  id: string;
  organisation_id: string;
  actor_user_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  details: ColumnType<
    Record<string, unknown>,
    string | Record<string, unknown>,
    string | Record<string, unknown>
  >;
  created_at: Generated<Date>;
}

export interface PatientsTable {
  id: string;
  organisation_id: string;
  full_name: string;
  date_of_birth: Date | string;
  clinic_mrn: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type PartnerKeyScope = 'read-only' | 'read-write';

export interface PartnerApiKeysTable {
  id: string;
  organisation_id: string;
  secret_hash: Buffer;
  scope: PartnerKeyScope;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
}

export interface ReviewedPatientIdentity {
  fullName: string | null;
  dateOfBirth: string | null;
  clinicMrn: string | null;
}

export interface ReferralsTable {
  id: string;
  organisation_id: string;
  patient_id: string | null;
  reviewed_patient_identity: ColumnType<ReviewedPatientIdentity | string | null, string | null | undefined, string | null>;
  status: Generated<ReferralStatus>;
  received_at: Generated<Date>;
  urgent_deadline_at: Date | null;
  booked_at: Date | null;
  appointment_at: Date | null;
  seen_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  appointment_reference: ColumnType<string | null, string | null | undefined, string | null>;
  referring_practice: string | null;
  referring_doctor: string | null;
  letter_date: Date | string | null;
  urgency_confirmed: Generated<boolean>;
  specialty_confirmed: Generated<boolean>;
  referring_practice_confirmed: Generated<boolean>;
  urgency: ReferralUrgency | null;
  specialty: ReferralSpecialty | null;
  priority: ReferralPriority | null;
  external_reference: string | null;
  version: Generated<number>;
  submitted_by_user_id: string | null;
  submitted_at: Date | null;
  submission_round: Generated<number>;
  deciding_rule_id: string | null;
  deciding_rule_name: string | null;
  required_acceptances: number | null;
  eligible_group: TriageEligibleGroup | null;
  eligible_user_ids_json: ColumnType<
    string[] | null,
    string | null,
    string | null
  >;
  on_hold_comment: string | null;
  rejection_reason: string | null;
  triaged_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ReferralDocumentsTable {
  id: string;
  organisation_id: string;
  referral_id: string;
  original_filename: string;
  storage_key: string;
  mime_type: string;
  file_size_bytes: number;
  processing_status: Generated<DocumentProcessingStatus>;
  processing_error: string | null;
  processing_token: string | null;
  processing_expires_at: Date | null;
  processing_attempts: Generated<number>;
  recovery_after: Date | null;
  processed_at: Date | null;
  uploaded_at: Generated<Date>;
  created_at: Generated<Date>;
}

export interface ReferralExtractionsTable {
  id: string;
  organisation_id: string;
  referral_id: string;
  document_id: string;
  extracted_text: string | null;
  patient_name: string | null;
  patient_name_confidence: string | number | null;
  patient_dob: Date | string | null;
  patient_dob_confidence: string | number | null;
  patient_mrn: string | null;
  patient_mrn_confidence: string | number | null;
  referring_practice: string | null;
  referring_practice_confidence: string | number | null;
  referring_doctor: string | null;
  referring_doctor_confidence: string | number | null;
  letter_date: Date | string | null;
  letter_date_confidence: string | number | null;
  urgency: ReferralUrgency | null;
  urgency_confidence: string | number | null;
  suggested_specialty: ReferralSpecialty | null;
  suggested_specialty_confidence: string | number | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface TriageRulesTable {
  id: string;
  organisation_id: string;
  name: string;
  description: string | null;
  sort_order: number;
  is_enabled: Generated<boolean>;
  condition_logic: Generated<TriageConditionLogic>;
  conditions_json: ColumnType<
    Array<Record<string, unknown>>,
    string,
    string
  >;
  outcome_type: TriageOutcomeType;
  required_acceptances: number | null;
  eligible_group: TriageEligibleGroup | null;
  eligible_user_ids_json: ColumnType<
    string[] | null,
    string | null,
    string | null
  >;
  priority: ReferralPriority | null;
  rejection_reason: string | null;
  deleted_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SubmissionSnapshot {
  evaluation: TriageEvaluationResult;
  rule: TriageRuleDefinition | null;
}

interface ReferralSubmissionRoundsTable {
  organisation_id: string;
  referral_id: string;
  submission_round: number;
  submitted_at: Date;
  submitted_by_user_id: string;
  snapshot: ColumnType<SubmissionSnapshot | string, string, never>;
}

export interface TriageDecisionsTable {
  id: string;
  organisation_id: string;
  referral_id: string;
  submission_round: Generated<number>;
  decided_by_user_id: string;
  decision: TriageDecisionType;
  comment: string | null;
  decided_at: Generated<Date>;
  created_at: Generated<Date>;
}

export interface TriageNotesTable {
  id: string;
  organisation_id: string;
  referral_id: string;
  author_user_id: string;
  note_text: string;
  submission_round: Generated<number | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface Database {
  organisations: OrganisationsTable;
  csv_exports: CsvExportsTable;
  notification_deliveries: NotificationDeliveriesTable;
  webhook_subscriptions: WebhookSubscriptionsTable;
  partner_api_keys: PartnerApiKeysTable;
  users: UsersTable;
  organisation_settings: OrganisationSettingsTable;
  audit_logs: AuditLogsTable;
  patients: PatientsTable;
  patient_identity_guards: {
    organisation_id: string;
    identity_key: string;
  };
  referrals: ReferralsTable & {
    overdue_notified_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
    notification_overdue_due: ColumnType<Date | null, never, never>;
  };
  referral_documents: ReferralDocumentsTable;
  referral_extractions: ReferralExtractionsTable;
  triage_rules: TriageRulesTable;
  triage_decisions: TriageDecisionsTable;
  referral_submission_rounds: ReferralSubmissionRoundsTable;
  triage_notes: TriageNotesTable;
}
