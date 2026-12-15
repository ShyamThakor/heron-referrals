import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AuditRepository, EntityAuditQuery } from '../../src/audit/repository.js';
import { AuditService } from '../../src/audit/service.js';
import type { AuditLogEntry } from '../../src/audit/types.js';
import type { AuthenticatedUser } from '../../src/auth/types.js';
import type {
  CreateReferralWithDocumentInput,
  CreateReferralWithDocumentResult,
  ReferralUploadRepository,
} from '../../src/referrals/repository.js';
import { ReferralUploadService } from '../../src/referrals/upload-service.js';
import { StorageError, type StorageService, type UploadObjectInput } from '../../src/storage/s3.js';

class InMemoryAuditRepository implements AuditRepository {
  readonly entries: AuditLogEntry[] = [];

  async actorExistsInOrganisation(): Promise<boolean> {
    return true;
  }

  async insert(entry: AuditLogEntry): Promise<AuditLogEntry> {
    this.entries.push(entry);
    return entry;
  }

  async findByEntity(query: EntityAuditQuery): Promise<{ items: AuditLogEntry[]; total: number }> {
    const filtered = this.entries.filter(
      (e) =>
        e.organisationId === query.organisationId &&
        e.entityType === query.entityType &&
        e.entityId === query.entityId,
    );
    return { items: filtered, total: filtered.length };
  }
}

class InMemoryStorageService implements StorageService {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();
  failUpload = false;
  failDelete = false;

  generateStorageKey(organisationId: string): string {
    return `organisations/${organisationId}/referrals/obj-${this.objects.size + 1}.pdf`;
  }

  async ensureBucketExists(): Promise<void> {}

  async uploadObject(input: UploadObjectInput): Promise<void> {
    if (this.failUpload) {
      throw new StorageError('Simulated upload failure');
    }
    this.objects.set(input.key, {
      body: input.body,
      contentType: input.contentType,
    });
  }

  async getObject(key: string): Promise<Buffer> {
    const obj = this.objects.get(key);
    if (!obj) {
      throw new StorageError('Not found');
    }
    return obj.body;
  }

  async deleteObject(key: string): Promise<void> {
    if (this.failDelete) {
      throw new StorageError('Simulated delete failure');
    }
    this.objects.delete(key);
  }
}

class FakeReferralUploadRepository implements ReferralUploadRepository {
  readonly created: CreateReferralWithDocumentInput[] = [];
  failCreate = false;

  async createWithDocumentAndAudit(
    input: CreateReferralWithDocumentInput,
    auditService: AuditService,
  ): Promise<CreateReferralWithDocumentResult> {
    if (this.failCreate) {
      throw new Error('Simulated DB transaction failure');
    }
    this.created.push(input);
    assert.ok('userId' in input.auth);
    await auditService.recordForUser(input.auth, {
      action: 'referral.uploaded',
      entityType: 'referral',
      entityId: input.referralId,
      details: {
        documentId: input.documentId,
        originalFilename: input.originalFilename,
        mimeType: input.mimeType,
        fileSizeBytes: input.fileSizeBytes,
      },
      createdAt: input.uploadedAt,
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

const coordinatorAuth: AuthenticatedUser = {
  userId: 'coord-1',
  organisationId: 'org-1',
  role: 'coordinator',
  email: 'coord@org1.org',
  name: 'Coord One',
  timezone: 'UTC',
  sessionId: 'sess-1',
};

const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');

describe('ReferralUploadService', () => {
  it('uploads PDF to storage, creates received referral + document, and logs audit event', async () => {
    const repo = new FakeReferralUploadRepository();
    const storage = new InMemoryStorageService();
    const auditRepo = new InMemoryAuditRepository();
    const service = new ReferralUploadService(
      repo,
      storage,
      new AuditService(auditRepo),
    );
    const uploadedAt = new Date('2026-12-14T21:30:00.000Z');

    const result = await service.uploadReferralPdf(
      coordinatorAuth,
      {
        originalname: 'sample-1.pdf',
        mimetype: 'application/pdf',
        size: samplePdf.length,
        buffer: samplePdf,
      },
      uploadedAt,
    );

    assert.equal(result.referral.organisationId, 'org-1');
    assert.equal(result.referral.status, 'received');
    assert.equal(result.referral.patientId, null);
    assert.equal(result.referral.receivedAt.toISOString(), uploadedAt.toISOString());
    assert.equal(result.document.referralId, result.referral.id);
    assert.equal(result.document.originalFilename, 'sample-1.pdf');
    assert.equal(result.document.mimeType, 'application/pdf');
    assert.equal(result.document.fileSizeBytes, samplePdf.length);
    assert.equal(storage.objects.size, 1);
    assert.equal(auditRepo.entries.length, 1);
    assert.equal(auditRepo.entries[0]?.actorUserId, 'coord-1');
    assert.equal(auditRepo.entries[0]?.action, 'referral.uploaded');
  });

  it('keeps the PDF and pending document when enqueue fails after commit', async () => {
    const repo = new FakeReferralUploadRepository();
    const storage = new InMemoryStorageService();
    const logged: unknown[] = [];
    const service = new ReferralUploadService(
      repo, storage, new AuditService(new InMemoryAuditRepository()),
      { error: (_message, context) => logged.push(context) },
      { enqueue: async () => { throw new Error('Redis unavailable with sensitive payload'); }, close: async () => {} },
    );

    const uploaded = await service.uploadReferralPdf(coordinatorAuth, {
      originalname: 'sample-1.pdf', mimetype: 'application/pdf', size: samplePdf.length, buffer: samplePdf,
    });
    assert.equal(repo.created.length, 1);
    assert.equal(storage.objects.size, 1);
    assert.equal(uploaded.document.processingStatus, 'pending');
    assert.equal(logged.length, 1);
    assert.doesNotMatch(JSON.stringify(logged), /sensitive payload/);
  });

  it('does not create DB records if storage upload fails', async () => {
    const repo = new FakeReferralUploadRepository();
    const storage = new InMemoryStorageService();
    storage.failUpload = true;
    const service = new ReferralUploadService(
      repo,
      storage,
      new AuditService(new InMemoryAuditRepository()),
    );

    await assert.rejects(
      () =>
        service.uploadReferralPdf(coordinatorAuth, {
          originalname: 'sample-1.pdf',
          mimetype: 'application/pdf',
          size: samplePdf.length,
          buffer: samplePdf,
        }),
      StorageError,
    );
    assert.equal(repo.created.length, 0);
  });

  it('deletes uploaded object if DB transaction fails', async () => {
    const repo = new FakeReferralUploadRepository();
    repo.failCreate = true;
    const storage = new InMemoryStorageService();
    const service = new ReferralUploadService(
      repo,
      storage,
      new AuditService(new InMemoryAuditRepository()),
    );

    await assert.rejects(
      () =>
        service.uploadReferralPdf(coordinatorAuth, {
          originalname: 'sample-1.pdf',
          mimetype: 'application/pdf',
          size: samplePdf.length,
          buffer: samplePdf,
        }),
      /Simulated DB transaction failure/,
    );
    assert.equal(storage.objects.size, 0);
  });

  it('logs cleanup failure safely without exposing secrets and still fails request', async () => {
    const repo = new FakeReferralUploadRepository();
    repo.failCreate = true;
    const storage = new InMemoryStorageService();
    storage.failDelete = true;
    const logged: Array<{ message: string; context: Record<string, unknown> }> = [];
    const service = new ReferralUploadService(
      repo,
      storage,
      new AuditService(new InMemoryAuditRepository()),
      {
        error: (message, context) => {
          logged.push({ message, context });
        },
      },
    );

    await assert.rejects(
      () =>
        service.uploadReferralPdf(coordinatorAuth, {
          originalname: 'sample-1.pdf',
          mimetype: 'application/pdf',
          size: samplePdf.length,
          buffer: samplePdf,
        }),
      /Simulated DB transaction failure/,
    );
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.context.organisationId, 'org-1');
    assert.equal(logged[0]?.context.type, 'Error');
    assert.doesNotMatch(JSON.stringify(logged), /Simulated delete failure|storageKey/);
  });
});
