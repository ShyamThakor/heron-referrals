import { randomUUID } from 'node:crypto';
import { json, Router, type ErrorRequestHandler, type RequestHandler } from 'express';
import type { Kysely, Selectable } from 'kysely';
import type { AuditService } from '../audit/service.js';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import type { Database } from '../db/types.js';
import { safeUuid } from '../infrastructure/safe-errors.js';
import { DestinationError, pinWebhookDestination, DeliveryFailure } from './webhook-http.js';
import { activeWebhookSecret, type WebhookSecrets } from './webhook-signing.js';
import { WEBHOOK_EVENTS, webhookEvents, type WebhookSubscriptionsTable } from './types.js';

const publicFields = ['id', 'url', 'events', 'active', 'created_at', 'updated_at', 'secret_activates_at'] as const;
const MAX_SUBSCRIPTIONS = 20;

function describe(row: Pick<Selectable<WebhookSubscriptionsTable>, typeof publicFields[number]>) {
  return {
    id: row.id, url: row.url, events: webhookEvents(row.events), active: Boolean(row.active),
    createdAt: row.created_at, updatedAt: row.updated_at, secretActivatesAt: row.secret_activates_at,
  };
}

class WebhookInputError extends Error {}
class WebhookCapacityError extends Error {}

function readBody(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((field) => !allowed.includes(field))) {
    throw new WebhookInputError('Invalid or unsupported request fields');
  }
  return value as Record<string, unknown>;
}

function readEvents(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > WEBHOOK_EVENTS.length
    || value.some((item) => !WEBHOOK_EVENTS.includes(item)) || new Set(value).size !== value.length) {
    throw new WebhookInputError('Select unique supported webhook event types');
  }
  return JSON.stringify(value);
}

const parseJson = json({ limit: '8kb' });
const requireJson: RequestHandler = (req, res, next) => {
  if (!req.is('application/json')) res.status(415).json({ error: 'Expected application/json' });
  else next();
};

const optionalJson: RequestHandler = (req, res, next) => {
  if (req.get('transfer-encoding') || Number(req.get('content-length')) > 0) requireJson(req, res, next);
  else next();
};

const errors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof WebhookInputError || error instanceof DestinationError || error instanceof DeliveryFailure) {
    res.status(400).json({ error: error instanceof DeliveryFailure ? 'Webhook destination could not be resolved' : error.message });
  } else if (error instanceof WebhookCapacityError) {
    res.status(409).json({ error: 'Webhook subscription limit reached' });
  } else if (error instanceof Error && 'status' in error && [400, 413, 415].includes(Number(error.status))) {
    res.status(Number(error.status)).json({ error: Number(error.status) === 413 ? 'Request body too large' : 'Invalid JSON request body' });
  } else {
    next(error);
  }
};

export function createWebhookRouter(
  authenticate: RequestHandler, db: Kysely<Database>, audit: AuditService, secrets: WebhookSecrets,
  pin = pinWebhookDestination,
) {
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(authenticate, requireRoles('admin'));
  router.param('id', (_req, res, next, value: unknown) => {
    if (!safeUuid(value)) res.status(400).json({ error: 'Invalid webhook ID' });
    else next();
  });

  router.get('/', async (req, res) => {
    const rows = await db.selectFrom('webhook_subscriptions').select(publicFields)
      .where('organisation_id', '=', getAuthenticatedUser(req).organisationId).orderBy('created_at').orderBy('id').execute();
    res.json({ webhooks: rows.map(describe) });
  });

  router.post('/', requireJson, parseJson, async (req, res) => {
    const actor = getAuthenticatedUser(req);
    const body = readBody(req.body, ['url', 'events']);
    const events = readEvents(body.events);
    const { url } = await pin(body.url);
    const id = randomUUID();
    const { signingSecret, encryptedSecret } = secrets.generate(actor.organisationId, id);
    const now = new Date();
    const values = {
      id, organisation_id: actor.organisationId, url: url.href, events, active: true,
      generation: 1, encrypted_secret: encryptedSecret, previous_encrypted_secret: null,
      secret_activates_at: null, created_at: now, updated_at: now,
    };
    await db.transaction().execute(async (trx) => {
      await trx.selectFrom('organisations').select('id').where('id', '=', actor.organisationId).forUpdate().executeTakeFirstOrThrow();
      const rows = await trx.selectFrom('webhook_subscriptions').select('id')
        .where('organisation_id', '=', actor.organisationId).limit(MAX_SUBSCRIPTIONS).execute();
      if (rows.length === MAX_SUBSCRIPTIONS) throw new WebhookCapacityError();
      await trx.insertInto('webhook_subscriptions').values(values).execute();
      await audit.recordForUser(actor, {
        action: 'webhook.created', entityType: 'webhook', entityId: id, details: { events: webhookEvents(events) },
      }, trx);
    });
    res.status(201).json({ webhook: describe(values), signingSecret });
  });

  router.patch('/:id', requireJson, parseJson, async (req, res) => {
    const actor = getAuthenticatedUser(req);
    const id = req.params.id!.toLowerCase();
    const body = readBody(req.body, ['url', 'events', 'active']);
    if (!Object.keys(body).length || (body.active !== undefined && typeof body.active !== 'boolean')) {
      throw new WebhookInputError('Supply a URL, events or a boolean active value');
    }
    const events = body.events === undefined ? undefined : readEvents(body.events);
    const updatedUrl = body.url === undefined ? undefined : (await pin(body.url)).url.href;
    const updated = await db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom('webhook_subscriptions').select([...publicFields, 'generation'])
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!row) return;
      const url = updatedUrl ?? row.url;
      const active = body.active === undefined ? Boolean(row.active) : Boolean(body.active);
      const newEvents = events ?? JSON.stringify(webhookEvents(row.events));
      const invalidate = url !== row.url || Boolean(row.active) !== active;
      const changes = { url, active, events: newEvents, updated_at: new Date(), generation: row.generation + Number(invalidate) };
      await trx.updateTable('webhook_subscriptions').set(changes)
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).execute();
      await audit.recordForUser(actor, {
        action: 'webhook.updated', entityType: 'webhook', entityId: id,
        details: { active, events: webhookEvents(newEvents), destinationChanged: url !== row.url },
      }, trx);
      return describe({ ...row, ...changes });
    });
    if (!updated) res.status(404).json({ error: 'Webhook not found' });
    else res.json({ webhook: updated });
  });

  router.post('/:id/rotate-secret', optionalJson, parseJson, async (req, res) => {
    const actor = getAuthenticatedUser(req);
    const id = req.params.id!.toLowerCase();
    const body = req.body === undefined ? {} : readBody(req.body, ['delaySeconds']);
    const delay = body.delaySeconds === undefined ? 300 : body.delaySeconds;
    if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > 86_400) {
      throw new WebhookInputError('delaySeconds must be an integer from 0 to 86400');
    }
    const { signingSecret, encryptedSecret } = secrets.generate(actor.organisationId, id);
    const activatesAt = await db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom('webhook_subscriptions')
        .select(['encrypted_secret', 'previous_encrypted_secret', 'secret_activates_at'])
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!row) return;
      const now = new Date();
      const activatesAt = new Date(+now + delay * 1000);
      await trx.updateTable('webhook_subscriptions').set({
        encrypted_secret: encryptedSecret, updated_at: now, secret_activates_at: activatesAt,
        previous_encrypted_secret: delay ? activeWebhookSecret(row, now) : null,
      }).where('organisation_id', '=', actor.organisationId).where('id', '=', id).execute();
      await audit.recordForUser(actor, { action: 'webhook.secret_rotated', entityType: 'webhook', entityId: id }, trx);
      return activatesAt;
    });
    if (!activatesAt) res.status(404).json({ error: 'Webhook not found' });
    else res.json({ signingSecret, activatesAt });
  });

  router.get('/:id/deliveries', async (req, res) => {
    const organisation = getAuthenticatedUser(req).organisationId;
    const id = req.params.id!.toLowerCase();
    const hook = await db.selectFrom('webhook_subscriptions').select('id').where('organisation_id', '=', organisation)
      .where('id', '=', id).executeTakeFirst();
    if (!hook) {
      res.status(404).json({ error: 'Webhook not found' });
      return;
    }
    const rows = await db.selectFrom('notification_deliveries')
      .select(['id', 'event_id', 'event_type', 'status', 'attempts', 'created_at',
        'last_attempt_at', 'last_http_status', 'next_attempt_at', 'failure_code'])
      .where('organisation_id', '=', organisation).where('webhook_id', '=', id)
      .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(100).execute();
    res.json({ items: rows.map((row) => ({
      id: row.id, eventId: row.event_id, type: row.event_type, status: row.status, attempts: row.attempts,
      createdAt: row.created_at, lastAttemptAt: row.last_attempt_at, lastHttpStatus: row.last_http_status,
      nextAttemptAt: row.status === 'pending' ? row.next_attempt_at : null, failureCode: row.failure_code,
    })) });
  });
  router.use(errors);
  return router;
}
