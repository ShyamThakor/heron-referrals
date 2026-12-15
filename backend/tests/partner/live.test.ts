import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';

const base = process.env.HERON_PARTNER_TEST_URL;
const replica = process.env.HERON_PARTNER_TEST_REPLICA;
const brook = '281f8d6e-c377-82e3-a0a5-38ac64b8b796';
const vale = 'bb81ca08-dcde-800c-983c-1e86d855caac';

test('live partner API across two replicas, MySQL, Redis, object storage and extraction', {
  skip: !(base && replica) && 'requires a disposable, demo-seeded stack and both API URLs',
  timeout: 90_000,
}, async () => {
  const { database } = await import('../../src/config/database.js');
  try {
    const http = (path: string, options?: RequestInit, origin = base!) => fetch(origin + path, options);
    const json = { 'content-type': 'application/json' };
    const keyHeader = (secret: string) => ({ 'x-api-key': secret });
    const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
    async function login(organisationId: string, email: string) {
      const response = await http('/auth/login', {
        method: 'POST', headers: json, body: JSON.stringify({ email, password: 'HeronLocalDemo!2026' }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.user.organisationId, organisationId);
      return result.accessToken as string;
    }

    const admin = await login(brook, 'admin@brook.example.org');
    const otherAdmin = await login(vale, 'admin@vale.example.org');
    const coordinator = await login(brook, 'coordinator@brook.example.org');
    const create = (token: string, scope: string, expiresAt?: string) => http('/partner-api-keys', {
      method: 'POST', headers: { ...bearer(token), ...json }, body: JSON.stringify({ scope, expiresAt }),
    });
    async function issue(token: string, scope: string, expiresAt?: string) {
      const response = await create(token, scope, expiresAt);
      assert.equal(response.status, 201);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return (await response.json()).key as { id: string; secret: string };
    }
    assert.equal((await create(coordinator, 'read-write')).status, 403);
    const key = await issue(admin, 'read-write');
    const reader = await issue(admin, 'read-only');
    const other = await issue(otherAdmin, 'read-write');
    const stored = await database.selectFrom('partner_api_keys').selectAll().where('id', '=', key.id).executeTakeFirstOrThrow();
    assert.equal(stored.organisation_id, brook);
    assert.equal(stored.secret_hash.equals(createHash('sha256').update(key.secret).digest()), true);

    const route = '/v1/referrals';
    const list = (secret: string, query: string, origin?: string) => http(route + query, { headers: keyHeader(secret) }, origin);
    assert.equal((await http(route, { headers: bearer(admin) })).status, 401);
    assert.equal((await http('/referrals', { headers: keyHeader(key.secret) })).status, 401);
    assert.equal((await http('/v1/openapi.json')).status, 200);

    const first = await list(key.secret, '?state=booked&limit=1');
    assert.equal(first.status, 200);
    const { items: [booking], nextCursor } = await first.json();
    assert.equal(typeof nextCursor, 'string');
    const second = await list(key.secret, '?state=booked&limit=1&cursor=' + nextCursor, replica);
    assert.equal(second.status, 200);
    assert.notEqual((await second.json()).items[0].id, booking.id);
    assert.equal((await list(other.secret, '?state=booked&cursor=' + nextCursor)).status, 400);
    const foreignList = await list(other.secret, '?state=booked&limit=1');
    assert.equal(foreignList.status, 200);
    const foreignId = (await foreignList.json()).items[0].id as string;
    assert.equal((await http(route + '/' + foreignId, { headers: keyHeader(key.secret) })).status, 404);

    const markSeen = (secret: string, id: string, appointmentReference: string, origin?: string) =>
      http(route + '/' + id + '/seen', {
        method: 'POST', headers: { ...keyHeader(secret), ...json }, body: JSON.stringify({ appointmentReference }),
      }, origin);
    assert.equal((await markSeen(reader.secret, booking.id, 'read-only')).status, 403);
    assert.equal((await markSeen(key.secret, foreignId, 'foreign')).status, 404);
    const events = await Promise.all([
      markSeen(key.secret, booking.id, 'partner-appointment-a'),
      markSeen(key.secret, booking.id, 'partner-appointment-b', replica),
    ]);
    assert.deepEqual(events.map(({ status }) => status).sort(), [200, 409]);
    const { referral: attended } = await events.find(({ status }) => status === 200)!.json();
    assert.equal(attended.status, 'seen');
    const history = await http('/audit-logs?entityType=referral&entityId=' + booking.id, { headers: bearer(admin) });
    assert.equal(history.status, 200);
    const attendanceEvents = (await history.json()).items.filter((event: { action: string }) => event.action === 'referral.seen');
    assert.equal(attendanceEvents.length, 1);
    assert.equal(attendanceEvents[0].details.partnerKeyId, key.id);

    const pdf = await readFile(process.env.HERON_PARTNER_TEST_PDF ?? 'samples/sample-1.pdf');
    const body = new FormData();
    body.set('file', new Blob([pdf], { type: 'application/pdf' }), 'sample.pdf');
    body.set('externalReference', 'partner-live-letter');
    const upload = await http(route, { method: 'POST', headers: keyHeader(key.secret), body });
    assert.equal(upload.status, 201);
    const { referral: uploaded } = await upload.json();
    assert.equal(uploaded.externalReference, 'partner-live-letter');
    assert.equal((await http(route + '/' + uploaded.id, { headers: keyHeader(other.secret) })).status, 404);
    const ownDetail = await http(route + '/' + uploaded.id, { headers: keyHeader(reader.secret) }, replica);
    assert.equal(ownDetail.status, 200);
    assert.equal((await ownDetail.json()).referral.externalReference, 'partner-live-letter');
    let processed = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const document = await database.selectFrom('referral_documents').select('processing_status')
        .where('organisation_id', '=', brook).where('referral_id', '=', uploaded.id).executeTakeFirstOrThrow();
      assert.notEqual(document.processing_status, 'failed');
      if (document.processing_status === 'completed') { processed = true; break; }
      await setTimeout(500);
    }
    assert.equal(processed, true, 'worker processed the partner PDF');

    const rateKey = await issue(admin, 'read-only');
    for (let index = 0; index < 60; index++) {
      assert.equal((await list(rateKey.secret, '?limit=1', index % 2 ? replica : base)).status, 200);
    }
    const throttled = await list(rateKey.secret, '?limit=1', replica);
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) > 0);
    const expiresAt = Date.now() + 1500;
    const temporary = await issue(admin, 'read-only', new Date(expiresAt).toISOString());
    assert.equal((await list(temporary.secret, '?limit=1')).status, 200);
    await setTimeout(Math.max(0, expiresAt - Date.now() + 200));
    assert.equal((await list(temporary.secret, '', replica)).status, 401);
    const revoke = (token: string) => http('/partner-api-keys/' + key.id, { method: 'DELETE', headers: bearer(token) });
    assert.equal((await revoke(otherAdmin)).status, 404);
    assert.equal((await revoke(admin)).status, 204);
    assert.equal((await list(key.secret, '', replica)).status, 401);
  } finally {
    await database.destroy();
  }
});
