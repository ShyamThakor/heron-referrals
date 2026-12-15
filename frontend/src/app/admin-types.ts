import type { Role } from './api';

export interface Report {
  timezone: string;
  receivedFrom: string;
  receivedTo: string;
  months: { month: string; urgentOnTime: number; urgentMissed: number; urgentPending: number; urgentUnknown: number }[];
  volume: { month: string; specialty: string | null; received: number }[];
  booking: { specialty: string | null; booked: number; averageDays: number | null }[];
}

export interface CsvExport {
  id: string;
  status: 'pending' | 'processing' | 'ready' | 'failed' | 'expired';
  createdAt: string;
  expiresAt: string;
  rowCount: number | null;
}

export interface StaffUser { id: string; name: string; email: string; role: Role; timezone: string; active: boolean }
export interface StaffPage { users: StaffUser[]; nextCursor: string | null }
export type StaffFields = Omit<StaffUser, 'id'>;

export interface TriageCondition {
  field: 'urgency' | 'specialty' | 'referring_practice' | 'patient_age';
  operator: 'equals' | 'not_equals' | 'greater_than' | 'less_than' | 'is_one_of';
  value: string | number | Array<string | number>;
}

export interface RuleFields {
  name: string;
  description: string | null;
  isEnabled: boolean;
  conditionLogic: 'and' | 'or';
  conditions: TriageCondition[];
  outcomeType: 'require_acceptances' | 'auto_reject';
  requiredAcceptances: number | null;
  eligibleGroup: 'all_clinicians' | 'all_admins' | 'named_users' | null;
  eligibleUserIds: string[] | null;
  priority: 'low' | 'normal' | 'high' | 'urgent' | null;
  rejectionReason: string | null;
}
export type TriageRule = Omit<RuleFields, 'conditions'> & {
  id: string;
  sortOrder: number;
  conditions: TriageCondition[] | null;
};

export type KeyScope = 'read-only' | 'read-write';
export interface PartnerKey { id: string; scope: KeyScope; createdAt: string; expiresAt: string | null; revokedAt: string | null }

export const webhookEvents = ['referral.status_changed', 'referral.triaged', 'referral.booked'] as const;
export type WebhookEvent = typeof webhookEvents[number];
export interface Webhook { id: string; url: string; events: WebhookEvent[]; active: boolean; secretActivatesAt: string | null }
export interface WebhookDelivery {
  id: string; eventId: string; type: WebhookEvent; status: string; attempts: number; lastHttpStatus: number | null; createdAt: string;
}

export interface AuditPage {
  items: { id: string; actorUserId: string | null; createdAt: string; action: string; details: Record<string, unknown> }[];
  total: number;
}
