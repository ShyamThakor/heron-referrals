import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { httpFor } from '../helpers/http.js';
import express from 'express';
import type { AuditRepository, EntityAuditQuery } from '../../src/audit/repository.js';
import { AuditService } from '../../src/audit/service.js';
import type { AuditLogEntry } from '../../src/audit/types.js';
import { signAccessToken } from '../../src/auth/jwt.js';
import { createAuthenticateMiddleware, type ActiveUserRecord } from '../../src/auth/middleware.js';
import type { CreateSessionInput, SessionData, SessionStore } from '../../src/auth/session.js';
import type { AuthConfig } from '../../src/config/auth.js';
import type {
  CreateReferralWithDocumentInput,
  CreateReferralWithDocumentResult,
  ReferralUploadRepository,
} from '../../src/referrals/repository.js';
import { createReferralRouter } from '../../src/referrals/routes.js';
import { ReferralUploadService } from '../../src/referrals/upload-service.js';
import type { StorageService, UploadObjectInput } from '../../src/storage/s3.js';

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

class InMemoryStorageService implements StorageService {
  readonly objects = new Map<string, Buffer>();

  generateStorageKey(organisationId: string): string {
    return `organisations/${organisationId}/referrals/doc-${this.objects.size + 1}.pdf`;
  }

  async ensureBucketExists(): Promise<void> {}

  async uploadObject(input: UploadObjectInput): Promise<void> {
    this.objects.set(input.key, input.body);
  }

  async getObject(key: string): Promise<Buffer> {
    return this.objects.get(key) ?? Buffer.alloc(0);
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

class InMemoryAuditRepository implements AuditRepository {
  async actorExistsInOrganisation(): Promise<boolean> {
    return true;
  }
  async insert(entry: AuditLogEntry): Promise<AuditLogEntry> {
    return entry;
  }
  async findByEntity(_query: EntityAuditQuery): Promise<{ items: AuditLogEntry[]; total: number }> {
    return { items: [], total: 0 };
  }
}

class InMemoryReferralUploadRepository implements ReferralUploadRepository {
  async createWithDocumentAndAudit(
    input: CreateReferralWithDocumentInput,
    auditService: AuditService,
  ): Promise<CreateReferralWithDocumentResult> {
    assert.ok('userId' in input.auth);
    await auditService.recordForUser(input.auth, {
      action: 'referral.uploaded',
      entityType: 'referral',
      entityId: input.referralId,
      details: { documentId: input.documentId },
    });
    return {
      referral: {
        id: input.referralId,
        organisationId: input.auth.organisationId,
        patientId: null,
        status: 'received',
        receivedAt: input.uploadedAt,
        version: 1,
        createdAt: input.uploadedAt,
        updatedAt: input.uploadedAt,
      },
      document: {
        id: input.documentId,
        organisationId: input.auth.organisationId,
        referralId: input.referralId,
        originalFilename: input.originalFilename,
        storageKey: input.storageKey,
        mimeType: input.mimeType,
        fileSizeBytes: input.fileSizeBytes,
        uploadedAt: input.uploadedAt,
        createdAt: input.uploadedAt,
      },
    };
  }
}

describe('referral upload HTTP route', () => {
  const sessionStore = new InMemorySessionStore();
  const storageService = new InMemoryStorageService();
  const users: ActiveUserRecord[] = [
    {
      id: 'coord-1',
      organisation_id: 'org-1',
      role: 'coordinator',
      email: 'coord@org1.org',
      name: 'Coord',
      timezone: 'UTC',
      is_active: 1,
    },
    {
      id: 'admin-1',
      organisation_id: 'org-1',
      role: 'admin',
      email: 'admin@org1.org',
      name: 'Admin',
      timezone: 'UTC',
      is_active: 1,
    },
    {
      id: 'clin-1',
      organisation_id: 'org-1',
      role: 'clinician',
      email: 'clin@org1.org',
      name: 'Clin',
      timezone: 'UTC',
      is_active: 1,
    },
  ];

  let request: ReturnType<typeof httpFor>;
  let coordinatorToken = '';
  let adminToken = '';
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
      if (user.role === 'coordinator') coordinatorToken = token;
      if (user.role === 'admin') adminToken = token;
      if (user.role === 'clinician') clinicianToken = token;
    }

    const authenticate = createAuthenticateMiddleware({
      authConfig: testConfig,
      sessionStore,
      findUserByIdAndOrganisation: async (userId, organisationId) =>
        users.find((u) => u.id === userId && u.organisation_id === organisationId) ??
        null,
    });

    const uploadService = new ReferralUploadService(
      new InMemoryReferralUploadRepository(),
      storageService,
      new AuditService(new InMemoryAuditRepository()),
    );

    const app = express();
    app.use('/referrals', createReferralRouter({ authenticate, uploadService }));

    request = httpFor(app);
  });

  function buildPdfFormData(content: Buffer, filename: string, mimeType: string) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(content)], { type: mimeType }), filename);
    return form;
  }

  it('rejects unauthenticated and clinician requests', async () => {
    const validPdf = Buffer.from('%PDF-1.4\n%%EOF\n');

    const unauth = await request(`/referrals/upload`, {
      method: 'POST',
      body: buildPdfFormData(validPdf, 'sample.pdf', 'application/pdf'),
    });
    assert.equal(unauth.status, 401);

    const clin = await request(`/referrals/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${clinicianToken}` },
      body: buildPdfFormData(validPdf, 'sample.pdf', 'application/pdf'),
    });
    assert.equal(clin.status, 403);
  });

  it('allows coordinator and admin uploads and ignores untrusted organisationId', async () => {
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    const form = buildPdfFormData(validPdf, 'letter.pdf', 'application/pdf');
    form.append('organisationId', 'untrusted-org-999');

    const coordRes = await request(`/referrals/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${coordinatorToken}` },
      body: form,
    });
    assert.equal(coordRes.status, 201);
    const coordBody = (await coordRes.json()) as {
      referral: { organisationId: string; status: string };
      document: { organisationId: string; originalFilename: string; storageKey?: string };
    };
    assert.equal(coordBody.referral.organisationId, 'org-1');
    assert.equal(coordBody.referral.status, 'received');
    assert.equal(coordBody.document.organisationId, 'org-1');
    assert.equal(coordBody.document.originalFilename, 'letter.pdf');
    assert.equal(coordBody.document.storageKey, undefined);

    const adminRes = await request(`/referrals/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
      body: buildPdfFormData(validPdf, 'admin-letter.pdf', 'application/pdf'),
    });
    assert.equal(adminRes.status, 201);
  });

  it('rejects missing file and invalid PDF uploads', async () => {
    const missingRes = await request(`/referrals/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${coordinatorToken}` },
      body: new FormData(),
    });
    assert.equal(missingRes.status, 400);

    const nonPdfRes = await request(`/referrals/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${coordinatorToken}` },
      body: buildPdfFormData(Buffer.from('hello'), 'notes.txt', 'text/plain'),
    });
    assert.equal(nonPdfRes.status, 415);

    const badSigRes = await request(`/referrals/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${coordinatorToken}` },
      body: buildPdfFormData(Buffer.from('not-a-pdf'), 'fake.pdf', 'application/pdf'),
    });
    assert.equal(badSigRes.status, 400);
  });
});
