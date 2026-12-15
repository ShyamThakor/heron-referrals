import { createHash, randomUUID } from 'node:crypto';
import type { Insertable, Kysely } from 'kysely';
import type { Database, ReferralStatus, TriageEligibleGroup } from '../db/types.js';
import { isUserEligibleForTriage } from '../referrals/access.js';
import { webhookEvents, type EmailEvent, type NotificationDeliveriesTable, type WebhookData, type WebhookEvent } from './types.js';

interface ReferralEvent {
  organisationId: string;
  referralId: string;
  version: number;
  at: Date;
}

interface TriageAssignment extends ReferralEvent {
  round: number;
  submitter: string | null;
  group: TriageEligibleGroup | null;
  eligibleIds: unknown;
  alreadyDecided?: ReadonlySet<string>;
}

function eventId(event: ReferralEvent, type: string, occurrence: number | string) {
  return createHash('sha256').update(JSON.stringify([event.organisationId, event.referralId, type, occurrence])).digest('hex');
}

function delivery(event: ReferralEvent, type: NotificationDeliveriesTable['event_type'], id: string): Insertable<NotificationDeliveriesTable> {
  return {
    id: randomUUID(), organisation_id: event.organisationId, referral_id: event.referralId,
    event_id: id, event_type: type, created_at: event.at, dispatch_at: event.at, next_attempt_at: event.at,
    user_id: null, webhook_id: null, webhook_generation: null, submission_round: null, public_data: null,
    last_attempt_at: null, last_http_status: null, failure_code: null, lease_token: null,
  };
}

export class NotificationEvents {
  constructor(private readonly live = false) {}

  async referralChanged(trx: Kysely<Database>, event: Omit<ReferralEvent, 'version'> & { version?: number; clinicalOnly?: boolean }) {
    if (!this.live) return;
    const version = event.version ?? (await trx.selectFrom('referrals').select('version')
      .where('organisation_id', '=', event.organisationId).where('id', '=', event.referralId)
      .executeTakeFirstOrThrow()).version;
    const id = randomUUID();
    await trx.insertInto('notification_deliveries').values({
      ...delivery({ ...event, version }, 'referral.updated', eventId({ ...event, version }, 'referral.updated', id)),
      id, public_data: JSON.stringify({ version, clinicalOnly: event.clinicalOnly ?? false }),
    }).execute();
  }

  async stateChanged(trx: Kysely<Database>, event: ReferralEvent & {
    previous: ReferralStatus | null;
    status: ReferralStatus;
    appointmentAt?: Date;
  }) {
    await this.referralChanged(trx, event);
    const types: WebhookEvent[] = [];
    if (event.previous !== event.status) types.push('referral.status_changed');
    if (event.status === 'triaged' && event.previous !== event.status) types.push('referral.triaged');
    if (event.status === 'booked' && event.appointmentAt) types.push('referral.booked');
    if (!types.length) return;

    const subscriptions = await trx.selectFrom('webhook_subscriptions').select(['id', 'generation', 'events'])
      .where('organisation_id', '=', event.organisationId).where('active', '=', true).execute();
    const data: WebhookData = {
      referralId: event.referralId, previousStatus: event.previous, status: event.status, referralVersion: event.version,
      ...(event.appointmentAt ? { appointmentAt: event.appointmentAt.toISOString() } : {}),
    };
    const values = subscriptions.flatMap((subscription) => types
      .filter((type) => webhookEvents(subscription.events).includes(type))
      .map((type) => ({
        ...delivery(event, type, eventId(event, type, event.version)),
        webhook_id: subscription.id, webhook_generation: subscription.generation, public_data: JSON.stringify(data),
      })));
    await this.insert(trx, values);
  }

  async triageRequested(trx: Kysely<Database>, event: TriageAssignment) {
    const users = await trx.selectFrom('users').select(['id', 'role'])
      .where('organisation_id', '=', event.organisationId).where('is_active', '=', true)
      .where('role', 'in', ['clinician', 'admin']).execute();
    const recipients = users.filter((user) => user.id !== event.submitter && !event.alreadyDecided?.has(user.id)
      && isUserEligibleForTriage(user.id, user.role, event.group, event.eligibleIds));
    await this.email(trx, event, 'triage_requested', recipients.map(({ id }) => id), event.round);
  }

  async triageOutcome(trx: Kysely<Database>, event: ReferralEvent & {
    round: number; submitter: string | null; status: 'rejected' | 'on_hold';
  }) {
    if (!event.submitter) return;
    const coordinator = await trx.selectFrom('users').select('id').where('organisation_id', '=', event.organisationId)
      .where('id', '=', event.submitter).where('role', '=', 'coordinator').where('is_active', '=', true).executeTakeFirst();
    if (coordinator) {
      await this.email(trx, event, event.status === 'rejected' ? 'referral_rejected' : 'referral_on_hold',
        [coordinator.id], event.round);
    }
  }

  async overdue(trx: Kysely<Database>, event: ReferralEvent) {
    const admins = await trx.selectFrom('users').select('id').where('organisation_id', '=', event.organisationId)
      .where('role', '=', 'admin').where('is_active', '=', true).execute();
    await this.email(trx, event, 'referral_overdue', admins.map(({ id }) => id), null);
  }

  private async email(trx: Kysely<Database>, event: ReferralEvent, type: EmailEvent, users: string[], round: number | null) {
    const id = eventId(event, type, round ?? 'deadline');
    await this.insert(trx, users.map((user) => ({
      ...delivery(event, type, id), user_id: user, submission_round: round,
    })));
  }

  private async insert(trx: Kysely<Database>, rows: Insertable<NotificationDeliveriesTable>[]) {
    if (rows.length) {
      await trx.insertInto('notification_deliveries').values(rows)
        .onDuplicateKeyUpdate((eb) => ({ id: eb.ref('notification_deliveries.id') })).execute();
    }
  }
}
