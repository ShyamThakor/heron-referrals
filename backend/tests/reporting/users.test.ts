import assert from 'node:assert/strict';
import express from 'express';
import { test } from 'node:test';
import { verifyPassword } from '../../src/auth/password.js';
import { resolveStaffIdentity, type AuthenticateDependencies } from '../../src/auth/middleware.js';
import { createUserAdminRouter } from '../../src/users/admin.js';
import { auditFor, TestDatabase, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const actorId = 'a0000000-0000-4000-8000-000000000001';
const foreignId = 'b0000000-0000-4000-8000-000000000001';
const targetId = 'a0000000-0000-4000-8000-000000000002';

test('staff management is Admin-only and tenant-scoped, hashes passwords and revokes old sessions', async () => {
  const store = new TestDatabase({
    organisations: [{ id: 'org-1' }, { id: 'org-2' }],
    users: [
      { id: actorId, organisation_id: 'org-1', role: 'admin', is_active: true, session_revision: 0 },
      { id: targetId, organisation_id: 'org-1', role: 'clinician', is_active: true, session_revision: 0 },
      { id: foreignId, organisation_id: 'org-2', role: 'admin', is_active: true, session_revision: 0, password_hash: 'internal' },
    ],
  });
  const app = express();
  app.use(express.json());
  app.use('/users', createUserAdminRouter((req, res, next) => {
    const role = req.get('role');
    if (role !== 'admin' && role !== 'coordinator' && role !== 'clinician') { res.sendStatus(401); return; }
    req.auth = user(actorId, role, 'org-1');
    next();
  }, store.db, auditFor(store)));
  const request = httpFor(app);
  const headers = { role: 'admin', 'Content-Type': 'application/json' };
  const patch = (id: string, body: unknown, access = headers) =>
    request('/users/' + id, { method: 'PATCH', headers: access, body: JSON.stringify(body) });
  assert.equal((await request('/users')).status, 401);
  for (const access of ['clinician', 'coordinator']) {
    assert.equal((await patch(actorId, { role: 'admin' }, { ...headers, role: access })).status, 403);
  }
  assert.equal((await patch(foreignId, { active: false })).status, 404);
  assert.equal((await patch(actorId, { role: 'clinician' })).status, 409);
  assert.equal((await patch(actorId, { active: false })).status, 409);
  assert.equal((await patch(targetId, { organisationId: 'org-2', role: 'admin' })).status, 400);
  assert.equal((await patch(targetId, { role: 'owner' })).status, 400);

  const password = 'temporary-fixture-test-password';
  const response = await request('/users', { method: 'POST', headers, body: JSON.stringify({
    name: 'New Reader', email: 'Reader@demo.test', timezone: 'Europe/London', role: 'clinician', password,
  }) });
  assert.equal(response.status, 201);
  const { user: created } = await response.json();
  assert.equal(created.email, 'reader@demo.test');
  const saved = store.rows('users').find(({ id }) => id === created.id)!;
  assert.equal(await verifyPassword(password, saved.password_hash), true);
  assert.equal('password_hash' in created, false);
  const listing = await (await request('/users', { headers })).json();
  assert.equal(listing.users.length, 3);
  assert.ok(listing.users.every((item: { id: string }) => item.id !== foreignId && !('password_hash' in item)));

  assert.equal((await patch(targetId, { active: false })).status, 200);
  assert.equal((await patch(targetId, { active: true, role: 'admin' })).status, 200);
  const updated = store.rows('users').find(({ id }) => id === targetId)!;
  assert.equal(updated.session_revision, 2);
  let revoked = false;
  const deps = {
    sessionStore: { get: async () => ({ userId: targetId, organisationId: 'org-1', userRevision: 0 }),
      revoke: async () => { revoked = true; return true; } },
    findUserByIdAndOrganisation: async () => updated,
  } as unknown as AuthenticateDependencies;
  await assert.rejects(resolveStaffIdentity(deps, { sub: targetId, org: 'org-1', sid: 'session', exp: Date.now() / 1000 + 60 }),
    /revoked/);
  assert.equal(revoked, true);
  const history = JSON.stringify(store.rows('audit_logs'));
  assert.match(history, /user\.created/);
  assert.match(history, /user\.updated/);
  assert.equal(history.includes(password), false);
  assert.equal(history.includes(saved.password_hash), false);
});
