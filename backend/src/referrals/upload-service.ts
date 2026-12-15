import { safeErrorContext } from '../infrastructure/safe-errors.js';
import { randomUUID } from 'node:crypto';
import type { AuditService } from '../audit/service.js';
import type { DocumentProcessingStatus } from '../db/types.js';
import type { ReferralExtractionQueue } from '../queue/referral-extraction.js';
import type { StorageService } from '../storage/s3.js';
import {
  validatePdfUpload,
  type UploadedFileInput,
} from './pdf-validation.js';
import type {
  CreatedReferralRecord,
  CreateReferralWithDocumentInput,
  CreateReferralWithDocumentResult,
  ReferralUploadRepository,
} from './repository.js';

export interface UploadedReferralDocumentResponse {
  id: string;
  organisationId: string;
  referralId: string;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  processingStatus: DocumentProcessingStatus;
  uploadedAt: Date;
  createdAt: Date;
}

export interface UploadReferralPdfResult {
  referral: CreatedReferralRecord;
  document: UploadedReferralDocumentResponse;
}

export interface UploadLogger {
  error: (message: string, context: Record<string, unknown>) => void;
}

const defaultLogger: UploadLogger = {
  error: (message, context) => {
    console.error(message, context);
  },
};

export class ReferralUploadService {
  constructor(
    private readonly repository: ReferralUploadRepository,
    private readonly storageService: StorageService,
    private readonly auditService: AuditService,
    private readonly logger: UploadLogger = defaultLogger,
    private readonly extractionQueue?: ReferralExtractionQueue,
  ) {}

  async uploadReferralPdf(
    auth: CreateReferralWithDocumentInput['auth'],
    file: UploadedFileInput | undefined,
    uploadedAt: Date = new Date(),
    externalReference?: string,
  ): Promise<UploadReferralPdfResult> {
    const validated = validatePdfUpload(file);
    const referralId = randomUUID();
    const documentId = randomUUID();
    const storageKey = this.storageService.generateStorageKey(
      auth.organisationId,
    );

    await this.storageService.uploadObject({
      key: storageKey,
      body: validated.buffer,
      contentType: validated.mimeType,
    });

    let created: CreateReferralWithDocumentResult;
    try {
      created = await this.repository.createWithDocumentAndAudit(
        {
          auth,
          externalReference,
          referralId,
          documentId,
          originalFilename: validated.originalFilename,
          storageKey,
          mimeType: validated.mimeType,
          fileSizeBytes: validated.fileSizeBytes,
          uploadedAt,
        },
        this.auditService,
      );
    } catch (dbError) {
      try {
        await this.storageService.deleteObject(storageKey);
      } catch (cleanupError) {
        this.logger.error(
          'Failed to clean up uploaded referral PDF from object storage after database failure',
          {
            organisationId: auth.organisationId,
            referralId,
            documentId,
            ...safeErrorContext(cleanupError),
          },
        );
      }
      throw dbError;
    }

    if (this.extractionQueue) {
      try {
        await this.extractionQueue.enqueue({
          organisationId: auth.organisationId,
          referralId,
          documentId,
          storageKey,
        });
      } catch (enqueueError) {
        this.logger.error(
          'Failed to enqueue referral PDF extraction job after upload',
          {
            organisationId: auth.organisationId,
            referralId,
            documentId,
            ...safeErrorContext(enqueueError),
          },
        );
      }
    }

    return {
      referral: created.referral,
      document: {
        id: created.document.id,
        organisationId: created.document.organisationId,
        referralId: created.document.referralId,
        originalFilename: created.document.originalFilename,
        mimeType: created.document.mimeType,
        fileSizeBytes: created.document.fileSizeBytes,
        processingStatus: 'pending',
        uploadedAt: created.document.uploadedAt,
        createdAt: created.document.createdAt,
      },
    };
  }
}
