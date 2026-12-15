import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, ReferralStatus } from '../db/types.js';

export interface CreatedReferralRecord {
  id: string;
  organisationId: string;
  patientId: string | null;
  status: ReferralStatus;
  receivedAt: Date;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatedReferralDocumentRecord {
  id: string;
  organisationId: string;
  referralId: string;
  originalFilename: string;
  storageKey: string;
  mimeType: string;
  fileSizeBytes: number;
  uploadedAt: Date;
  createdAt: Date;
}

export interface CreateReferralWithDocumentInput {
  auth: AuthenticatedUser;
  referralId: string;
  documentId: string;
  originalFilename: string;
  storageKey: string;
  mimeType: string;
  fileSizeBytes: number;
  uploadedAt: Date;
}

export interface CreateReferralWithDocumentResult {
  referral: CreatedReferralRecord;
  document: CreatedReferralDocumentRecord;
}

export interface ReferralUploadRepository {
  createWithDocumentAndAudit(
    input: CreateReferralWithDocumentInput,
    auditService: AuditService,
  ): Promise<CreateReferralWithDocumentResult>;
}

export class KyselyReferralUploadRepository
  implements ReferralUploadRepository
{
  constructor(private readonly db: Kysely<Database>) {}

  async createWithDocumentAndAudit(
    input: CreateReferralWithDocumentInput,
    auditService: AuditService,
  ): Promise<CreateReferralWithDocumentResult> {
    return this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('referrals')
        .values({
          id: input.referralId,
          organisation_id: input.auth.organisationId,
          patient_id: null,
          status: 'received',
          received_at: input.uploadedAt,
          version: 1,
          created_at: input.uploadedAt,
          updated_at: input.uploadedAt,
        })
        .execute();

      await trx
        .insertInto('referral_documents')
        .values({
          id: input.documentId,
          organisation_id: input.auth.organisationId,
          referral_id: input.referralId,
          original_filename: input.originalFilename,
          storage_key: input.storageKey,
          mime_type: input.mimeType,
          file_size_bytes: input.fileSizeBytes,
          uploaded_at: input.uploadedAt,
          created_at: input.uploadedAt,
        })
        .execute();

      await auditService.recordForUser(
        input.auth,
        {
          action: 'referral.uploaded',
          entityType: 'referral',
          entityId: input.referralId,
          details: {
            documentId: input.documentId,
            mimeType: input.mimeType,
            fileSizeBytes: input.fileSizeBytes,
          },
          createdAt: input.uploadedAt,
        },
        trx,
      );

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
    });
  }
}
