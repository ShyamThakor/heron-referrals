import assert from 'node:assert/strict';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { createEmailDelivery } from '../../src/notifications/email.js';
import { DeliveryFailure, pinWebhookDestination, postPinnedWebhook } from '../../src/notifications/webhook-http.js';

const base = process.env.HERON_NOTIFICATION_TEST_URL;
const replica = process.env.HERON_NOTIFICATION_TEST_REPLICA;
const mailpit = process.env.HERON_NOTIFICATION_TEST_MAILPIT;
const brook = '281f8d6e-c377-82e3-a0a5-38ac64b8b796';
const vale = 'bb81ca08-dcde-800c-983c-1e86d855caac';

interface Receipt { path: string; body: Buffer; event: { id: string; type: string; data: { referralId: string; status: string } }; timestamp: string; signature: string }

test('live Phase 8 upgrade, tenant isolation, Mailpit delivery and signed webhook retries across replicas', {
  skip: !(base && replica && mailpit && process.env.HERON_NOTIFICATION_TEST_TLS_KEY && process.env.HERON_NOTIFICATION_TEST_TLS_CERT)
    && 'requires an isolated, demo-seeded stack with Mailpit and a trusted test TLS certificate',
  timeout: 100_000,
}, async () => {
  const { database } = await import('../../src/config/database.js');
  const { startNotificationWorker } = await import('../../src/notifications/runtime.js');
  const receipts: Receipt[] = [];
  const runId = randomUUID();
  const primaryPath = `/brook-${runId}`;
  const otherPath = `/vale-${runId}`;
  const permanentPath = `/permanent-${runId}`;
  const fixtureCertificate = await readFile(process.env.HERON_NOTIFICATION_TEST_TLS_CERT!);
  const receiver = createServer({
    key: await readFile(process.env.HERON_NOTIFICATION_TEST_TLS_KEY!),
    cert: fixtureCertificate,
  }, async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(chunk as Buffer);
    const body = Buffer.concat(parts);
    const event = JSON.parse(body.toString()) as Receipt['event'];
    const seen = receipts.some((receipt) => receipt.event.id === event.id && receipt.path === req.url);
    receipts.push({
      path: req.url!, body, event, timestamp: String(req.headers['x-heron-timestamp']),
      signature: String(req.headers['x-heron-signature']),
    });
    res.writeHead(req.url === permanentPath ? 410 : !seen && req.url === primaryPath ? 503 : 204).end();
  });
  await new Promise<void>((resolve, reject) => {
    receiver.once('error', reject);
    receiver.listen(0, '127.0.0.1', resolve);
  });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');

  // Only this fixture substitutes the address. Production pins the actual public DNS answer.
  const testTransport: typeof request = ((opts: import('node:https').RequestOptions,
    callback: Parameters<typeof request>[2]) => {
    assert.equal(opts.hostname, '8.8.8.8');
    assert.equal(opts.servername, 'heron-receiver.test');
    return request({ ...opts, hostname: '127.0.0.1', port: address.port, ca: fixtureCertificate }, callback);
  }) as typeof request;
  const connection = new Redis({ host: process.env.REDIS_HOST ?? 'redis', maxRetriesPerRequest: null });
  const workers: (() => Promise<void>)[] = [];
  const requestJson = (token: string, method: string, data: unknown): RequestInit => ({
    method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(data),
  });
  const http = (path: string, options?: RequestInit, origin = base!) => fetch(origin + path, options);
  async function login(org: string, email: string) {
    const response = await http('/auth/login', requestJson('', 'POST', {
      email, password: 'HeronLocalDemo!2026',
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.user.organisationId, org);
    return result.accessToken as string;
  }
  async function until<T>(work: () => Promise<T | undefined>, label: string): Promise<T> {
    for (let attempt = 0; attempt < 160; attempt++) {
      const result = await work();
      if (result !== undefined) return result;
      await setTimeout(250);
    }
    throw new Error('Timed out waiting for ' + label);
  }
  try {
    const admin = await login(brook, 'admin@brook.example.org');
    const coordinator = await login(brook, 'coordinator@brook.example.org');
    const clinician = await login(brook, 'clinician1@brook.example.org');
    const otherAdmin = await login(vale, 'admin@vale.example.org');
    const events = ['referral.status_changed', 'referral.triaged', 'referral.booked'];
    const create = (token: string, url: string) => http('/webhooks', requestJson(token, 'POST', { url, events }));
    const get = (token: string, path: string) => http(path, { headers: { authorization: 'Bearer ' + token } });
    assert.equal((await create(coordinator, 'https://heron-receiver.test/brook')).status, 403);
    assert.equal((await create(admin, 'https://127.0.0.1')).status, 400);
    async function subscribe(token: string, path: string) {
      const response = await create(token, 'https://heron-receiver.test' + path);
      assert.equal(response.status, 201);
      return await response.json() as { webhook: { id: string }; signingSecret: string };
    }
    const primary = await subscribe(admin, primaryPath);
    const other = await subscribe(otherAdmin, otherPath);
    const permanent = await subscribe(admin, permanentPath);
    assert.equal((await get(otherAdmin, '/webhooks/' + primary.webhook.id + '/deliveries')).status, 404);
    assert.equal((await http('/webhooks/' + primary.webhook.id, requestJson(otherAdmin, 'PATCH', { active: false }))).status, 404);
    assert.equal((await (await get(admin, '/webhooks')).text()).includes(primary.signingSecret), false);
    const rotated = await http('/webhooks/' + primary.webhook.id + '/rotate-secret',
      requestJson(admin, 'POST', { delaySeconds: 0 }));
    assert.equal(rotated.status, 200);
    const { signingSecret } = await rotated.json();
    assert.notEqual(signingSecret, primary.signingSecret);
    const hook = await database.selectFrom('webhook_subscriptions').select('encrypted_secret')
      .where('organisation_id', '=', brook).where('id', '=', primary.webhook.id).executeTakeFirstOrThrow();
    assert.equal(hook.encrypted_secret.includes(signingSecret), false);

    const patient = await database.selectFrom('patients').select('id').where('organisation_id', '=', brook).executeTakeFirstOrThrow();
    async function draft(overrides = {}) {
      const id = randomUUID();
      await database.insertInto('referrals').values({
        id, organisation_id: brook, patient_id: patient.id, specialty: 'cardiology',
        urgency: 'routine', urgency_confirmed: true, specialty_confirmed: true, ...overrides,
      }).execute();
      return id;
    }
    const waiting = await draft();
    const autoRejected = await draft({ referring_practice: 'Demo Out-of-Area Practice', referring_practice_confirmed: true });
    const overdue = await draft({ status: 'triaged', urgency: 'urgent', urgent_deadline_at: new Date(Date.now() - 60_000) });
    async function submit(id: string, version: number, round: number) {
      const response = await http('/referrals/' + id + '/submit',
        requestJson(coordinator, 'POST', { expectedVersion: version, expectedSubmissionRound: round }), replica);
      assert.equal(response.status, 200);
      return (await response.json()).status as string;
    }
    assert.equal(await submit(waiting, 1, 0), 'awaiting_triage');
    assert.equal(await submit(autoRejected, 1, 0), 'rejected');
    const persisted = await database.selectFrom('notification_deliveries').select(['id', 'status', 'event_type'])
      .where('organisation_id', '=', brook).where('referral_id', '=', waiting)
      .where((eb) => eb.or([eb('webhook_id', 'is', null), eb('webhook_id', 'in', [primary.webhook.id, permanent.webhook.id])]))
      .execute();
    assert.equal(persisted.length, 4);
    assert.equal(persisted.filter(({ event_type }) => event_type === "referral.updated").length, 1);
    assert.ok(persisted.every((row) => row.status === 'pending'));
    assert.equal(receipts.length, 0);

    const webhook = async (url: string, body: Buffer, headers: Record<string, string>) =>
      postPinnedWebhook(await pinWebhookDestination(url), body, headers, testTransport);
    const startWorkers = async () => {
      workers.push(await startNotificationWorker(connection, webhook), await startNotificationWorker(connection, webhook));
    };
    await startWorkers();
    const listMail = async () => {
      const response = await fetch(mailpit + '/api/v1/messages');
      assert.equal(response.status, 200);
      return (await response.json()).messages as { ID: string; Subject: string; To: { Address: string }[] }[];
    };
    const findReferralMail = async (subject: string, referralId: string, recipient?: string) => {
      for (const message of await listMail()) {
        if (!message.Subject.includes(subject) || (recipient && !message.To.some(({ Address }) => Address === recipient))) continue;
        const mail = await (await fetch(mailpit + '/api/v1/message/' + message.ID)).json();
        if (mail.Text.includes(referralId) && mail.HTML.includes(referralId)) return message;
      }
    };
    await until(async () => {
      const [assignment, rejected, alert] = await Promise.all([
        findReferralMail('awaiting your triage', waiting),
        findReferralMail('Referral rejected', autoRejected),
        findReferralMail('past booking deadline', overdue, 'admin@brook.example.org'),
      ]);
      if (assignment && rejected && alert) {
        assert.deepEqual(assignment.To.map(({ Address }) => Address), ['clinician1@brook.example.org']);
        assert.deepEqual(rejected.To.map(({ Address }) => Address), ['coordinator@brook.example.org']);
        assert.deepEqual(alert.To.map(({ Address }) => Address), ['admin@brook.example.org']);
        return true;
      }
    }, 'assignment, automatic rejection and overdue emails');

    const decision = (id: string, round: number, action: string) => http('/referrals/' + id + '/triage',
      requestJson(clinician, 'POST', { decision: action, submissionRound: round, expectedVersion: round === 1 ? 2 : 4, comment: 'Private test reason' }));
    assert.equal((await decision(waiting, 1, 'on_hold')).status, 200);
    await until(async () => {
      const message = await findReferralMail('placed on hold', waiting);
      if (message) {
        assert.equal(message.To[0].Address, 'coordinator@brook.example.org');
        return true;
      }
    }, 'on-hold email');
    assert.equal(await submit(waiting, 3, 1), 'awaiting_triage');
    assert.equal((await decision(waiting, 2, 'accept')).status, 200);
    const booked = await http('/referrals/' + waiting + '/book',
      requestJson(coordinator, 'POST', { expectedVersion: 5, appointmentAt: new Date(Date.now() + 86_400_000).toISOString() }));
    assert.equal(booked.status, 200);
    const seen = await http('/referrals/' + waiting + '/seen', requestJson(clinician, 'POST', {
      expectedVersion: 6, appointmentReference: 'isolation-test-appointment',
    }), replica);
    assert.equal(seen.status, 200);
    await Promise.all(workers.splice(0).map((stop) => stop()));
    await startWorkers();

    const history = await until(async () => {
      const response = await get(admin, '/webhooks/' + primary.webhook.id + '/deliveries');
      assert.equal(response.status, 200);
      const { items } = await response.json();
      if (items.length >= 9 && items.every((item: { status: string }) => item.status === 'delivered')) return items;
    }, 'successful webhook retry deliveries') as { eventId: string; type: string; attempts: number; lastHttpStatus: number }[];
    assert.ok(history.some((item) => item.type === 'referral.triaged'));
    assert.ok(history.some((item) => item.type === 'referral.booked'));
    assert.ok(history.every((item) => item.attempts === 2 && item.lastHttpStatus === 204));
    const seenHistory = receipts.filter((receipt) => receipt.path === primaryPath && receipt.event.data.status === 'seen');
    assert.equal(seenHistory.length, 2);
    assert.equal(seenHistory[0].event.id, seenHistory[1].event.id);
    assert.deepEqual(seenHistory[0].body, seenHistory[1].body);
    assert.notEqual(seenHistory[0].timestamp, seenHistory[1].timestamp);
    for (const receipt of receipts.filter(({ path }) => path === primaryPath)) {
      const expected = createHmac('sha256', signingSecret).update(receipt.timestamp + '.').update(receipt.body).digest();
      assert.ok(timingSafeEqual(expected, Buffer.from(receipt.signature.slice(3), 'hex')));
      assert.doesNotMatch(receipt.body.toString(), /Private test reason|isolation-test-appointment/);
    }
    const failed = await (await get(admin, '/webhooks/' + permanent.webhook.id + '/deliveries')).json();
    assert.ok(failed.items.length > 0);
    assert.ok(failed.items.every((item: { status: string; attempts: number; lastHttpStatus: number }) =>
      item.status === 'failed' && item.attempts === 1 && item.lastHttpStatus === 410));
    assert.deepEqual(await (await get(otherAdmin, '/webhooks/' + other.webhook.id + '/deliveries')).json(), { items: [] });
    assert.ok(receipts.every((receipt) => receipt.path !== otherPath));
    const overdueRecord = await database.selectFrom('notification_deliveries').select(['status', 'organisation_id'])
      .where('referral_id', '=', overdue).where('event_type', '=', 'referral_overdue').executeTakeFirstOrThrow();
    assert.deepEqual(overdueRecord, { status: 'delivered', organisation_id: brook });
    for (const item of [primary, permanent]) {
      assert.equal((await http('/webhooks/' + item.webhook.id, requestJson(admin, 'PATCH', { active: false }))).status, 200);
    }
    assert.equal((await http('/webhooks/' + other.webhook.id, requestJson(otherAdmin, 'PATCH', { active: false }))).status, 200);
  } finally {
    await Promise.all(workers.map((stop) => stop()));
    await connection.quit();
    await database.destroy();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
});

test('live SMTP relay 450 is retryable and 550 is permanent', {
  skip: !mailpit && 'requires the isolated integration container',
}, async () => {
  const relay = createTcpServer((socket) => {
    socket.write('220 isolated.phase8.test ESMTP ready\r\n');
    let pending = '';
    socket.on('data', (bytes) => {
      pending += bytes.toString();
      const lines = pending.split('\r\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (/^RCPT TO:.*temporary@/i.test(line)) socket.write('450 Temporarily unavailable\r\n');
        else if (/^RCPT TO:/i.test(line)) socket.write('550 No such mailbox\r\n');
        else if (/^QUIT/i.test(line)) socket.end('221 Goodbye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = relay.address();
    assert.ok(address && typeof address === 'object');
    const send = createEmailDelivery({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(address.port) });
    await assert.rejects(send('temporary@example.test', 'triage_requested', 'test-referral', randomUUID()),
      (error) => error instanceof DeliveryFailure && error.retryable && error.code === 'smtp_unavailable');
    await assert.rejects(send('permanent@example.test', 'triage_requested', 'test-referral', randomUUID()),
      (error) => error instanceof DeliveryFailure && !error.retryable && error.code === 'smtp_rejected');
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
  }
});
