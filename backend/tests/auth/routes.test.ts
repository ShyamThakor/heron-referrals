import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { httpFor } from '../helpers/http.js';
import express from 'express';
import { createAuthenticateMiddleware } from '../../src/auth/middleware.js';
import { hashPassword } from '../../src/auth/password.js';
import type { LoginUserRecord } from '../../src/auth/repository.js';
import { createAuthRouter } from '../../src/auth/routes.js';
import type { CreateSessionInput, SessionData, SessionStore } from '../../src/auth/session.js';
import type { AuthConfig } from '../../src/config/auth.js';

const testConfig: AuthConfig = {
  jwtSecret: 'test-jwt-secret-that-is-at-least-32-chars',
  jwtIssuer: 'heron-referrals',
  sessionTtlSeconds: 3600,
};

class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SessionData>();

  async create(input: CreateSessionInput, ttlSeconds: number): Promise<SessionData> {
    const sessionId = `sess-${this.sessions.size + 1}`;
    const now = Date.now();
    const session: SessionData = {
      sessionId,
      ...input,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  async get(sessionId: string): Promise<SessionData | null> {
    return this.sessions.get(sessionId) ?? null;
  }

  async revoke(sessionId: string): Promise<boolean> {
    return this.sessions.delete(sessionId);
  }
}

describe('auth HTTP routes', () => {
  const users: LoginUserRecord[] = [];
  const sessionStore = new InMemorySessionStore();
  let request: ReturnType<typeof httpFor>;

  before(async () => {
    const passwordHash = await hashPassword('ClinicianPass123!');
    users.push(
      {
        id: 'user-org1',
        organisation_id: 'org-1',
        role: 'clinician',
        email: 'alex@clinic.org',
        name: 'Dr. Alex One',
        timezone: 'Europe/London',
        is_active: 1,
        password_hash: passwordHash,
      },
      {
        id: 'user-org2',
        organisation_id: 'org-2',
        role: 'admin',
        email: 'alex@clinic.org',
        name: 'Alex Two',
        timezone: 'America/New_York',
        is_active: 1,
        password_hash: await hashPassword('AdminPass456!'),
      },
      {
        id: 'user-inactive',
        organisation_id: 'org-1',
        role: 'coordinator',
        email: 'inactive@clinic.org',
        name: 'Inactive User',
        timezone: 'UTC',
        is_active: 0,
        password_hash: passwordHash,
      },
    );

    const authenticate = createAuthenticateMiddleware({
      authConfig: testConfig,
      sessionStore,
      findUserByIdAndOrganisation: async (userId, organisationId) =>
        users.find((u) => u.id === userId && u.organisation_id === organisationId) ??
        null,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/auth',
      createAuthRouter({
        authConfig: testConfig,
        sessionStore,
        authenticate,
        findUserByOrganisationAndEmail: async (organisationId, email) =>
          users.find(
            (u) => u.organisation_id === organisationId && u.email === email,
          ) ?? null,
      }),
    );

    request = httpFor(app);
  });

  it('requires organisationId, email, and password on login', async () => {
    const response = await request(`/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alex@clinic.org', password: 'ClinicianPass123!' }),
    });

    assert.equal(response.status, 400);
  });

  it('authenticates scoped by organisationId and supports /me and /logout', async () => {
    const loginRes = await request(`/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organisationId: 'org-1',
        email: 'ALEX@clinic.org',
        password: 'ClinicianPass123!',
      }),
    });

    assert.equal(loginRes.status, 200);
    const loginBody = (await loginRes.json()) as {
      accessToken: string;
      tokenType: string;
      user: { id: string; organisationId: string; role: string };
    };
    assert.equal(loginBody.tokenType, 'Bearer');
    assert.equal(loginBody.user.id, 'user-org1');
    assert.equal(loginBody.user.organisationId, 'org-1');
    assert.equal(loginBody.user.role, 'clinician');

    const meRes = await request(`/auth/me`, {
      headers: { authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.equal(meRes.status, 200);
    const meBody = (await meRes.json()) as {
      user: { id: string; organisationId: string };
    };
    assert.equal(meBody.user.id, 'user-org1');
    assert.equal(meBody.user.organisationId, 'org-1');

    const logoutRes = await request(`/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.equal(logoutRes.status, 200);

    const meAfterLogout = await request(`/auth/me`, {
      headers: { authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.equal(meAfterLogout.status, 401);
  });

  it('authenticates the same email in a different organisation independently', async () => {
    const loginRes = await request(`/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organisationId: 'org-2',
        email: 'alex@clinic.org',
        password: 'AdminPass456!',
      }),
    });

    assert.equal(loginRes.status, 200);
    const body = (await loginRes.json()) as {
      user: { id: string; organisationId: string; role: string };
    };
    assert.equal(body.user.id, 'user-org2');
    assert.equal(body.user.organisationId, 'org-2');
    assert.equal(body.user.role, 'admin');
  });

  it('rejects wrong password and inactive accounts', async () => {
    const badPassRes = await request(`/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organisationId: 'org-1',
        email: 'alex@clinic.org',
        password: 'wrong-password',
      }),
    });
    assert.equal(badPassRes.status, 401);

    const inactiveRes = await request(`/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organisationId: 'org-1',
        email: 'inactive@clinic.org',
        password: 'ClinicianPass123!',
      }),
    });
    assert.equal(inactiveRes.status, 403);
  });
});
