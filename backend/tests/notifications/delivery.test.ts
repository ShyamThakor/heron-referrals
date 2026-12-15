import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverOverdue, processNotification, scheduleDeliveries, type DeliveryJob } from '../../src/notifications/delivery-worker.js';
import { renderNotificationEmail, usableEmail } from '../../src/notifications/email.js';
import { NotificationEvents } from '../../src/notifications/events.js';
import { DeliveryFailure } from '../../src/notifications/webhook-http.js';
import { WebhookSecrets } from '../../src/notifications/webhook-signing.js';
import { referral, TestDatabase } from '../helpers/database.js';

const epoch = new Date('2026-12-15T11:00:00.000Z');
const event = { organisationId: 'org-1', referralId: 'ref-1', version: 2, at: epoch };
const assignment = { ...event, round: 1, submitter: 'coordinator', group: 'named_users' as const,
  eligibleIds: ['clinician', 'disabled', 'foreign', 'already-decided', 'unreachable', 'later-ineligible'] };
const person = (id: string, role: string, options = {}) => ({
  id, organisation_id: 'org-1', role, is_active: true, email: id + '@example.test', ...options,
});

function fixture() {
  const secrets = new WebhookSecrets('test-only-key-material-with-32-characters');
  const subscriptions = [
    ['hook-1', 'org-1', true], ['hook-2', 'org-1', true], ['hook-inactive', 'org-1', false], ['hook-other', 'org-2', true],
  ] as const;
  const store = new TestDatabase({
    users: [
      person('clinician', 'clinician'), person('coordinator', 'coordinator'), person('admin', 'admin'),
      person('unrelated', 'clinician'), person('disabled', 'clinician', { is_active: false }),
      person('unreachable', 'clinician', { email: null }), person('later-ineligible', 'clinician'),
      person('already-decided', 'clinician'), person('foreign', 'clinician', { organisation_id: 'org-2' }),
      person('foreign-admin', 'admin', { organisation_id: 'org-2' }),
    ],
    referrals: [referral(event.referralId, {
      status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: 'coordinator',
      eligible_group: assignment.group, eligible_user_ids_json: assignment.eligibleIds,
      on_hold_comment: 'private triage material',
    })],
    webhook_subscriptions: subscriptions.map(([id, organisation_id, active]) => ({
      id, organisation_id, active, url: 'https://webhook.example/' + id, generation: 1,
      events: ['referral.status_changed', 'referral.triaged', 'referral.booked'],
      encrypted_secret: secrets.generate(organisation_id, id).encryptedSecret,
    })),
    triage_decisions: [{ id: 'decision', organisation_id: 'org-1', referral_id: event.referralId,
      submission_round: 1, decided_by_user_id: 'already-decided' }],
  });
  return { store, events: new NotificationEvents(), secrets };
}

function jobId(row: Record<string, unknown>): DeliveryJob {
  return { id: String(row.id), organisationId: String(row.organisation_id) };
}

test('notification email templates provide distinct subjects, plain text and escaped HTML', () => {
  const example = renderNotificationEmail('triage_requested', '<script>alert("x")</script>');
  assert.match(example.subject, /Heron Referrals.*triage/);
  assert.match(example.text, /<script>alert/);
  assert.match(example.html, /&lt;script&gt;alert\(&quot;x&quot;\)/);
  assert.doesNotMatch(example.html, /<script>/);
  assert.match(renderNotificationEmail('referral_rejected', 'abc').subject, /rejected/);
  assert.match(renderNotificationEmail('referral_on_hold', 'abc').subject, /hold/);
  assert.match(renderNotificationEmail('referral_overdue', 'abc').subject, /deadline/);
  assert.equal(usableEmail('bad\r\nBcc:other@example.test'), false);
  assert.equal(usableEmail('person@example.test'), true);
});

test('work is invisible before commit, rolls back with its action and recovers lost Redis scheduling', async () => {
  const { store, events } = fixture();
  await assert.rejects(store.db.transaction().execute(async (trx) => {
    await events.stateChanged(trx, { ...event, previous: 'received', status: 'awaiting_triage' });
    assert.deepEqual(await store.db.selectFrom('notification_deliveries').select('id').execute(), []);
    throw new Error('roll back');
  }), /roll back/);
  assert.equal(store.rows('notification_deliveries').length, 0);
  await store.db.transaction().execute(async (trx) => {
    await events.stateChanged(trx, { ...event, previous: 'received', status: 'awaiting_triage' });
  });
  const jobs: DeliveryJob[] = [];
  await assert.rejects(scheduleDeliveries(store.db, async () => { throw new Error('Redis unavailable'); }, epoch));
  await scheduleDeliveries(store.db, async (job) => { jobs.push(job); }, new Date(+epoch + 10_000));
  assert.equal(jobs.length, 0);
  await scheduleDeliveries(store.db, async (job) => { jobs.push(job); }, new Date(+epoch + 61_000));
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((job) => job.organisationId === 'org-1' && Object.keys(job).length === 2));
});

test('email recipient selection and delivery recheck current role, eligibility, active email and tenancy', async () => {
  const { store, events, secrets } = fixture();
  await store.db.transaction().execute(async (trx) => {
    await events.triageRequested(trx, assignment);
    await events.triageRequested(trx, { ...assignment, version: 3 });
    await events.triageOutcome(trx, { ...event, round: 1, status: 'on_hold', submitter: 'coordinator' });
    await events.triageOutcome(trx, { ...event, round: 2, status: 'rejected', submitter: 'foreign' });
    await events.overdue(trx, event);
  });
  const rows = store.rows('notification_deliveries');
  assert.deepEqual(rows.map(({ user_id }) => user_id).sort(), [
    'admin', 'already-decided', 'clinician', 'coordinator', 'later-ineligible', 'unreachable',
  ]);
  store.rows('users').find((row) => row.id === 'later-ineligible')!.role = 'coordinator';
  const sent: string[] = [];
  const dependencies = {
    db: store.db, secrets, now: () => epoch,
    email: async (address: string, type: string) => { sent.push(address + ' ' + type); },
    webhook: async () => { throw new Error('Unexpected webhook'); },
  };
  await processNotification({ ...jobId(rows[0]), organisationId: 'org-2' }, dependencies);
  assert.deepEqual(sent, []);
  for (const row of rows) await processNotification(jobId(row), dependencies);
  assert.deepEqual(sent.sort(), [
    'admin@example.test referral_overdue', 'clinician@example.test triage_requested', 'coordinator@example.test referral_on_hold',
  ]);
  assert.equal(store.rows('notification_deliveries').filter((row) => row.status === 'skipped').length, 3);
});

test('temporary SMTP failures retry once due, permanent failure stops, concurrent jobs do not duplicate sends', async () => {
  const { store, events, secrets } = fixture();
  await store.db.transaction().execute((trx) => events.triageOutcome(trx,
    { ...event, round: 1, status: 'rejected', submitter: 'coordinator' }));
  const job = jobId(store.rows('notification_deliveries')[0]);
  let time = epoch;
  let calls = 0;
  const dependencies = {
    db: store.db, secrets, now: () => time, random: () => 0,
    email: async () => {
      calls++;
      if (calls === 1) throw new DeliveryFailure('smtp_unavailable', true);
      throw new DeliveryFailure('smtp_rejected', false);
    },
    webhook: async () => 204,
  };
  await Promise.all([processNotification(job, dependencies), processNotification(job, dependencies)]);
  assert.equal(calls, 1);
  let row = store.rows('notification_deliveries')[0];
  assert.equal(row.status, 'pending');
  assert.equal(+row.next_attempt_at, +epoch + 15_000);
  await processNotification(job, dependencies);
  assert.equal(calls, 1);
  time = new Date(+epoch + 15_000);
  await assert.rejects(processNotification(job, dependencies), /permanently failed/);
  await processNotification(job, dependencies);
  row = store.rows('notification_deliveries')[0];
  assert.equal(calls, 2);
  assert.equal(row.attempts, 2);
  assert.equal(row.status, 'failed');
  assert.equal(row.next_attempt_at, null);
});

test('webhook retries preserve event bytes and ID, stale processing recovers, and disabled subscriptions skip', async () => {
  const { store, events, secrets } = fixture();
  await store.db.transaction().execute((trx) => events.stateChanged(trx, { ...event, previous: 'booked', status: 'seen' }));
  const [first, second] = store.rows('notification_deliveries');
  assert.equal(first.event_id, second.event_id);
  assert.equal(first.event_type, 'referral.status_changed');
  const bodies: Buffer[] = [];
  const timestamps: string[] = [];
  let now = epoch;
  const dependencies = {
    db: store.db, secrets, now: () => now, random: () => 0, email: async () => {},
    webhook: async (_url: string, body: Buffer, headers: Record<string, string>) => {
      bodies.push(body);
      timestamps.push(headers['X-Heron-Timestamp']);
      if (bodies.length === 1) throw new DeliveryFailure('http_error', true, 503);
      return 204;
    },
  };
  await processNotification(jobId(first), dependencies);
  let row = store.rows('notification_deliveries')[0];
  assert.equal(row.last_http_status, 503);
  assert.equal(row.status, 'pending');
  store.rows('webhook_subscriptions')[1].active = false;
  await processNotification(jobId(second), dependencies);
  assert.equal(store.rows('notification_deliveries')[1].status, 'skipped');
  // Simulate a restarted process recovering a consumed attempt with an expired lease.
  row = store.rows('notification_deliveries')[0];
  row.status = 'processing';
  row.lease_token = 'dead-worker';
  now = new Date(+epoch + 121_000);
  await processNotification(jobId(first), dependencies);
  assert.equal(store.rows('notification_deliveries')[0].last_http_status, 204);
  assert.equal(store.rows('notification_deliveries')[0].status, 'delivered');
  assert.deepEqual(bodies[0], bodies[1]);
  assert.notEqual(timestamps[0], timestamps[1]);
  const envelope = JSON.parse(bodies[0].toString());
  assert.deepEqual(envelope, {
    id: first.event_id, type: 'referral.status_changed', createdAt: epoch.toISOString(), version: 1,
    data: { referralId: 'ref-1', previousStatus: 'booked', status: 'seen', referralVersion: 2 },
  });
});

test('discovery records one overdue event per referral and exhausts retries on repeated temporary failure', async () => {
  const { store, events, secrets } = fixture();
  // The MySQL generated value becomes null when the marker is set.
  const row = store.rows('referrals')[0];
  row.notification_overdue_due = new Date(+epoch - 1);
  await discoverOverdue(store.db, events, epoch);
  assert.equal(+store.rows('referrals')[0].overdue_notified_at, +epoch);
  const deliveries = store.rows('notification_deliveries');
  assert.equal(deliveries.length, 1);
  let now = epoch;
  const dependencies = {
    db: store.db, secrets, now: () => now, random: () => 0,
    email: async () => { throw new DeliveryFailure('smtp_unavailable', true); },
    webhook: async () => 204,
  };
  const job = jobId(deliveries[0]);
  for (let attempt = 0; attempt < 4; attempt++) {
    await processNotification(job, dependencies);
    now = store.rows('notification_deliveries')[0].next_attempt_at;
  }
  await assert.rejects(processNotification(job, dependencies), /exhausted/);
  assert.equal(store.rows('notification_deliveries')[0].attempts, 5);
  assert.equal(store.rows('notification_deliveries')[0].status, 'failed');
});
