import type { InternalReferralUpdate } from '../live/protocol.js';
import { randomUUID } from 'node:crypto';
import type { Kysely, Selectable } from 'kysely';
import type { Database } from '../db/types.js';
import { isUserEligibleForTriage } from '../referrals/access.js';
import { usableEmail, type EmailDelivery } from './email.js';
import type { NotificationEvents } from './events.js';
import { webhookEvents, type EmailEvent, type NotificationDeliveriesTable } from './types.js';
import { DeliveryFailure, DestinationError, pinWebhookDestination, postPinnedWebhook } from './webhook-http.js';
import { activeWebhookSecret, signWebhook, type WebhookSecrets } from './webhook-signing.js';

export type DeliveryJob = { id: string; organisationId: string };
export const NOTIFICATION_QUEUE = 'heron-notification-delivery';
export const NOTIFICATION_JOB = 'deliver-notification';
export const MAX_ATTEMPTS = 5;
const LEASE_MS = 120_000;
const REDIS_RESCHEDULE_MS = 60_000;

export async function scheduleDeliveries(
  db: Kysely<Database>, enqueue: (job: DeliveryJob) => Promise<void>, now = new Date(),
) {
  const rows = await db.transaction().execute(async (trx) => {
    const due = await trx.selectFrom('notification_deliveries').select(['id', 'organisation_id'])
      .where('dispatch_at', '<=', now).orderBy('dispatch_at').orderBy('id').limit(50)
      .forUpdate().skipLocked().execute();
    if (due.length) {
      await trx.updateTable('notification_deliveries').set({ dispatch_at: new Date(+now + REDIS_RESCHEDULE_MS) })
        .where((eb) => eb.or(due.map((row) => eb.and([
          eb('id', '=', row.id), eb('organisation_id', '=', row.organisation_id),
        ])))).execute();
    }
    return due;
  });
  // A reserved row becomes schedulable again when Redis enqueue fails, is lost, or this process exits.
  const scheduled = await Promise.allSettled(rows.map((row) => enqueue({ id: row.id, organisationId: row.organisation_id })));
  if (scheduled.some((result) => result.status === 'rejected')) {
    throw new Error('Notification queue scheduling failed');
  }
}

export async function discoverOverdue(db: Kysely<Database>, events: NotificationEvents, now = new Date()) {
  // Claim one at a time to avoid holding referral locks while selecting recipients for a whole batch.
  for (let count = 0; count < 25; count++) {
    const found = await db.transaction().execute(async (trx) => {
      const referral = await trx.selectFrom('referrals').select(['id', 'organisation_id', 'version', 'updated_at'])
        .where('notification_overdue_due', '<', now).orderBy('notification_overdue_due').orderBy('id')
        .limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (!referral) return false;
      await events.overdue(trx, {
        organisationId: referral.organisation_id, referralId: referral.id, version: referral.version, at: now,
      });
      await trx.updateTable('referrals').set({ overdue_notified_at: now, updated_at: referral.updated_at })
        .where('organisation_id', '=', referral.organisation_id).where('id', '=', referral.id).execute();
      return true;
    });
    if (!found) return;
  }
}

type DeliveryRow = Selectable<NotificationDeliveriesTable>;
type Outcome = { status: 'delivered' | 'skipped'; code?: string; httpStatus?: number };
export type WebhookDelivery = (url: string, body: Buffer, headers: Record<string, string>) => Promise<number>;

export const deliverWebhook: WebhookDelivery = async (url, body, headers) =>
  postPinnedWebhook(await pinWebhookDestination(url), body, headers);

interface Dependencies {
  db: Kysely<Database>;
  email: EmailDelivery;
  webhook: WebhookDelivery;
  secrets: WebhookSecrets;
  publishLive?: (update: InternalReferralUpdate) => Promise<void>;
  now?: () => Date;
  random?: () => number;
}

async function sendEmail(row: DeliveryRow, { db, email }: Dependencies): Promise<Outcome> {
  const user = await db.selectFrom('users').select(['id', 'is_active', 'role', 'email'])
    .where('organisation_id', '=', row.organisation_id).where('id', '=', row.user_id!).executeTakeFirst();
  if (!user || !user.is_active || !usableEmail(user.email)) return { status: 'skipped', code: 'recipient_unavailable' };
  const referral = await db.selectFrom('referrals')
    .select(['status', 'submission_round', 'submitted_by_user_id', 'eligible_group', 'eligible_user_ids_json'])
    .where('organisation_id', '=', row.organisation_id).where('id', '=', row.referral_id).executeTakeFirst();
  if (!referral) return { status: 'skipped', code: 'referral_unavailable' };
  if (row.event_type === 'triage_requested') {
    if (referral.status !== 'awaiting_triage' || row.submission_round !== referral.submission_round
      || referral.submitted_by_user_id === user.id
      || !isUserEligibleForTriage(user.id, user.role, referral.eligible_group, referral.eligible_user_ids_json)) {
      return { status: 'skipped', code: 'recipient_ineligible' };
    }
    const decided = await db.selectFrom('triage_decisions').select('id')
      .where('organisation_id', '=', row.organisation_id).where('referral_id', '=', row.referral_id)
      .where('submission_round', '=', referral.submission_round).where('decided_by_user_id', '=', user.id).executeTakeFirst();
    if (decided) return { status: 'skipped', code: 'recipient_already_decided' };
  } else if (user.role !== (row.event_type === 'referral_overdue' ? 'admin' : 'coordinator')) {
    return { status: 'skipped', code: 'recipient_ineligible' };
  }
  await email(user.email, row.event_type as EmailEvent, row.referral_id, row.id);
  return { status: 'delivered' };
}

async function sendWebhook(row: DeliveryRow, deps: Dependencies, now: Date): Promise<Outcome> {
  const hook = await deps.db.selectFrom('webhook_subscriptions').select(['url', 'active', 'generation', 'events',
      'encrypted_secret', 'previous_encrypted_secret', 'secret_activates_at'])
    .where('organisation_id', '=', row.organisation_id).where('id', '=', row.webhook_id!).executeTakeFirst();
  if (!hook || !hook.active || hook.generation !== row.webhook_generation
    || !webhookEvents(hook.events).some((type) => type === row.event_type)) {
    return { status: 'skipped', code: 'subscription_changed' };
  }
  const data = typeof row.public_data === 'string' ? JSON.parse(row.public_data) as unknown : row.public_data;
  const body = Buffer.from(JSON.stringify({
    id: row.event_id, type: row.event_type, createdAt: row.created_at.toISOString(), version: 1, data,
  }));
  const secret = deps.secrets.decrypt(activeWebhookSecret(hook, now), row.organisation_id, row.webhook_id!);
  const status = await deps.webhook(hook.url, body, signWebhook(body, secret, Math.floor(+now / 1000)));
  return { status: 'delivered', httpStatus: status };
}

export async function processNotification(job: DeliveryJob, deps: Dependencies): Promise<void> {
  const { db, now = () => new Date(), random = Math.random } = deps;
  const startedAt = now();
  const token = randomUUID();
  const row = await db.transaction().execute(async (trx) => {
    const found = await trx.selectFrom('notification_deliveries').selectAll()
      .where('id', '=', job.id).where('organisation_id', '=', job.organisationId)
      .where('next_attempt_at', '<=', startedAt).forUpdate().executeTakeFirst();
    if (!found) return;
    const update = trx.updateTable('notification_deliveries').where('id', '=', job.id)
      .where('organisation_id', '=', job.organisationId);
    if (found.attempts >= MAX_ATTEMPTS) {
      await update.set({
        status: 'failed', failure_code: 'attempt_lease_expired', dispatch_at: null, next_attempt_at: null, lease_token: null,
      }).execute();
      return;
    }
    const leaseUntil = new Date(+startedAt + LEASE_MS);
    await update.set({
      status: 'processing', attempts: found.attempts + 1, last_attempt_at: startedAt,
      next_attempt_at: leaseUntil, dispatch_at: leaseUntil, lease_token: token,
    }).execute();
    return found;
  });
  if (!row) return;

  let status: 'delivered' | 'skipped' | 'failed' | 'pending';
  let code: string | undefined;
  let httpStatus: number | undefined;
  let nextAttempt: Date | null = null;
  try {
    if (row.event_type === 'referral.updated') {
      if (!deps.publishLive) throw new DeliveryFailure('live_transport_unavailable', true);
      const meta = (typeof row.public_data === 'string' ? JSON.parse(row.public_data) : row.public_data) as
        { version: number; clinicalOnly: boolean };
      await deps.publishLive({
        organisationId: row.organisation_id, referralId: row.referral_id,
        eventId: row.id, version: meta.version, clinicalOnly: meta.clinicalOnly,
      });
    }
    const result: Outcome = row.event_type === 'referral.updated' ? { status: 'delivered' }
      : row.webhook_id ? await sendWebhook(row, deps, startedAt) : await sendEmail(row, deps);
    ({ status, code, httpStatus } = result);
  } catch (error) {
    const failure = error instanceof DeliveryFailure ? error
      : error instanceof DestinationError ? new DeliveryFailure('destination_blocked', false)
        : new DeliveryFailure('delivery_unavailable', true);
    code = failure.code;
    httpStatus = failure.httpStatus;
    status = failure.retryable && row.attempts + 1 < MAX_ATTEMPTS ? 'pending' : 'failed';
    if (status === 'pending') {
      nextAttempt = new Date(+now() + 15_000 * 2 ** row.attempts * (1 + 0.25 * random()));
    }
  }
  const result = await db.updateTable('notification_deliveries').set({
    status, failure_code: code ?? null, last_http_status: httpStatus ?? null,
    next_attempt_at: nextAttempt, dispatch_at: nextAttempt, lease_token: null,
  }).where('id', '=', job.id).where('organisation_id', '=', job.organisationId).where('lease_token', '=', token).executeTakeFirst();
  if (status === 'failed' && result.numUpdatedRows === 1n) throw new Error('Notification delivery exhausted or permanently failed');
}
