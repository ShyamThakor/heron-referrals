import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  AuditRepository,
  DatabaseExecutor,
  EntityAuditQuery,
} from '../../src/audit/repository.js';
import { AuditService, AuditValidationError } from '../../src/audit/service.js';
import type { AuditLogEntry } from '../../src/audit/types.js';
import { ForbiddenError } from '../../src/auth/middleware.js';
import type { AuthenticatedUser } from '../../src/auth/types.js';

class InMemoryAuditRepository implements AuditRepository {
  readonly entries: AuditLogEntry[] = [];
  readonly actorsByOrg = new Map<string, Set<string>>();
  readonly recordedExecutors: Array<DatabaseExecutor | undefined> = [];

  addActor(organisationId: string, userId: string): void {
    let users = this.actorsByOrg.get(organisationId);
    if (!users) {
      users = new Set<string>();
      this.actorsByOrg.set(organisationId, users);
    }
    users.add(userId);
  }

  async actorExistsInOrganisation(
    actorUserId: string,
    organisationId: string,
  ): Promise<boolean> {
    return this.actorsByOrg.get(organisationId)?.has(actorUserId) ?? false;
  }

  async insert(
    entry: AuditLogEntry,
    executor?: DatabaseExecutor,
  ): Promise<AuditLogEntry> {
    this.recordedExecutors.push(executor);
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
      .sort((a, b) => {
        const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
        if (timeDiff !== 0) {
          return timeDiff;
        }
        return b.id.localeCompare(a.id);
      });

    return {
      items: filtered.slice(query.offset, query.offset + query.limit),
      total: filtered.length,
    };
  }
}

describe('AuditService', () => {
  it('creates an audit event with UUID id, organisation, actor, and sanitized details', async () => {
    const repo = new InMemoryAuditRepository();
    repo.addActor('org-1', 'user-1');
    const service = new AuditService(repo);

    const created = await service.record({
      organisationId: 'org-1',
      actorUserId: 'user-1',
      action: 'referral.updated',
      entityType: 'referral',
      entityId: 'ref-1',
      details: {
        urgency: 'Urgent',
        password: 'do-not-store',
        triageNote: 'do-not-store',
      },
    });

    assert.match(
      created.id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    assert.equal(created.organisationId, 'org-1');
    assert.equal(created.actorUserId, 'user-1');
    assert.equal(created.action, 'referral.updated');
    assert.equal(created.entityType, 'referral');
    assert.equal(created.entityId, 'ref-1');
    assert.deepEqual(created.details, { urgency: 'Urgent' });
    assert.ok(created.createdAt instanceof Date);
  });

  it('supports nullable actorUserId for system/background events', async () => {
    const repo = new InMemoryAuditRepository();
    const service = new AuditService(repo);

    const created = await service.record({
      organisationId: 'org-1',
      actorUserId: null,
      action: 'referral.processed',
      entityType: 'referral',
      entityId: 'ref-1',
      details: { source: 'worker' },
    });

    assert.equal(created.actorUserId, null);
    assert.equal(created.organisationId, 'org-1');
  });

  it('prevents cross-organisation actor association and untrusted org overrides', async () => {
    const repo = new InMemoryAuditRepository();
    repo.addActor('org-1', 'user-org1');
    repo.addActor('org-2', 'user-org2');
    const service = new AuditService(repo);

    await assert.rejects(
      () =>
        service.record({
          organisationId: 'org-1',
          actorUserId: 'user-org2',
          action: 'patient.updated',
          entityType: 'patient',
          entityId: 'pat-1',
        }),
      ForbiddenError,
    );

    const authUser: AuthenticatedUser = {
      userId: 'user-org1',
      organisationId: 'org-1',
      role: 'coordinator',
      email: 'coord@org1.org',
      name: 'Coord',
      timezone: 'UTC',
      sessionId: 'sess-1',
    };

    await assert.rejects(
      () =>
        service.recordForUser(authUser, {
          organisationId: 'org-2',
          action: 'patient.updated',
          entityType: 'patient',
          entityId: 'pat-1',
        }),
      ForbiddenError,
    );

    const userEvent = await service.recordForUser(authUser, {
      action: 'patient.updated',
      entityType: 'patient',
      entityId: 'pat-1',
      details: { jwt: 'secret-jwt', field: 'mrn' },
    });
    assert.equal(userEvent.organisationId, 'org-1');
    assert.equal(userEvent.actorUserId, 'user-org1');
    assert.deepEqual(userEvent.details, { field: 'mrn' });
  });

  it('retrieves entity history newest-first with pagination and strict org isolation', async () => {
    const repo = new InMemoryAuditRepository();
    repo.addActor('org-1', 'user-1');
    repo.addActor('org-2', 'user-2');
    const service = new AuditService(repo);

    const t1 = new Date('2026-12-14T10:00:00.000Z');
    const t2 = new Date('2026-12-14T10:01:00.000Z');
    const t3 = new Date('2026-12-14T10:02:00.000Z');

    await service.record({
      organisationId: 'org-1',
      actorUserId: 'user-1',
      action: 'referral.created',
      entityType: 'referral',
      entityId: 'shared-id',
      createdAt: t1,
    });
    await service.record({
      organisationId: 'org-2',
      actorUserId: 'user-2',
      action: 'referral.other_org',
      entityType: 'referral',
      entityId: 'shared-id',
      createdAt: t3,
    });
    await service.record({
      organisationId: 'org-1',
      actorUserId: 'user-1',
      action: 'referral.submitted',
      entityType: 'referral',
      entityId: 'shared-id',
      createdAt: t2,
    });
    await service.record({
      organisationId: 'org-1',
      actorUserId: 'user-1',
      action: 'referral.booked',
      entityType: 'referral',
      entityId: 'shared-id',
      createdAt: t3,
    });

    const page1 = await service.getEntityHistory({
      organisationId: 'org-1',
      entityType: 'referral',
      entityId: 'shared-id',
      page: 1,
      pageSize: 2,
    });
    assert.equal(page1.total, 3);
    assert.equal(page1.page, 1);
    assert.equal(page1.pageSize, 2);
    assert.deepEqual(
      page1.items.map((item) => item.action),
      ['referral.booked', 'referral.submitted'],
    );
    assert.ok(page1.items.every((item) => item.organisationId === 'org-1'));

    const page2 = await service.getEntityHistory({
      organisationId: 'org-1',
      entityType: 'referral',
      entityId: 'shared-id',
      page: 2,
      pageSize: 2,
    });
    assert.equal(page2.total, 3);
    assert.deepEqual(
      page2.items.map((item) => item.action),
      ['referral.created'],
    );

    const org2History = await service.getEntityHistory({
      organisationId: 'org-2',
      entityType: 'referral',
      entityId: 'shared-id',
    });
    assert.equal(org2History.total, 1);
    assert.equal(org2History.items[0]?.action, 'referral.other_org');
  });

  it('passes transaction executor through for atomic audit writes', async () => {
    const repo = new InMemoryAuditRepository();
    repo.addActor('org-1', 'user-1');
    const service = new AuditService(repo);
    const fakeTrx = { __txMarker: true } as unknown as DatabaseExecutor;

    await service.record(
      {
        organisationId: 'org-1',
        actorUserId: 'user-1',
        action: 'rule.created',
        entityType: 'triage_rule',
        entityId: 'rule-1',
      },
      fakeTrx,
    );

    assert.equal(repo.recordedExecutors[0], fakeTrx);
  });

  it('rejects invalid input and pagination parameters', async () => {
    const repo = new InMemoryAuditRepository();
    const service = new AuditService(repo);

    await assert.rejects(
      () =>
        service.record({
          organisationId: ' ',
          action: 'a',
          entityType: 'b',
          entityId: 'c',
        }),
      AuditValidationError,
    );

    await assert.rejects(
      () =>
        service.getEntityHistory({
          organisationId: 'org-1',
          entityType: 'referral',
          entityId: 'ref-1',
          page: 0,
        }),
      AuditValidationError,
    );

    await assert.rejects(
      () =>
        service.getEntityHistory({
          organisationId: 'org-1',
          entityType: 'referral',
          entityId: 'ref-1',
          pageSize: 101,
        }),
      AuditValidationError,
    );
  });
});
