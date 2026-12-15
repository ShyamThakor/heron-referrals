export type Role = 'admin' | 'coordinator' | 'clinician';

export interface User {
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
    externalReference: string | null;
  };
  patient: { fullName: string; dateOfBirth: string | null; clinicMrn: string | null } | null;
}

type OverdueItem = Pick<BookingFields, 'id' | 'status' | 'version'> & { urgentDeadlineAt: string };
type OverduePage = { referrals: OverdueItem[]; nextCursor: string | null };

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, options: RequestInit = {}, token?: string, onExpired?: () => void): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  if (options.body) headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`/api${path}`, { ...options, headers, cache: 'no-store' });
  if (response.status === 401) onExpired?.();
  if (!response.ok) {
    const body = response.status < 500 ? await response.json().catch(() => null) : null;
    throw new ApiError(response.status, typeof body?.error === 'string'
      ? body.error : 'The request could not be completed. Please try again.');
  }
  return response.json() as Promise<T>;
}

export function signIn(input: { organisationId: string; email: string; password: string }) {
  return request<{ accessToken: string; user: User }>('/auth/login', { method: 'POST', body: JSON.stringify(input) });
}

export function createApi(token: string, onExpired: () => void) {
  const call = <T>(path: string, options?: RequestInit) => request<T>(path, options, token, onExpired);
  return {
    signOut: () => call('/auth/logout', { method: 'POST' }),
    getSettings: async (signal: AbortSignal) =>
      (await call<{ settings: Settings }>('/organisation-settings', { signal })).settings,
    saveSettings: async (settings: Settings, signal: AbortSignal) =>
      (await call<{ settings: Settings }>('/organisation-settings', {
        method: 'PATCH', body: JSON.stringify(settings), signal,
      })).settings,
    getReferral: (id: string, signal: AbortSignal) =>
      call<ReferralDetails>(`/referrals/${encodeURIComponent(id)}`, { signal }),
    book: async (id: string, input: { appointmentAt: string; expectedVersion: number }, signal: AbortSignal) =>
      (await call<{ referral: BookingFields }>(`/referrals/${encodeURIComponent(id)}/book`, {
        method: 'POST', body: JSON.stringify(input), signal,
      })).referral,
    getOverdue: (cursor: string | null, signal: AbortSignal) =>
      call<OverduePage>(`/referrals/overdue${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { signal }),
  };
}

export type Api = ReturnType<typeof createApi>;

export function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : 'Could not reach Heron Referrals. Check your connection and try again.';
}
