import type { NotificationEvents } from '../notifications/events.js';
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { Database } from '../db/types.js';
import type { ReferralExtractionJobData } from '../queue/referral-extraction.js';
import type { StorageService } from '../storage/s3.js';
import { parseReferralLetter } from './letter-parser.js';
import { extractPdfText } from './pdf-text.js';

export const EXTRACTION_MAX_ATTEMPTS = 3;
export const EXTRACTION_LEASE_MS = 120_000;
const EXTRACTION_TIMEOUT_MS = 90_000;

export interface ExtractionProcessorDependencies {
  db: Kysely<Database>;
  storageService: StorageService;
  auditService: AuditService;
  notifications?: NotificationEvents;
  extractText?: (buffer: Buffer, signal: AbortSignal) => Promise<string>;
  now?: () => Date;
  timeoutMs?: number;
}

export async function processReferralExtractionJob(
  data: ReferralExtractionJobData,
  deps: ExtractionProcessorDependencies,
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const token = randomUUID();
  const document = await deps.db.transaction().execute(async (trx) => {
    const current = await trx.selectFrom('referral_documents')
      .select(['referral_id', 'storage_key', 'processing_status', 'processing_attempts', 'processing_expires_at'])
      .where('id', '=', data.documentId)
      .where('organisation_id', '=', data.organisationId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) return;

    const startedAt = now();
    const expired = current.processing_status === 'processing'
      && (!current.processing_expires_at || current.processing_expires_at <= startedAt);
    if (current.processing_status !== 'pending' && !expired) return;

    // Older workers could leave status out of sync with a committed extraction.
    const existingExtraction = await trx.selectFrom('referral_extractions')
      .select(['referral_id', 'created_at'])
      .where('document_id', '=', data.documentId)
      .where('organisation_id', '=', data.organisationId)
      .executeTakeFirst();
    if (existingExtraction?.referral_id === current.referral_id) {
      await trx.updateTable('referral_documents').set({
        processing_status: 'completed', processing_error: null, processed_at: existingExtraction.created_at,
        processing_token: null, processing_expires_at: null, recovery_after: null,
      })
        .where('id', '=', data.documentId)
        .where('organisation_id', '=', data.organisationId)
        .execute();
      await deps.auditService.record({
        organisationId: data.organisationId, actorUserId: null, action: 'referral.extraction_reconciled',
        entityType: 'referral', entityId: current.referral_id,
        details: { documentId: data.documentId, processingStatus: 'completed' }, createdAt: startedAt,
      }, trx);
      await deps.notifications?.referralChanged(trx, {
        organisationId: data.organisationId, referralId: current.referral_id, at: startedAt,
      });
      return;
    }

    if (current.processing_attempts >= EXTRACTION_MAX_ATTEMPTS) {
      await trx.updateTable('referral_documents')
        .set({
          processing_status: 'failed', processing_error: 'Extraction attempts exhausted',
          processing_token: null, processing_expires_at: null, recovery_after: null, processed_at: startedAt,
        })
        .where('id', '=', data.documentId)
        .where('organisation_id', '=', data.organisationId)
        .execute();
      await deps.auditService.record({
        organisationId: data.organisationId, actorUserId: null, action: 'referral.extraction_failed',
        entityType: 'referral', entityId: current.referral_id,
        details: { documentId: data.documentId, terminal: true, reason: 'attempts_exhausted' },
        createdAt: startedAt,
      }, trx);
      await deps.notifications?.referralChanged(trx, {
        organisationId: data.organisationId, referralId: current.referral_id, at: startedAt,
      });
      return;
    }

    const attempt = current.processing_attempts + 1;
    await trx.updateTable('referral_documents')
      .set({
        processing_status: 'processing', processing_error: null, processing_token: token,
        processing_attempts: attempt, processed_at: null, recovery_after: null,
        processing_expires_at: new Date(startedAt.getTime() + EXTRACTION_LEASE_MS),
      })
      .where('id', '=', data.documentId)
      .where('organisation_id', '=', data.organisationId)
      .execute();
    await deps.notifications?.referralChanged(trx, {
      organisationId: data.organisationId, referralId: current.referral_id, at: startedAt,
    });
    return { ...current, attempt };
  });
  if (!document) return;

  const ownedDocument = (db: Kysely<Database>) => db.updateTable('referral_documents')
    .where('id', '=', data.documentId)
    .where('organisation_id', '=', data.organisationId)
    .where('processing_status', '=', 'processing')
    .where('processing_token', '=', token)
    .where('processing_expires_at', '>', now());

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const extractText = deps.extractText ?? extractPdfText;
    const rawText = await Promise.race([
      deps.storageService.getObject(document.storage_key, controller.signal).then((buffer) => {
        controller.signal.throwIfAborted();
        return extractText(buffer, controller.signal);
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error('Extraction timed out');
          controller.abort(error);
          reject(error);
        }, deps.timeoutMs ?? EXTRACTION_TIMEOUT_MS);
      }),
    ]);
    if (!rawText.trim()) throw new Error('No readable text in PDF');
    const parsed = parseReferralLetter(rawText);
    const extractedAt = now();

    await deps.db.transaction().execute(async (trx) => {
      // Claim finalization before writing the extraction or touching referral fields.
      const result = await ownedDocument(trx).set({
        processing_status: 'completed', processing_error: null, processed_at: extractedAt,
        processing_token: null, processing_expires_at: null, recovery_after: null,
      }).executeTakeFirst();
      if (result.numUpdatedRows === 0n) return;

      await trx.insertInto('referral_extractions').values({
        id: randomUUID(),
        organisation_id: data.organisationId,
        referral_id: document.referral_id,
        document_id: data.documentId,
        extracted_text: rawText,
        patient_name: parsed.patientName.value,
        patient_name_confidence: parsed.patientName.confidence,
        patient_dob: parsed.patientDob.value,
        patient_dob_confidence: parsed.patientDob.confidence,
        patient_mrn: parsed.patientMrn.value,
        patient_mrn_confidence: parsed.patientMrn.confidence,
        referring_practice: parsed.referringPractice.value,
        referring_practice_confidence: parsed.referringPractice.confidence,
        referring_doctor: parsed.referringDoctor.value,
        referring_doctor_confidence: parsed.referringDoctor.confidence,
        letter_date: parsed.letterDate.value,
        letter_date_confidence: parsed.letterDate.confidence,
        urgency: parsed.urgency.value,
        urgency_confidence: parsed.urgency.confidence,
        suggested_specialty: parsed.suggestedSpecialty.value,
        suggested_specialty_confidence: parsed.suggestedSpecialty.confidence,
      }).execute();

      const referral = await trx.selectFrom('referrals')
        .select(['referring_practice', 'referring_doctor', 'letter_date', 'urgency', 'specialty'])
        .where('id', '=', document.referral_id)
        .where('organisation_id', '=', data.organisationId)
        .where('status', '=', 'received')
        .where('version', '=', 1)
        .forUpdate()
        .executeTakeFirst();

      if (referral) {
        await trx.updateTable('referrals').set({
          referring_practice: referral.referring_practice ?? parsed.referringPractice.value,
          referring_doctor: referral.referring_doctor ?? parsed.referringDoctor.value,
          letter_date: referral.letter_date ?? parsed.letterDate.value,
          urgency: referral.urgency ?? parsed.urgency.value,
          specialty: referral.specialty ?? parsed.suggestedSpecialty.value,
          version: 2,
        })
          .where('id', '=', document.referral_id)
          .where('organisation_id', '=', data.organisationId)
          .execute();
      }

      await deps.auditService.record({
        organisationId: data.organisationId, actorUserId: null, action: 'referral.extracted',
        entityType: 'referral', entityId: document.referral_id,
        details: { documentId: data.documentId, processingStatus: 'completed' },
        createdAt: extractedAt,
      }, trx);
      await deps.notifications?.referralChanged(trx, {
        organisationId: data.organisationId, referralId: document.referral_id, at: extractedAt,
      });
    });
  } catch {
    const failedAt = now();
    const terminal = document.attempt >= EXTRACTION_MAX_ATTEMPTS;
    const recorded = await deps.db.transaction().execute(async (trx) => {
      const result = await ownedDocument(trx).set({
        processing_status: terminal ? 'failed' : 'pending',
        processing_error: terminal ? 'PDF extraction failed' : null,
        processed_at: terminal ? failedAt : null,
        processing_token: null, processing_expires_at: null,
        // Let BullMQ perform its immediate retries before a sweep attempts redispatch.
        recovery_after: terminal ? null : new Date(failedAt.getTime() + 30_000),
      }).executeTakeFirst();
      if (result.numUpdatedRows === 0n) return false;

      await deps.auditService.record({
        organisationId: data.organisationId, actorUserId: null, action: 'referral.extraction_failed',
        entityType: 'referral', entityId: document.referral_id,
        details: { documentId: data.documentId, attempt: document.attempt, terminal },
        createdAt: failedAt,
      }, trx);
      await deps.notifications?.referralChanged(trx, {
        organisationId: data.organisationId, referralId: document.referral_id, at: failedAt,
      });
      return true;
    });
    if (recorded) throw new Error('PDF extraction failed');
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
