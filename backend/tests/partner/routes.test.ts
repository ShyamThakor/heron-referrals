import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { handleApiError } from '../../src/api/error-handler.js';
import { createAuthenticateMiddleware } from '../../src/auth/middleware.js';
import { PartnerKeyService } from '../../src/partner/keys.js';
import { createPartnerRateLimit } from '../../src/partner/rate-limit.js';
import { PartnerReferrals } from '../../src/partner/referrals.js';
import { createPartnerKeyRouter, createPartnerRouter } from '../../src/partner/routes.js';
import { KyselyReferralUploadRepository } from '../../src/referrals/repository.js';
import { ReferralUploadService } from '../../src/referrals/upload-service.js';
import { MAX_REFERRAL_PDF_BYTES } from '../../src/referrals/pdf-validation.js';
import { auditFor, referral, TestDatabase, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const REFERRAL_PDF_FIXTURE = '%PDF-1.7\n';

const own = 'a0000000-0000-4000-8000-000000000001';
const own2 = 'a0000000-0000-4000-8000-000000000002';
const other = 'b0000000-0000-4000-8000-000000000001';
const partner = '/api/v1/referrals';
const keyAdmin = '/api/partner-api-keys';

function fixture() {
  let now = new Date('2026-12-15T12:00:00.000Z');
  const changed = new Date('2026-12-15T10:00:00.000Z');
  const store = new TestDatabase({ referrals: [
    referral(own, { status: 'booked', updated_at: changed, external_reference: 'my-letter',
      appointment_reference: null, seen_at: null, on_hold_comment: 'private', submitted_by_user_id: 'staff-id' }),
    referral(own2, { updated_at: changed, external_reference: null, appointment_reference: null, seen_at: null }),
    referral(other, { organisation_id: 'org-2', status: 'booked', updated_at: changed }),
  ] });
  const audit = auditFor(store);
  const keys = new PartnerKeyService(store.db, audit, () => now);
  const uploads: string[] = [];
  const jobs: string[] = [];
  const upload = new ReferralUploadService(new KyselyReferralUploadRepository(store.db), {
    ensureBucketExists: async () => {},
    generateStorageKey: (org) => org + '/pdf',
    uploadObject: async ({ key }) => { uploads.push(key); },
    getObject: async () => { throw new Error('Unexpected read'); },
    deleteObject: async () => {},
  }, audit, undefined, {
    enqueue: async (job) => { jobs.push(job.organisationId); },
    close: async () => {},
  });
  const authenticate = createAuthenticateMiddleware({
    authConfig: { jwtSecret: 'test-only-auth-secret', jwtIssuer: 'test', sessionTtlSeconds: 60 },
    sessionStore: {
      get: async () => null, create: async () => { throw new Error('Unexpected session'); }, revoke: async () => false,
    },
    findUserByIdAndOrganisation: async () => null,
  });
  const app = express();
  const requestCounts = new Map<string, number>();
  const rateLimit = createPartnerRateLimit(async (_script, { keys: [key], arguments: [, max] }) => {
    const count = (requestCounts.get(key) ?? 0) + 1;
    requestCounts.set(key, count);
    return count > Number(max) ? 30 : 0;
  });
  app.use('/api/v1', createPartnerRouter({
    keys, referrals: new PartnerReferrals(store.db, audit, 'test-secret', () => now), upload, rateLimit,
  }));
  app.use(keyAdmin, (req, res, next) => {
    const role = req.header('test-role');
    if (role === 'admin' || role === 'coordinator') {
      req.auth = user('user-id', role, req.header('test-org') ?? 'org-1');
      next();
      return;
    }
    void authenticate(req, res, next);
  }, createPartnerKeyRouter((_, __, next) => next(), keys));
  app.get('/api/referrals', authenticate, (_req, res) => { res.sendStatus(200); });
  app.use(handleApiError);
  return { request: httpFor(app), store, uploads, jobs, setTime: (time: string) => { now = new Date(time); } };
}

async function issue(request: ReturnType<typeof httpFor>, scope = 'read-write', organisation = 'org-1', expiresAt?: string) {
  const response = await request(keyAdmin, {
    method: 'POST', headers: { 'test-role': 'admin', 'test-org': organisation, 'content-type': 'application/json' },
    body: JSON.stringify({ scope, expiresAt }),
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return (await response.json()).key as { id: string; secret: string; scope: string };
}

function seen(id: string, key: string, body: unknown = { appointmentReference: 'appointment-1' }) {
  return [partner + '/' + id + '/seen', {
    method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }] as const;
}

function uploadForm(fields: Record<string, string> = {}, file = REFERRAL_PDF_FIXTURE, type = 'application/pdf') {
  const body = new FormData();
  body.set('file', new Blob([file], { type }), 'referral.pdf');
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  return body;
}

test('staff-only key lifecycle stores digests, enforces expiry and revocation, and audits metadata', async () => {
  const { request, store, setTime } = fixture();
  const create = (role?: string, body: unknown = { scope: 'read-only' }) => request(keyAdmin, {
    method: 'POST', headers: { ...(role ? { 'test-role': role } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await create()).status, 401);
  assert.equal((await create('coordinator')).status, 403);
  for (const body of [{}, { scope: 'admin' }, { scope: 'read-only', organisationId: 'org-2' },
    { scope: 'read-only', expiresAt: '2020-01-01T00:00Z' }, { scope: 'read-only', expiresAt: 123 }]) {
    assert.equal((await create('admin', body)).status, 400);
  }

  const key = await issue(request, 'read-only', 'org-1', '2026-12-15T12:01:00Z');
  const key2 = await issue(request);
  assert.notEqual(key.secret, key2.secret);
  assert.match(key.secret, /^hrp_[A-Za-z0-9_-]{43}$/);
  const stored = store.rows('partner_api_keys')[0];
  assert.equal(Buffer.from(stored.secret_hash).toString('hex'), createHash('sha256').update(key.secret).digest('hex'));
  assert.equal(JSON.stringify(stored).includes(key.secret), false);
  const use = (secret?: string) => request(partner, { headers: secret ? { 'x-api-key': secret } : {} });
  assert.equal((await use(key.secret)).status, 200);
  for (const secret of [undefined, 'invalid', 'hrp_' + 'a'.repeat(43), key.secret + ', ' + key.secret]) {
    const response = await use(secret);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'Invalid or missing API key' });
  }
  setTime('2026-12-15T12:01:00Z');
  assert.equal((await use(key.secret)).status, 401);

  const revoke = (organisation: string) => request(keyAdmin + '/' + key2.id, {
    method: 'DELETE', headers: { 'test-role': 'admin', 'test-org': organisation },
  });
  assert.equal((await revoke('org-2')).status, 404);
  assert.equal((await use(key2.secret)).status, 200);
  assert.equal((await revoke('org-1')).status, 204);
  assert.equal((await revoke('org-1')).status, 204);
  assert.equal((await use(key2.secret)).status, 401);
  assert.deepEqual(store.rows('audit_logs').map((entry) => entry.action),
    ['partner_key.created', 'partner_key.created', 'partner_key.revoked']);
  assert.equal(JSON.stringify(store.rows('audit_logs')).includes(key2.secret), false);
  assert.equal((await request(keyAdmin, { method: 'POST', headers: { 'x-api-key': key.secret } })).status, 401);
  assert.equal((await request('/api/referrals', { headers: { 'x-api-key': key2.secret } })).status, 401);
  assert.equal((await request(partner, { headers: { authorization: 'Bearer staff-token' } })).status, 401);
});

test('listing and detail use an allowlist, validated filters, and key-bound pagination', async () => {
  const { request } = fixture();
  const { secret } = await issue(request, 'read-only');
  const foreign = await issue(request, 'read-only', 'org-2');
  const use = (suffix = '', headers = {}) => request(partner + suffix, { headers: { 'x-api-key': secret, ...headers } });
  const list = await use('?changedSince=2026-12-15T10:00:00Z&limit=1');
  assert.equal(list.status, 200);
  const first = await list.json();
  assert.deepEqual(first.items.map((item: { id: string }) => item.id), [own]);
  const cursor = first.nextCursor as string;
  const second = await use('?changedSince=2026-12-15T10:00:00Z&cursor=' + cursor);
  assert.equal(second.status, 200);
  assert.deepEqual((await second.json()).items.map((item: { id: string }) => item.id), [own2]);
  assert.equal((await use('?cursor=' + cursor)).status, 400);
  assert.equal((await use('?changedSince=2026-12-15T10:00:00Z&cursor=A' + cursor.slice(1))).status, 400);
  assert.equal((await use('?changedSince=2026-12-15T10:00:00Z&cursor=' + cursor, { 'x-api-key': foreign.secret })).status, 400);
  const filtered = await use('?state=booked', { 'x-organisation-id': 'org-2' });
  assert.deepEqual((await filtered.json()).items.map((item: { id: string }) => item.id), [own]);
  assert.deepEqual((await (await use('?changedSince=2026-12-15T10:00:01Z')).json()).items, []);
  for (const query of ['limit=101', 'limit=0', 'limit=-1', 'limit=1&limit=2', 'limit=1.5', 'state=unknown',
    'changedSince=2026-02-30T10:00:00Z', 'changedSince=2026-01-01', 'organisationId=org-2', 'cursor=']) {
    assert.equal((await use('?' + query)).status, 400);
  }
  const detail = await use('/' + own);
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys((await detail.json()).referral).sort(), [
    'appointmentAt', 'appointmentReference', 'externalReference', 'id', 'receivedAt',
    'seenAt', 'specialty', 'status', 'updatedAt', 'urgency',
  ]);
  const missing = await use('/a0000000-0000-4000-8000-000000000003');
  const hidden = await use('/' + other);
  assert.equal(missing.status, 404);
  assert.equal(hidden.status, 404);
  assert.deepEqual(await missing.json(), await hidden.json());
  assert.equal((await use('/bad-id')).status, 400);
  assert.equal((await use('/' + own + '/triage-notes')).status, 404);
  assert.equal((await request('/api/v1/invoices', { headers: { 'x-api-key': secret } })).status, 404);
  assert.equal((await request(partner + '/' + own, { method: 'PATCH', headers: { 'x-api-key': secret } })).status, 404);
});

test('uploads reuse storage and queue, reject mass assignment, and record partner attribution', async () => {
  const { request, store, uploads, jobs } = fixture();
  const writer = await issue(request);
  const reader = await issue(request, 'read-only');
  const upload = (body: FormData, key = writer.secret) =>
    request(partner, { method: 'POST', headers: { 'x-api-key': key }, body });
  assert.equal((await upload(uploadForm(), reader.secret)).status, 403);
  assert.equal((await request(partner, { method: 'POST', body: uploadForm() })).status, 401);
  const missing = new FormData();
  missing.set('externalReference', 'missing-file');
  assert.equal((await upload(missing)).status, 400);
  const invalidFields: Record<string, string>[] = [
    { organisationId: 'org-2' }, { status: 'booked' },
    { externalReference: ' ' }, { externalReference: 'x'.repeat(256) },
  ];
  for (const fields of invalidFields) assert.equal((await upload(uploadForm(fields))).status, 400);
  const repeated = uploadForm({ externalReference: 'first' });
  repeated.append('externalReference', 'second');
  assert.equal((await upload(repeated)).status, 400);
  assert.equal((await upload(uploadForm({}, 'invalid pdf'))).status, 400);
  assert.equal((await upload(uploadForm({}, REFERRAL_PDF_FIXTURE, 'text/plain'))).status, 415);
  assert.equal((await upload(uploadForm({}, '%PDF-' + 'x'.repeat(MAX_REFERRAL_PDF_BYTES)))).status, 413);
  assert.deepEqual(uploads, []);
  const response = await upload(uploadForm({ externalReference: 'external-1' }));
  assert.equal(response.status, 201);
  const { referral: created } = await response.json();
  assert.equal(created.status, 'received');
  assert.equal(created.externalReference, 'external-1');
  assert.equal(store.rows('referrals').find((row) => row.id === created.id)?.organisation_id, 'org-1');
  assert.deepEqual(uploads, ['org-1/pdf']);
  assert.deepEqual(jobs, ['org-1']);
  const event = store.rows('audit_logs').find((row) => row.action === 'referral.uploaded')!;
  assert.equal(event.actor_user_id, null);
  assert.equal(JSON.parse(event.details).partnerKeyId, writer.id);
  assert.equal(JSON.stringify(event).includes('external-1'), false);
});

test('only a write key can mark its own booked referral seen and concurrent writes cannot overwrite it', async () => {
  const { request, store } = fixture();
  const writer = await issue(request);
  const reader = await issue(request, 'read-only');
  assert.equal((await request(...seen(own, reader.secret))).status, 403);
  assert.equal((await request(...seen(other, writer.secret))).status, 404);
  assert.equal((await request(...seen(own2, writer.secret))).status, 409);
  assert.equal((await request(...seen('bad-id', writer.secret))).status, 400);
  for (const body of [{}, { appointmentReference: 123 }, { appointmentReference: ' ' },
    { appointmentReference: 'okay', status: 'seen' }, { appointmentReference: 'okay', organisationId: 'org-2' },
    { appointmentReference: 'okay', seenAt: '2026-12-15T00:00:00Z' }, []]) {
    assert.equal((await request(...seen(own, writer.secret, body))).status, 400);
  }
  const [path, options] = seen(own, writer.secret);
  assert.equal((await request(path, { ...options, body: '{' })).status, 400);
  assert.equal((await request(path, { ...options, body: JSON.stringify({ appointmentReference: 'x'.repeat(9000) }) })).status, 413);
  const results = await Promise.all([
    request(...seen(own, writer.secret)),
    request(...seen(own, writer.secret, { appointmentReference: 'different-appointment' })),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const { referral: result } = await results.find((response) => response.status === 200)!.json();
  assert.equal(result.status, 'seen');
  assert.equal(result.seenAt, '2026-12-15T12:00:00.000Z');
  assert.equal(store.rows('referrals').find((row) => row.id === own)?.appointment_reference, result.appointmentReference);
  assert.equal(store.rows('referrals').find((row) => row.id === own)?.version, 2);
  assert.equal(store.rows('referrals').find((row) => row.id === other)?.status, 'booked');
  const events = store.rows('audit_logs').filter((row) => row.action === 'referral.seen');
  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, null);
  assert.equal(JSON.parse(events[0].details).partnerKeyId, writer.id);
});

test('rate limit returns Retry-After, applies per key, and leaves the spec publicly accessible', async () => {
  const { request } = fixture();
  const key = await issue(request);
  const use = (secret: string) => request(partner, { headers: { 'x-api-key': secret } });
  for (let count = 0; count < 60; count++) assert.equal((await use(key.secret)).status, 200);
  const blocked = await use(key.secret);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '30');
  assert.deepEqual(await blocked.json(), { error: 'API key rate limit exceeded' });
  assert.equal((await use((await issue(request)).secret)).status, 200);
  const docs = await request('/api/v1/openapi.json');
  assert.equal(docs.status, 200);
  const spec = await docs.json();
  assert.equal(spec.openapi, '3.0.3');
  assert.deepEqual(spec.security, [{ PartnerApiKey: [] }]);
  assert.deepEqual(spec.components.securitySchemes.PartnerApiKey.name, 'X-API-Key');
  assert.deepEqual(Object.keys(spec.paths), ['/referrals', '/referrals/{id}', '/referrals/{id}/seen']);
  assert.deepEqual(Object.keys(spec.paths['/referrals']), ['get', 'post']);
  assert.deepEqual(Object.keys(spec.paths['/referrals/{id}']), ['get']);
  assert.deepEqual(Object.keys(spec.paths['/referrals/{id}/seen']), ['post']);
  assert.deepEqual(spec.paths['/referrals'].get['x-required-scopes'], ['read-only', 'read-write']);
  assert.deepEqual(spec.paths['/referrals/{id}'].get['x-required-scopes'], ['read-only', 'read-write']);
  assert.deepEqual(spec.paths['/referrals'].post['x-required-scopes'], ['read-write']);
  assert.deepEqual(spec.paths['/referrals/{id}/seen'].post['x-required-scopes'], ['read-write']);
  assert.deepEqual(spec.paths['/referrals'].get.responses[401].content['application/json'].example,
    { error: 'Invalid or missing API key' });
});
