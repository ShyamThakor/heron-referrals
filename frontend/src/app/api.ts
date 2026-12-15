import type { ReassignmentOptions, ReviewerGroup } from './referral-detail-types';
import type { PatientIdentity, PatientMatching, ReferralReview, SubmissionResult } from './intake-types';
import type { ReferralDocument, ReferralExtraction, ReferralWorkflowEvent, SubmissionHistory, TriageNote } from './referral-detail-types';
import type {
  AuditPage, CsvExport, KeyScope, PartnerKey, Report, RuleFields, StaffFields, StaffPage, StaffUser,
  TriageRule, Webhook, WebhookDelivery,
} from './admin-types';
import { isOrganisationTimezone } from './referral-dates';

export type Role = 'admin' | 'coordinator' | 'clinician';

export interface User {
  id: string;
  organisationId: string;
  name: string;
  role: Role;
  timezone: string;
}

export interface Settings {
  timezone: string;
  urgentDeadlineBusinessHours: number;
}

export interface BookingFields {
  id: string;
  status: string;
  version: number;
  urgentDeadlineAt: string | null;
  bookedAt: string | null;
  appointmentAt: string | null;
  bookedAfterDeadline: boolean;
  appointmentAfterDeadline: boolean;
  overdue: boolean;
}

export interface ReferralDetails {
  referral: BookingFields & {
    receivedAt: string;
    urgency: string | null;
    urgencyConfirmed: boolean;
    specialty: string | null;
    referringPractice: string | null;
    referringDoctor: string | null;
    letterDate: string | null;
    submittedAt: string | null;
    submissionRound: number;
    specialtyConfirmed: boolean;
    onHoldComment: string | null;
    seenAt: string | null;
    appointmentReference: string | null;
    canDecide?: boolean;
    canReassign?: boolean;
    canMarkSeen?: boolean;
    reviewerGroup: ReviewerGroup | null;
    reviewerNames: string[];
    priority: string | null;
    decidingRuleName: string | null;
    externalReference: string | null;
  };
  patient: { id?: string; fullName: string; dateOfBirth: string | null; clinicMrn: string | null } | null;
  document: ReferralDocument | null;
  extraction: ReferralExtraction | null;
  workflowEvents: ReferralWorkflowEvent[];
  reviewedPatient: PatientIdentity | null;
  patientMatching: PatientMatching | null;
}

export interface ReferralListFilters {
  status?: string;
  clinicianId?: string;
  clinicianScope?: 'current' | 'participated';
  specialty?: string;
  urgency?: string;
  receivedFrom?: string;
  receivedTo?: string;
}

export interface ReferralListSort {
  sort: 'receivedAt' | 'updatedAt';
  direction: 'asc' | 'desc';
}

export interface ReferralListItem {
  id: string;
  status: string;
  patient: { fullName: string } | null;
  specialty: string | null;
  urgency: string | null;
  urgencyConfirmed: boolean;
  receivedAt: string;
  updatedAt: string;
  urgentDeadlineAt: string | null;
  bookedAt: string | null;
  appointmentAt: string | null;
  overdue: boolean;
}

type ReferralListPage = { referrals: ReferralListItem[]; nextCursor: string | null };

type OverdueItem = Pick<BookingFields, 'id' | 'status' | 'version'> & { urgentDeadlineAt: string };
type OverduePage = { referrals: OverdueItem[]; nextCursor: string | null };

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly currentVersion?: number) {
    super(message);
  }
}

async function request<T>(path: string, options: RequestInit = {}, token?: string, onExpired?: () => void): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  if (options.body) headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`/api${path}`, { ...options, headers, cache: 'no-store' });
  if (response.status === 401 && !options.signal?.aborted) onExpired?.();
  if (!response.ok) {
    const body = response.status < 500 ? await response.json().catch(() => null) : null;
    throw new ApiError(response.status, typeof body?.error === 'string'
      ? body.error : 'The request could not be completed. Please try again.',
      Number.isSafeInteger(body?.currentVersion) ? body.currentVersion : undefined);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function signIn(input: { email: string; password: string }) {
  return request<{ accessToken: string; user: User }>('/auth/login', { method: 'POST', body: JSON.stringify(input) });
}

export async function restoreSession(accessToken: string, signal: AbortSignal) {
  const { user } = await request<{ user: User }>('/auth/me', { signal }, accessToken);
  return { accessToken, user };
}

function referralParams(filters: ReferralListFilters, sort?: ReferralListSort) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) if (value !== undefined) params.set(name, value);
  if (sort) {
    params.set('sort', sort.sort);
    params.set('direction', sort.direction);
  }
  return params;
}

export function createApi(token: string, onExpired: () => void) {
  const call = <T>(path: string, options?: RequestInit) => request<T>(path, options, token, onExpired);
  const write = <T>(path: string, method: string, data?: unknown, signal?: AbortSignal) =>
    call<T>(path, { method, body: data === undefined ? undefined : JSON.stringify(data), signal });
  const record = (path: string, id: string) => path + '/' + encodeURIComponent(id);
  return {
    signOut: () => call('/auth/logout', { method: 'POST' }),
    getOrganisationTimezone: async (signal: AbortSignal) => {
      const data = await call<{ timezone?: unknown } | null>('/organisation-settings/timezone', { signal });
      if (!isOrganisationTimezone(data?.timezone)) throw new ApiError(503, 'Organisation timezone is unavailable.');
      return data.timezone;
    },
    getSettings: async (signal: AbortSignal) =>
      (await call<{ settings: Settings }>('/organisation-settings', { signal })).settings,
    saveSettings: async (settings: Settings, signal: AbortSignal) =>
      (await call<{ settings: Settings }>('/organisation-settings', {
        method: 'PATCH', body: JSON.stringify(settings), signal,
      })).settings,
    getReferral: (id: string, signal: AbortSignal) =>
      call<ReferralDetails>(`/referrals/${encodeURIComponent(id)}`, { signal }),
    uploadReferral: (file: File, signal: AbortSignal, onProgress: (progress: number) => void) =>
      new Promise<{ referral: { id: string } }>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/referrals/upload');
        xhr.responseType = 'json';
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.setRequestHeader('Accept', 'application/json');
        const abort = () => xhr.abort();
        signal.addEventListener('abort', abort, { once: true });
        xhr.addEventListener('loadend', () => signal.removeEventListener('abort', abort), { once: true });
        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable) onProgress(event.loaded / event.total);
        });
        xhr.onload = () => {
          if (xhr.status === 401 && !signal.aborted) onExpired();
          if (xhr.status === 201 && xhr.response?.referral?.id) resolve(xhr.response);
          else reject(new ApiError(xhr.status, xhr.status < 500 && typeof xhr.response?.error === 'string'
            ? xhr.response.error : 'The referral could not be uploaded. Check Referrals before retrying.'));
        };
        xhr.onerror = () => reject(new ApiError(0, 'The connection was interrupted. Check Referrals before retrying.'));
        xhr.onabort = () => reject(signal.reason);
        const form = new FormData();
        form.append('file', file.type === 'application/pdf' ? file : file.slice(0, file.size, 'application/pdf'), file.name);
        xhr.send(form);
      }),
    retryReferralExtraction: (id: string, documentId: string, signal: AbortSignal) =>
      write(record('/referrals', id) + '/documents/' + encodeURIComponent(documentId) + '/retry', 'POST', undefined, signal),
    saveReferralReview: (id: string, fields: ReferralReview, signal: AbortSignal) =>
      write<ReferralDetails>(record('/referrals', id), 'PATCH', fields, signal),
    confirmReferralPatient: (id: string, version: number, selection: { patientId: string } | { createPatient: PatientIdentity }, signal: AbortSignal) =>
      write(record('/referrals', id) + '/patient', 'POST', { expectedVersion: version, ...selection }, signal),
    submitReferral: (id: string, version: number, round: number, signal: AbortSignal) =>
      write<SubmissionResult>(record('/referrals', id) + '/submit', 'POST',
        { expectedVersion: version, expectedSubmissionRound: round }, signal),
    getReferralDocument: async (id: string, documentId: string, signal: AbortSignal) => {
      const response = await fetch(`/api${record('/referrals', id)}/documents/${encodeURIComponent(documentId)}/file`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/pdf' }, signal, cache: 'no-store',
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/pdf') {
        throw new ApiError(response.status, 'The referral letter could not be loaded.');
      }
      return response.blob();
    },
    getSubmissionHistory: (id: string, signal: AbortSignal) =>
      call<SubmissionHistory>(record('/referrals', id) + '/submission-rounds', { signal }),
    getReassignmentOptions: (id: string, signal: AbortSignal) =>
      call<ReassignmentOptions>(record('/referrals', id) + '/reassignment-options', { signal }),
    reassignReferral: (id: string, input: { expectedVersion: number; expectedSubmissionRound: number;
      eligibleGroup: ReviewerGroup; eligibleUserIds: string[] }, signal: AbortSignal) =>
      write(record('/referrals', id) + '/reassign', 'POST', input, signal),
    recordTriageDecision: (id: string, decision: 'accept' | 'reject' | 'on_hold', submissionRound: number,
      expectedVersion: number, comment: string, signal: AbortSignal) =>
      write(record('/referrals', id) + '/triage', 'POST', { decision, submissionRound, expectedVersion, comment }, signal),
    markReferralSeen: (id: string, expectedVersion: number, appointmentReference: string, signal: AbortSignal) =>
      write(record('/referrals', id) + '/seen', 'POST', { expectedVersion, appointmentReference }, signal),
    editTriageNote: (id: string, noteId: string, noteText: string, expectedUpdatedAt: string, signal: AbortSignal) =>
      write(record('/referrals', id) + '/triage-notes/' + encodeURIComponent(noteId), 'PATCH', { noteText, expectedUpdatedAt }, signal),
    createTriageNote: (id: string, noteText: string, signal: AbortSignal) =>
      write(record('/referrals', id) + '/triage-notes', 'POST', { noteText }, signal),
    getTriageNotes: (id: string, signal: AbortSignal) =>
      call<{ notes: TriageNote[] }>(record('/referrals', id) + '/triage-notes', { signal }),
    book: async (id: string, input: { appointmentAt: string; expectedVersion: number }, signal: AbortSignal) =>
      (await call<{ referral: BookingFields }>(`/referrals/${encodeURIComponent(id)}/book`, {
        method: 'POST', body: JSON.stringify(input), signal,
      })).referral,
    listReferrals: (filters: ReferralListFilters, sort: ReferralListSort, cursor: string | null, signal: AbortSignal, limit?: number) => {
      const params = referralParams(filters, sort);
      if (limit !== undefined) params.set('limit', String(limit));
      if (cursor) params.set('cursor', cursor);
      return call<ReferralListPage>(`/referrals?${params}`, { signal });
    },
    getReport: (filters: ReferralListFilters, signal: AbortSignal) =>
      call<Report>(`/reports/referrals?${referralParams(filters)}`, { signal }),
    requestExport: (filters: ReferralListFilters, sort: ReferralListSort, signal: AbortSignal) =>
      write<{ export: CsvExport }>(`/csv-exports?${referralParams(filters, sort)}`, 'POST', undefined, signal),
    listExports: (signal: AbortSignal) => call<{ exports: CsvExport[] }>('/csv-exports', { signal }),
    downloadExport: async (id: string, signal: AbortSignal) => {
      const response = await fetch(`/api/csv-exports/${encodeURIComponent(id)}/file`, {
        headers: { Authorization: `Bearer ${token}` }, signal, cache: 'no-store',
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok) throw new ApiError(response.status, 'This CSV is unavailable. Refresh the export list.');
      return response.blob();
    },
    listUsers: (signal: AbortSignal, cursor?: string) =>
      call<StaffPage>(`/users${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`, { signal }),
    createUser: (fields: Omit<StaffFields, 'active'> & { password: string }, signal: AbortSignal) =>
      write<{ user: StaffUser }>('/users', 'POST', fields, signal),
    updateUser: (id: string, fields: Partial<StaffFields>, signal: AbortSignal) =>
      write<{ user: StaffUser }>(record('/users', id), 'PATCH', fields, signal),
    listRules: (signal: AbortSignal) => call<{ rules: TriageRule[] }>('/triage-rules', { signal }),
    saveRule: (id: string | undefined, fields: RuleFields, signal: AbortSignal) =>
      write<{ rule: TriageRule }>(id ? record('/triage-rules', id) : '/triage-rules', id ? 'PATCH' : 'POST', fields, signal),
    enableRule: (id: string, isEnabled: boolean, signal: AbortSignal) =>
      write(record('/triage-rules', id) + '/enabled', 'PATCH', { isEnabled }, signal),
    reorderRules: (orderedIds: string[], signal: AbortSignal) =>
      write('/triage-rules/reorder', 'POST', { orderedIds }, signal),
    deleteRule: (id: string, signal: AbortSignal) => write(record('/triage-rules', id), 'DELETE', undefined, signal),
    listKeys: (signal: AbortSignal) => call<{ keys: PartnerKey[] }>('/partner-api-keys', { signal }),
    createKey: (scope: KeyScope, expiresAt: string | undefined, signal: AbortSignal) =>
      write<{ key: PartnerKey & { secret: string } }>('/partner-api-keys', 'POST', { scope, expiresAt }, signal),
    revokeKey: (id: string, signal: AbortSignal) => write(record('/partner-api-keys', id), 'DELETE', undefined, signal),
    listWebhooks: (signal: AbortSignal) => call<{ webhooks: Webhook[] }>('/webhooks', { signal }),
    createWebhook: (fields: Pick<Webhook, 'url' | 'events'>, signal: AbortSignal) =>
      write<{ webhook: Webhook; signingSecret: string }>('/webhooks', 'POST', fields, signal),
    updateWebhook: (id: string, fields: Partial<Pick<Webhook, 'url' | 'events' | 'active'>>, signal: AbortSignal) =>
      write(record('/webhooks', id), 'PATCH', fields, signal),
    rotateWebhook: (id: string, signal: AbortSignal) =>
      write<{ signingSecret: string; activatesAt: string }>(record('/webhooks', id) + '/rotate-secret', 'POST', undefined, signal),
    webhookDeliveries: (id: string, signal: AbortSignal) =>
      call<{ items: WebhookDelivery[] }>(record('/webhooks', id) + '/deliveries', { signal }),
    auditHistory: (entityType: string, entityId: string, page: number, signal: AbortSignal, pageSize = 10) =>
      call<AuditPage>(`/audit-logs?${new URLSearchParams({ entityType, entityId, page: String(page), pageSize: String(pageSize) })}`, { signal }),
    getOverdue: (cursor: string | null, signal: AbortSignal) =>
      call<OverduePage>(`/referrals/overdue${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { signal }),
  };
}

export type Api = ReturnType<typeof createApi>;

export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : 'Could not reach Heron Referrals. Check your connection and try again.';
}
