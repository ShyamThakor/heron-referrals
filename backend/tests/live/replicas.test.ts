import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { io, type Socket } from 'socket.io-client';
import { signAccessToken, verifyAccessToken } from '../../src/auth/jwt.js';
import { loadAuthConfig } from '../../src/config/auth.js';
import { NotificationEvents } from '../../src/notifications/events.js';

const gateway = process.env.HERON_LIVE_GW;
const writer = process.env.HERON_LIVE_WRITER;
const peer = process.env.HERON_LIVE_PEER;
const brook = '281f8d6e-c377-82e3-a0a5-38ac64b8b796';
const vale = 'bb81ca08-dcde-800c-983c-1e86d855caac';

function nextEvent<T>(socket: Socket, name: string, includes: (value: T) => boolean = () => true, ms = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const listener = (value: T) => {
      if (!includes(value)) return;
      clearTimeout(timer);
      socket.off(name, listener);
      resolve(value);
    };
    const timer = setTimeout(() => {
      socket.off(name, listener);
      reject(new Error('No matching socket event: ' + name));
    }, ms);
    socket.on(name, listener);
  });
}

interface Update { referralId: string; eventId: string; version: number }
interface Viewers { referralId: string; viewers: { userId: string; name: string }[] }

test('real MySQL and Redis deliver authorized Socket.IO events and presence across two replicas', {
  skip: !(gateway && writer && peer) && 'requires the disposable Phase 9 Docker stack',
  timeout: 100_000,
}, async () => {
  const { database } = await import('../../src/config/database.js');
  const { startNotificationWorker } = await import('../../src/notifications/runtime.js');
  const redis = new Redis({ host: process.env.REDIS_HOST ?? 'redis', maxRetriesPerRequest: null });
  const sockets: Socket[] = [];
  const workers: (() => Promise<void>)[] = [];
  function client(token?: string, origin = peer!, path = '/socket.io', extra: object = {}) {
    const socket = io(origin, { path, transports: ['websocket'], auth: { token, ...extra },
      autoConnect: false, reconnectionDelay: 100, timeout: 2000 });
    sockets.push(socket);
    return socket;
  }
  async function dial(socket: Socket) {
    const connected = nextEvent(socket, 'connect');
    socket.connect();
    await connected;
    return socket;
  }
  async function rejected(socket: Socket) {
    const failed = nextEvent<Error>(socket, 'connect_error');
    socket.connect();
    assert.equal((await failed).message, 'Staff authentication required');
  }
  function request(token: string, path: string, method = 'GET', body?: unknown) {
    return fetch(writer + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function login(org: string, email: string) {
    const response = await request('', '/auth/login', 'POST', { email, password: 'HeronLocalDemo!2026' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.user.organisationId, org);
    return result as { accessToken: string; user: { id: string; name: string } };
  }
  async function draft(org: string, user?: string) {
    const id = randomUUID();
    const patient = await database.selectFrom('patients').select('id').where('organisation_id', '=', org).executeTakeFirstOrThrow();
    await database.insertInto('referrals').values({
      id, organisation_id: org, patient_id: patient.id, status: user ? 'awaiting_triage' : 'received',
      specialty: 'cardiology', urgency: 'routine', urgency_confirmed: true, specialty_confirmed: true,
      ...(user ? { submission_round: 1, required_acceptances: 1, eligible_group: 'named_users',
        eligible_user_ids_json: JSON.stringify([user]) } : {}),
    }).execute();
    return id;
  }
  async function watch(socket: Socket, id: string) {
    return await socket.timeout(2000).emitWithAck('referral.watch', id) as { ok: boolean };
  }
  const events = new NotificationEvents(true);
  try {
    const admin = await login(brook, 'admin@brook.example.org');
    const coord = await login(brook, 'coordinator@brook.example.org');
    const reviewer = await login(brook, 'clinician1@brook.example.org');
    const reviewerEmail = `replica-reviewer-${randomUUID()}@example.test`;
    const createdReviewer = await request(admin.accessToken, '/users', 'POST', {
      name: 'Replica test reviewer', email: reviewerEmail, role: 'clinician', timezone: 'UTC', password: 'HeronLocalDemo!2026',
    });
    assert.equal(createdReviewer.status, 201);
    const nextReviewer = await login(brook, reviewerEmail);
    const other = await login(vale, 'admin@vale.example.org');
    const key = await request(admin.accessToken, '/partner-api-keys', 'POST', { scope: 'read-only' });
    assert.equal(key.status, 201);
    const { key: { secret } } = await key.json();

    await rejected(client());
    await rejected(client('invalid-token'));
    await rejected(client(secret));
    const config = loadAuthConfig();
    const claims = verifyAccessToken(coord.accessToken, config);
    const signed = (seconds: number) => signAccessToken({
      userId: claims.sub, organisationId: claims.org, role: claims.role, sessionId: claims.sid,
    }, { ...config, sessionTtlSeconds: seconds });
    await rejected(client(signed(-1)));
    const expiring = await dial(client(signed(2)));
    await nextEvent(expiring, 'disconnect');

    const subscriber = await dial(client(admin.accessToken, peer, '/socket.io', { organisationId: vale }));
    const onGateway = await dial(client(coord.accessToken, gateway, '/api/socket.io'));
    onGateway.disconnect();
    const onWriter = await dial(client(coord.accessToken, writer));
    const isolated = await dial(client(other.accessToken));
    const named = await dial(client(reviewer.accessToken));
    const replacement = await dial(client(nextReviewer.accessToken));
    const editable = await draft(brook);
    const foreign = await draft(vale);
    const waiting = await draft(brook, reviewer.user.id);
    assert.deepEqual(await watch(subscriber, foreign), { ok: false });
    assert.deepEqual(await watch(isolated, editable), { ok: false });
    assert.deepEqual(await watch(named, editable), { ok: false });
    await assert.rejects(subscriber.timeout(150).emitWithAck('join', 'organisation:' + vale));
    assert.deepEqual(await watch(subscriber, editable), { ok: true });
    const viewers = nextEvent<Viewers>(subscriber, 'referral.viewers', (value) =>
      value.referralId === editable && value.viewers.some(({ userId }) => userId === coord.user.id));
    assert.deepEqual(await watch(onWriter, editable), { ok: true });
    assert.deepEqual((await viewers).viewers, [{ userId: coord.user.id, name: coord.user.name }]);
    const departed = nextEvent<Viewers>(subscriber, 'referral.viewers', (value) =>
      value.referralId === editable && value.viewers.length === 0);
    onWriter.disconnect();
    await departed;

    const received: Update[] = [];
    const isolatedEvents: Update[] = [];
    subscriber.on('referral.updated', (value) => received.push(value));
    isolated.on('referral.updated', (value) => isolatedEvents.push(value));
    const concurrent = await Promise.all(['soon', 'routine'].map((urgency) =>
      request(coord.accessToken, '/referrals/' + editable, 'PATCH', { expectedVersion: 1, urgency })));
    assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 409]);
    const conflict = await concurrent.find(({ status }) => status === 409)!.json();
    assert.equal(conflict.code, 'REFERRAL_VERSION_CONFLICT');
    assert.equal(conflict.currentVersion, 2);
    assert.deepEqual(Object.keys(conflict).sort(), ['code', 'currentVersion', 'error']);
    const row = await database.selectFrom('referrals').select(['version', 'urgency'])
      .where('organisation_id', '=', brook).where('id', '=', editable).executeTakeFirstOrThrow();
    assert.equal(row.version, 2);
    assert.equal(row.urgency, (await concurrent.find(({ status }) => status === 200)!.json()).referral.urgency);
    const committed = await database.selectFrom('notification_deliveries').select(['id', 'status'])
      .where('organisation_id', '=', brook).where('referral_id', '=', editable)
      .where('event_type', '=', 'referral.updated').execute();
    assert.equal(committed.length, 1);
    assert.equal(committed[0].status, 'pending');
    await assert.rejects(database.transaction().execute(async (trx) => {
      await events.referralChanged(trx, { organisationId: brook, referralId: editable, version: 99, at: new Date() });
      throw new Error('test rollback');
    }), /test rollback/);
    assert.equal((await database.selectFrom('notification_deliveries').select('id')
      .where('organisation_id', '=', brook).where('referral_id', '=', editable).execute()).length, 1);
    assert.equal(received.length, 0);

    const notify = nextEvent<Update>(subscriber, 'referral.updated', ({ referralId }) => referralId === editable);
    workers.push(await startNotificationWorker(redis), await startNotificationWorker(redis));
    assert.deepEqual(await notify, { eventId: committed[0].id, referralId: editable, version: 2 });
    assert.equal(isolatedEvents.length, 0);
    const foreignNotice = nextEvent<Update>(isolated, 'referral.updated', ({ referralId }) => referralId === foreign);
    assert.equal((await request(other.accessToken, '/referrals/' + foreign, 'PATCH', { expectedVersion: 1, urgency: 'soon' })).status, 200);
    await foreignNotice;
    assert.ok(received.every(({ referralId }) => referralId !== foreign));

    assert.deepEqual(await watch(named, waiting), { ok: true });
    assert.deepEqual(await named.timeout(2000).emitWithAck('referrals.watch-page', [waiting]), { ok: true });
    const unavailable = nextEvent<Update>(named, 'referral.unavailable', (value) => value.referralId === waiting);
    const newlyAllowed = nextEvent<Update>(replacement, 'referral.updated', (value) => value.referralId === waiting);
    assert.equal((await request(admin.accessToken, '/referrals/' + waiting + '/reassign', 'POST', {
      eligibleUserIds: [nextReviewer.user.id], expectedVersion: 1, expectedSubmissionRound: 1,
    })).status, 200);
    assert.deepEqual(await unavailable, { referralId: waiting });
    assert.equal((await newlyAllowed).version, 2);
    assert.deepEqual(await watch(named, waiting), { ok: false });
    const assignment = await request(admin.accessToken, '/referrals/' + waiting);
    assert.equal(assignment.status, 200);
    const assignmentDetail = await assignment.json();
    const reassignment = assignmentDetail.workflowEvents.find((event: { action: string }) => event.action === 'referral.triage_reassigned');
    assert.deepEqual(reassignment?.assignmentChange, {
      submissionRound: 1,
      previous: { group: 'named_users', reviewerNames: [reviewer.user.name] },
      next: { group: 'named_users', reviewerNames: [nextReviewer.user.name] },
    });

    const socketLost = nextEvent(subscriber, 'disconnect');
    await redis.call('CLIENT', 'KILL', 'TYPE', 'pubsub');
    await socketLost;
    if (!subscriber.connected) await nextEvent(subscriber, 'connect');
    assert.deepEqual(await watch(subscriber, editable), { ok: true });
    const afterRedis = nextEvent<Update>(subscriber, 'referral.updated', (value) => value.referralId === editable && value.version === 3);
    assert.equal((await request(coord.accessToken, '/referrals/' + editable, 'PATCH', { expectedVersion: 2, urgency: 'urgent' })).status, 200);
    await afterRedis;
    const noteObserver = await dial(client(coord.accessToken));
    const coordinatorUpdates: Update[] = [];
    noteObserver.on('referral.updated', (event) => coordinatorUpdates.push(event));
    const privateChange = nextEvent<Update>(subscriber, 'referral.updated', (value) => value.referralId === editable && value.version === 3);
    assert.equal((await request(admin.accessToken, '/referrals/' + editable + '/triage-notes', 'POST', {
      noteText: 'Synthetic private triage note',
    })).status, 201);
    assert.deepEqual(Object.keys(await privateChange).sort(), ['eventId', 'referralId', 'version']);
    assert.deepEqual(coordinatorUpdates, []);
    const disabled = nextEvent(replacement, 'disconnect');
    await database.updateTable('users').set({ is_active: false })
      .where('organisation_id', '=', brook).where('id', '=', nextReviewer.user.id).execute();

    const revoked = await dial(client(coord.accessToken));
    const revokedDispatches: Update[] = [];
    revoked.on('referral.updated', (event) => revokedDispatches.push(event));
    const disconnected = nextEvent(revoked, 'disconnect');
    assert.equal((await request(coord.accessToken, '/auth/logout', 'POST')).status, 200);
    const afterLogout = nextEvent<Update>(subscriber, 'referral.updated', (value) => value.referralId === editable && value.version === 4);
    assert.equal((await request(admin.accessToken, '/referrals/' + editable, 'PATCH', { expectedVersion: 3, urgency: 'routine' })).status, 200);
    await Promise.all([disabled, disconnected, afterLogout]);
    await rejected(client(nextReviewer.accessToken));
    assert.deepEqual(revokedDispatches, []);
    await rejected(client(coord.accessToken));
    await delay(150);
    assert.equal(received.filter((value) => value.referralId === editable && value.version === 2).length, 1);
  } finally {
    sockets.forEach((socket) => socket.disconnect());
    await Promise.all(workers.map((stop) => stop()));
    await redis.quit();
    await database.destroy();
  }
});
