import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { httpFor } from '../helpers/http.js';
import express from 'express';
import type { AuditRepository, EntityAuditQuery } from '../../src/audit/repository.js';
import { createAuditRouter } from '../../src/audit/routes.js';
import { AuditService } from '../../src/audit/service.js';
import type { AuditLogEntry } from '../../src/audit/types.js';
import { signAccessToken } from '../../src/auth/jwt.js';
import { createAuthenticateMiddleware, type ActiveUserRecord } from '../../src/auth/middleware.js';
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

class InMemoryAuditRepository implements AuditRepository {
  readonly entries: AuditLogEntry[] = [];

  async actorExistsInOrganisation(): Promise<boolean> {
    return true;
  }

  async insert(entry: AuditLogEntry): Promise<AuditLogEntry> {
    this.entries.push(entry);
    return entry;
  }

  async findByEntity(
    query: EntityAuditQuery,
  ): Promise<{ items: AuditLogEntry[]; total: number }> {
    const filtered = this.entries
      .filter(
        (entry) =>
          entry.organisationId === query.organisationId &&
          entry.entityType === query.entityType &&
          entry.entityId === query.entityId,
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      items: filtered.slice(query.offset, query.offset + query.limit),
      total: filtered.length,
    };
  }
}

describe('audit HTTP routes (Admin-only)', () => {
  const sessionStore = new InMemorySessionStore();
  const auditRepo = new InMemoryAuditRepository();
  const auditService = new AuditService(auditRepo);
  const users: ActiveUserRecord[] = [
    {
      id: 'admin-1',
      organisation_id: 'org-1',
      role: 'admin',
      email: 'admin@org1.org',
      name: 'Admin One',
      timezone: 'UTC',
      is_active: 1,
    },
    {
      id: 'coord-1',
      organisation_id: 'org-1',
      role: 'coordinator',
      email: 'coord@org1.org',
      name: 'Coord One',
      timezone: 'UTC',
      is_active: 1,
    },
    {
      id: 'clin-1',
      organisation_id: 'org-1',
      role: 'clinician',
      email: 'clin@org1.org',
      name: 'Clin One',
      timezone: 'UTC',
      is_active: 1,
    },
  ];

  let request: ReturnType<typeof httpFor>;
  let adminToken = '';
  let coordinatorToken = '';
  let clinicianToken = '';

  before(async () => {
    for (const user of users) {
      const session = await sessionStore.create(
        {
          userId: user.id,
          organisationId: user.organisation_id,
          role: user.role,
          email: user.email,
          name: user.name,
          timezone: user.timezone,
        },
        3600,
      );
      const token = signAccessToken(
        {
          userId: user.id,
          organisationId: user.organisation_id,
          role: user.role,
          sessionId: session.sessionId,
        },
        testConfig,
      );
      if (user.role === 'admin') adminToken = token;
      if (user.role === 'coordinator') coordinatorToken = token;
      if (user.role === 'clinician') clinicianToken = token;
    }

    await auditService.record({
      organisationId: 'org-1',
      actorUserId: 'coord-1',
      action: 'referral.created',
      entityType: 'referral',
      entityId: 'ref-100',
      details: { urgency: 'Soon', triageNote: 'must not appear' },
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
    });
    await auditService.record({
      organisationId: 'org-1',
      actorUserId: 'clin-1',
      action: 'triage_notes.viewed',
      entityType: 'referral',
      entityId: 'ref-100',
      details: { clinicalNotes: 'hidden clinical details', openedByRole: 'clinician' },
      createdAt: new Date('2026-12-14T10:05:00.000Z'),
    });
    await auditService.record({
      organisationId: 'org-2',
      actorUserId: 'other-admin',
      action: 'referral.created',
      entityType: 'referral',
      entityId: 'ref-100',
      createdAt: new Date('2026-12-14T10:10:00.000Z'),
    });

    const authenticate = createAuthenticateMiddleware({
      authConfig: testConfig,
      sessionStore,
      findUserByIdAndOrganisation: async (userId, organisationId) =>
        users.find((u) => u.id === userId && u.organisation_id === organisationId) ??
        null,
    });

    const app = express();
    app.use('/audit-logs', createAuditRouter({ authenticate, auditService }));

    request = httpFor(app);
  });

  it('requires authentication and Admin role', async () => {
    const unauth = await request(
      `/audit-logs?entityType=referral&entityId=ref-100`,
    );
    assert.equal(unauth.status, 401);

    const coord = await request(
      `/audit-logs?entityType=referral&entityId=ref-100`,
      { headers: { authorization: `Bearer ${coordinatorToken}` } },
    );
    assert.equal(coord.status, 403);

    const clin = await request(
      `/audit-logs?entityType=referral&entityId=ref-100`,
      { headers: { authorization: `Bearer ${clinicianToken}` } },
    );
    assert.equal(clin.status, 403);
  });

  it('forbids cross-organisation query parameter and returns Admin org history newest-first', async () => {
    const crossOrg = await request(
      `/audit-logs?entityType=referral&entityId=ref-100&organisationId=org-2`,
      { headers: { authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(crossOrg.status, 403);

    const valid = await request(
      `/audit-logs?entityType=referral&entityId=ref-100&page=1&pageSize=10`,
      { headers: { authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(valid.status, 200);
    const body = (await valid.json()) as {
      total: number;
      items: Array<{
        organisationId: string;
        action: string;
        details: Record<string, unknown>;
      }>;
    };
    assert.equal(body.total, 2);
    assert.deepEqual(
      body.items.map((item) => item.action),
      ['triage_notes.viewed', 'referral.created'],
    );
    assert.ok(body.items.every((item) => item.organisationId === 'org-1'));
    assert.deepEqual(body.items[0]?.details, { openedByRole: 'clinician' });
    assert.deepEqual(body.items[1]?.details, { urgency: 'Soon' });
  });
});
