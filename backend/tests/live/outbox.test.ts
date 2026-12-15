import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotificationEvents } from '../../src/notifications/events.js';
import { processNotification, scheduleDeliveries, type DeliveryJob } from '../../src/notifications/delivery-worker.js';
import { WebhookSecrets } from '../../src/notifications/webhook-signing.js';
import type { InternalReferralUpdate } from '../../src/live/protocol.js';
import { TestDatabase } from '../helpers/database.js';

test('live events commit with their action and preserve the delivery ID across Redis failure and retry', async () => {
  const store = new TestDatabase();
  const events = new NotificationEvents(true);
  const at = new Date('2026-12-15T11:00:00.000Z');
  const event = { organisationId: 'org-1', referralId: 'ref-1', version: 4, at };
  await assert.rejects(store.db.transaction().execute(async (trx) => {
    await events.referralChanged(trx, event);
    assert.equal((await store.db.selectFrom('notification_deliveries').select('id').execute()).length, 0);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.rows('notification_deliveries').length, 0);
  await store.db.transaction().execute(async (trx) => {
    await events.referralChanged(trx, event);
  });
  const jobs: DeliveryJob[] = [];
  await scheduleDeliveries(store.db, async (job) => { jobs.push(job); }, at);
  assert.equal(jobs.length, 1);
  const published: InternalReferralUpdate[] = [];
  let time = at;
  const deps = {
    db: store.db, secrets: new WebhookSecrets('test-only-key-material-with-32-characters'),
    now: () => time, random: () => 0,
    email: async () => { throw new Error('Unexpected email'); },
    webhook: async () => { throw new Error('Unexpected webhook'); },
    publishLive: async (update: InternalReferralUpdate) => {
      published.push(update);
      if (published.length === 1) throw new Error('Redis unavailable');
    },
  };
  await processNotification({ ...jobs[0], organisationId: 'org-2' }, deps);
  assert.equal(published.length, 0);
  await processNotification(jobs[0], deps);
  assert.equal(store.rows('notification_deliveries')[0].status, 'pending');
  time = new Date(+at + 16_000);
  await Promise.all([processNotification(jobs[0], deps), processNotification(jobs[0], deps)]);
  assert.deepEqual(published, [published[0], published[0]]);
  assert.deepEqual(published[0], {
    organisationId: 'org-1', referralId: 'ref-1', version: 4, eventId: jobs[0].id, clinicalOnly: false,
  });
  assert.equal(store.rows('notification_deliveries')[0].status, 'delivered');
});
