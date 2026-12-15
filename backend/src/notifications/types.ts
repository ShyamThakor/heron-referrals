import type { ColumnType, Generated } from 'kysely';
import type { ReferralStatus } from '../db/types.js';

export const WEBHOOK_EVENTS = ['referral.status_changed', 'referral.triaged', 'referral.booked'] as const;
export type WebhookEvent = typeof WEBHOOK_EVENTS[number];
export type EmailEvent = 'triage_requested' | 'referral_on_hold' | 'referral_rejected' | 'referral_overdue';
export type DeliveryStatus = 'pending' | 'processing' | 'delivered' | 'failed' | 'skipped';

export interface WebhookData {
  referralId: string;
  previousStatus: ReferralStatus | null;
  status: ReferralStatus;
  referralVersion: number;
  appointmentAt?: string;
}

export interface WebhookSubscriptionsTable {
  id: string;
  organisation_id: string;
  url: string;
  events: ColumnType<WebhookEvent[] | string, string, string>;
  active: boolean;
  generation: number;
  encrypted_secret: Buffer;
  previous_encrypted_secret: Buffer | null;
  secret_activates_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface NotificationDeliveriesTable {
  id: string;
  organisation_id: string;
  referral_id: string;
  user_id: string | null;
  webhook_id: string | null;
  webhook_generation: number | null;
  event_id: string;
  event_type: WebhookEvent | EmailEvent | 'referral.updated';
  submission_round: number | null;
  public_data: ColumnType<WebhookData | { version: number; clinicalOnly: boolean } | string | null, string | null, never>;
  created_at: Date;
  status: Generated<DeliveryStatus>;
  attempts: Generated<number>;
  last_attempt_at: Date | null;
  last_http_status: number | null;
  failure_code: string | null;
  next_attempt_at: Date | null;
  dispatch_at: Date | null;
  lease_token: string | null;
}

export function webhookEvents(value: WebhookEvent[] | string): WebhookEvent[] {
  return typeof value === 'string' ? JSON.parse(value) as WebhookEvent[] : value;
}
