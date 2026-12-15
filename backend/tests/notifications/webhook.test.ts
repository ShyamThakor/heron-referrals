import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { RequestOptions, request } from 'node:https';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import express from 'express';
import { handleApiError } from '../../src/api/error-handler.js';
import { createWebhookRouter } from '../../src/notifications/webhook-routes.js';
import {
  DeliveryFailure, DestinationError, isPublicAddress, MAX_WEBHOOK_RESPONSE_BYTES,
  pinWebhookDestination, postPinnedWebhook,
} from '../../src/notifications/webhook-http.js';
import { activeWebhookSecret, WebhookSecrets, signWebhook } from '../../src/notifications/webhook-signing.js';
import { auditFor, TestDatabase, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const publicIp = { address: '8.8.8.8', family: 4 };
const pin = (value: unknown) => pinWebhookDestination(value, async () => [publicIp]);

test('rejects unsafe schemes, literals, metadata endpoints and unsafe DNS answers without making requests', async () => {
  for (const invalid of [
    'file:///etc/passwd', 'http://webhook.example', 'https://webhook.example:8443',
    'https://user:pass@webhook.example', 'https://webhook.example/#test',
    'https://localhost', 'https://localhost.', 'https://foo.localhost',
    'https://127.0.0.1', 'https://127.1', 'https://0x7f000001', 'https://2130706433',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[fc00::1]',
    'https://[fe80::1]', 'https://[64:ff9b::a9fe:a9fe]', 'https://[3fff::1]',
    'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.0.1',
    'https://169.254.169.254', 'https://100.100.100.200', 'https://168.63.129.16',
    'https://192.0.0.1', 'https://192.0.2.1', 'https://198.18.0.10',
    'https://224.0.0.1', 'https://240.0.0.1', 'https://0.0.0.0',
  ]) {
    await assert.rejects(pin(invalid), DestinationError, invalid);
  }
  await assert.rejects(pinWebhookDestination('https://webhook.example', async () =>
    [publicIp, { address: '10.20.30.40', family: 4 }]), DestinationError);
  await assert.rejects(pinWebhookDestination('https://webhook.example', async () => []), DeliveryFailure);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('pins TCP and TLS identities, disallows redirects and bounds response body and time', async () => {
  const target = await pin('https://webhook.example/receiver?format=v1');
  let calls = 0;
  function transport(status: number, size: number, timeout = false) {
    return ((options: RequestOptions, onResponse: (res: Readable) => void) => {
      calls++;
      assert.equal(typeof options, 'object');
      assert.equal(options.hostname, publicIp.address);
      assert.equal(options.servername, 'webhook.example');
      assert.equal(options.path, '/receiver?format=v1');
      assert.equal((options.headers as Record<string, string>).Host, 'webhook.example');
      assert.equal(options.signal instanceof AbortSignal, true);
      const req = new EventEmitter() as EventEmitter & { setTimeout: Function; end: Function; destroy: Function };
      req.destroy = (error: Error) => { req.emit('error', error); req.emit('close'); };
      let onTimeout: () => void;
      req.setTimeout = (ms: number, callback: () => void) => { assert.equal(ms, 3000); onTimeout = callback; };
      req.end = () => {
        queueMicrotask(() => {
          if (timeout) { onTimeout(); return; }
          const response = Readable.from([Buffer.alloc(size)]);
          Object.assign(response, { statusCode: status, headers: { location: 'https://127.0.0.1' } });
          response.once('close', () => req.emit('close'));
          onResponse(response);
        });
      };
      return req;
    }) as unknown as typeof request;
  }
  const payload = Buffer.from('{}');
  await assert.rejects(postPinnedWebhook(target, payload, {}, transport(302, 0)),
    (error) => error instanceof DeliveryFailure && !error.retryable && error.httpStatus === 302);
  assert.equal(calls, 1);
  assert.equal(await postPinnedWebhook(target, payload, {}, transport(200, 5)), 200);
  await assert.rejects(postPinnedWebhook(target, payload, {}, transport(200, MAX_WEBHOOK_RESPONSE_BYTES + 1)),
    (error) => error instanceof DeliveryFailure && error.code === 'response_too_large');
  await assert.rejects(postPinnedWebhook(target, payload, {}, transport(503, 0)),
    (error) => error instanceof DeliveryFailure && error.retryable && error.httpStatus === 503);
  await assert.rejects(postPinnedWebhook(target, payload, {}, transport(200, 0, true)),
    (error) => error instanceof DeliveryFailure && error.retryable && error.code === 'request_timeout');
  await assert.rejects(pinWebhookDestination(target.url.href, async () => [{ address: '127.0.0.1', family: 4 }]),
    DestinationError);
});

test('a stalled TCP or TLS handshake is stopped by the connection timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = await pin('https://webhook.example');
  const send = (() => {
    const req = new EventEmitter();
    return Object.assign(req, {
      setTimeout() {},
      end() {},
      destroy(error: Error) { req.emit('error', error); req.emit('close'); },
    });
  }) as unknown as typeof request;
  const result = postPinnedWebhook(target, Buffer.from('{}'), {}, send);
  const rejected = assert.rejects(result, (error) =>
    error instanceof DeliveryFailure && error.code === 'connection_timeout' && error.retryable);
  t.mock.timers.tick(3000);
  await rejected;
});

test('signatures authenticate raw bytes, reject altered and stale requests, and bind encrypted secrets to ownership', () => {
  const secrets = new WebhookSecrets('test-only-key-material-with-32-characters');
  const first = secrets.generate('org-1', 'hook');
  const second = secrets.generate('org-1', 'hook');
  assert.notEqual(first.signingSecret, second.signingSecret);
  assert.equal(first.encryptedSecret.includes(first.signingSecret), false);
  assert.equal(secrets.decrypt(first.encryptedSecret, 'org-1', 'hook'), first.signingSecret);
  assert.throws(() => secrets.decrypt(first.encryptedSecret, 'org-2', 'hook'));
  const body = Buffer.from('{"id":"event-id","hello":"world"}');
  const at = 1760000000;
  const headers = signWebhook(body, first.signingSecret, at);
  const verify = (bytes: Buffer, now: number, key: string) => {
    const timestamp = Number(headers['X-Heron-Timestamp']);
    if (Math.abs(now - timestamp) > 300) return false;
    const mac = createHmac('sha256', key).update(timestamp + '.').update(bytes).digest();
    return timingSafeEqual(mac, Buffer.from(headers['X-Heron-Signature'].slice(3), 'hex'));
  };
  assert.equal(verify(body, at, first.signingSecret), true);
  assert.equal(verify(Buffer.concat([body, Buffer.from(' ')]), at, first.signingSecret), false);
  assert.equal(verify(body, at + 301, first.signingSecret), false);
  assert.equal(verify(body, at, second.signingSecret), false);
});

test('Admin-only webhook configuration validates events, isolates history and only returns newly issued secrets', async () => {
  const store = new TestDatabase({ organisations: [{ id: 'org-1' }, { id: 'org-2' }] });
  const app = express();
  app.use('/webhooks', createWebhookRouter((req, res, next) => {
    if (!req.get('test-role')) { res.sendStatus(401); return; }
    req.auth = user('user-1', req.get('test-role') === 'admin' ? 'admin' : 'coordinator', req.get('test-org'));
    next();
  }, store.db, auditFor(store), new WebhookSecrets('test-only-key-material-with-32-characters'), pin));
  app.use(handleApiError);
  const http = httpFor(app);
  const admin = { 'test-role': 'admin', 'content-type': 'application/json' };
  const foreign = { ...admin, 'test-org': 'org-2' };
  const create = (body: unknown, headers = admin) => http('/webhooks', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await http('/webhooks')).status, 401);
  assert.equal((await http('/webhooks', { headers: { 'test-role': 'coordinator' } })).status, 403);
  assert.equal((await create({ url: 'https://127.0.0.1', events: ['referral.booked'] })).status, 400);
  assert.equal((await create({ url: 'https://webhook.example', events: ['referral.seen'] })).status, 400);
  assert.equal((await create({ url: 'https://webhook.example', events: ['referral.booked'], organisationId: 'org-2' })).status, 400);
  const response = await create({ url: 'https://webhook.example', events: ['referral.booked'] });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { webhook, signingSecret } = await response.json();
  assert.match(signingSecret, /^hrw_[\w-]{43}$/);
  const list = await (await http('/webhooks', { headers: admin })).text();
  assert.equal(list.includes(signingSecret), false);
  assert.deepEqual(await (await http('/webhooks', { headers: foreign })).json(), { webhooks: [] });
  const endpoint = '/webhooks/' + webhook.id;
  assert.equal((await http(endpoint + '/deliveries', { headers: foreign })).status, 404);
  const change = (body: unknown, headers = admin) => http(endpoint, { method: 'PATCH', headers, body: JSON.stringify(body) });
  assert.equal((await change({ active: false }, foreign)).status, 404);
  assert.equal((await change({ active: 'false' })).status, 400);
  assert.equal((await change({ active: false })).status, 200);
  assert.equal(store.rows('webhook_subscriptions')[0].generation, 2);
  assert.equal((await change({ active: true })).status, 200);
  const rotate = (headers = admin) => http(endpoint + '/rotate-secret', { method: 'POST', headers });
  assert.equal((await rotate(foreign)).status, 404);
  const rotated = await rotate();
  assert.equal(rotated.status, 200);
  const scheduled = await rotated.json();
  assert.notEqual(scheduled.signingSecret, signingSecret);
  const row = store.rows('webhook_subscriptions')[0];
  const keys = new WebhookSecrets('test-only-key-material-with-32-characters');
  assert.equal(keys.decrypt(activeWebhookSecret(row as Parameters<typeof activeWebhookSecret>[0], new Date()), 'org-1', webhook.id), signingSecret);
  assert.equal(keys.decrypt(activeWebhookSecret(row as Parameters<typeof activeWebhookSecret>[0], new Date(scheduled.activatesAt)), 'org-1', webhook.id),
    scheduled.signingSecret);
  assert.deepEqual(await (await http(endpoint + '/deliveries', { headers: admin })).json(), { items: [] });
  assert.deepEqual(store.rows('audit_logs').map((row) => row.action),
    ['webhook.created', 'webhook.updated', 'webhook.updated', 'webhook.secret_rotated']);
  assert.equal(JSON.stringify(store.rows('audit_logs')).includes(signingSecret), false);
});
