import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import { signAccessToken } from '../../src/auth/jwt.js';
import {
  assertSameOrganisation,
  createAuthenticateMiddleware,
  extractBearerToken,
  ForbiddenError,
  requireOrganisationAccess,
  requireRoles,
  type ActiveUserRecord,
} from '../../src/auth/middleware.js';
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

function createMockRequest(headers: Record<string, string> = {}, params: Record<string, string> = {}): Request {
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    params,
    header(name: string) {
      return normalizedHeaders[name.toLowerCase()];
    },
  } as unknown as Request;
}

function createMockResponse() {
  let statusCode = 200;
  let body: unknown = undefined;
  const response = {
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(payload: unknown) {
      body = payload;
      return response;
    },
    getStatus: () => statusCode,
    getBody: () => body,
  };
  return response as unknown as Response & {
    getStatus: () => number;
    getBody: () => unknown;
  };
}

describe('extractBearerToken', () => {
  it('extracts valid Bearer tokens case-insensitively', () => {
    assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
    assert.equal(extractBearerToken('bearer abc.def.ghi'), 'abc.def.ghi');
  });

  it('returns null for missing or non-Bearer headers', () => {
    assert.equal(extractBearerToken(undefined), null);
    assert.equal(extractBearerToken('Basic abc123'), null);
    assert.equal(extractBearerToken('Bearer'), null);
    assert.equal(extractBearerToken('Bearer a b'), null);
  });
});

describe('authenticate middleware', () => {
  it('authenticates a valid JWT with an active Redis session and active user', async () => {
    const store = new InMemorySessionStore();
    const session = await store.create(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'clinician',
        email: 'clinician@example.org',
        name: 'Dr. Test',
        timezone: 'Europe/London',
      },
      3600,
    );
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'clinician',
        sessionId: session.sessionId,
      },
      testConfig,
    );

    const activeUser: ActiveUserRecord = {
      id: 'user-1',
      organisation_id: 'org-1',
      role: 'clinician',
      email: 'clinician@example.org',
      name: 'Dr. Test',
      timezone: 'Europe/London',
      is_active: 1,
    };

    const authenticate = createAuthenticateMiddleware({
      authConfig: testConfig,
      sessionStore: store,
      findUserByIdAndOrganisation: async () => activeUser,
    });

    const req = createMockRequest({ authorization: `Bearer ${token}` });
    const res = createMockResponse();
    let nextCalled = false;
    const next: NextFunction = () => {
      nextCalled = true;
    };

    await authenticate(req, res, next);
    assert.equal(nextCalled, true);
    assert.deepEqual(req.auth, {
      userId: 'user-1',
      organisationId: 'org-1',
      role: 'clinician',
      email: 'clinician@example.org',
      name: 'Dr. Test',
      timezone: 'Europe/London',
      sessionId: session.sessionId,
    });
  });

  it('rejects a valid JWT when the session has been revoked', async () => {
    const store = new InMemorySessionStore();
    const session = await store.create(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'coordinator',
        email: 'coord@example.org',
        name: 'Coord',
        timezone: 'UTC',
      },
      3600,
    );
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'coordinator',
        sessionId: session.sessionId,
      },
      testConfig,
    );
    await store.revoke(session.sessionId);

    const authenticate = createAuthenticateMiddleware({
      authConfig: testConfig,
      sessionStore: store,
      findUserByIdAndOrganisation: async () => null,
    });

    const req = createMockRequest({ authorization: `Bearer ${token}` });
    const res = createMockResponse();
    let nextCalled = false;

    await authenticate(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.getStatus(), 401);
  });

  it('rejects and revokes session when user is inactive', async () => {
    const store = new InMemorySessionStore();
    const session = await store.create(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'admin',
        email: 'admin@example.org',
        name: 'Admin',
        timezone: 'UTC',
      },
      3600,
    );
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'admin',
        sessionId: session.sessionId,
      },
      testConfig,
    );

    const authenticate = createAuthenticateMiddleware({
      authConfig: testConfig,
      sessionStore: store,
      findUserByIdAndOrganisation: async () => ({
        id: 'user-1',
        organisation_id: 'org-1',
        role: 'admin',
        email: 'admin@example.org',
        name: 'Admin',
        timezone: 'UTC',
        is_active: 0,
      }),
    });

    const req = createMockRequest({ authorization: `Bearer ${token}` });
    const res = createMockResponse();

    await authenticate(req, res, () => {});
    assert.equal(res.getStatus(), 401);
    assert.equal(await store.get(session.sessionId), null);
  });
});

describe('requireRoles and organisation isolation', () => {
  it('allows permitted roles and rejects disallowed roles with 403', () => {
    const middleware = requireRoles('admin', 'clinician');
    const req = createMockRequest();
    req.auth = {
      userId: 'u1',
      organisationId: 'org-1',
      role: 'coordinator',
      email: 'c@example.org',
      name: 'Coord',
      timezone: 'UTC',
      sessionId: 's1',
    };
    const res = createMockResponse();
    let nextCalled = false;

    middleware(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.getStatus(), 403);

    req.auth.role = 'admin';
    const res2 = createMockResponse();
    middleware(req, res2, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  });

  it('enforces same-organisation access in middleware and helper', () => {
    const guard = requireOrganisationAccess((req) =>
      typeof req.params.organisationId === 'string'
        ? req.params.organisationId
        : undefined,
    );
    const req = createMockRequest({}, { organisationId: 'org-2' });
    req.auth = {
      userId: 'u1',
      organisationId: 'org-1',
      role: 'admin',
      email: 'a@example.org',
      name: 'Admin',
      timezone: 'UTC',
      sessionId: 's1',
    };
    const res = createMockResponse();
    let nextCalled = false;

    guard(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.getStatus(), 403);

    assert.throws(
      () => assertSameOrganisation(req.auth!, 'org-2'),
      ForbiddenError,
    );
    assert.doesNotThrow(() => assertSameOrganisation(req.auth!, 'org-1'));
  });
});
