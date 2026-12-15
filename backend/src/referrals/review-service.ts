import { bookingDetails, deadlineFromReceipt } from './booking.js';
import { createHash, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type {
  Database,
  ReferralSpecialty,
  ReferralUrgency,
} from '../db/types.js';
import { canReadReferral } from './access.js';
import { parseFlexibleDate } from '../extraction/letter-parser.js';
import {
  normalizePatientName,
  type MatchedPatient,
  type PatientMatchingService,
  type PatientMatchResult,
} from '../patients/matching.js';

export class ReferralReviewError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 403 | 404 | 409,
  ) {
    super(message);
    this.name = 'ReferralReviewError';
  }
}

export interface UpdateReferralFieldsInput {
  referringPractice?: string | null;
  referringDoctor?: string | null;
  letterDate?: string | null;
  urgency?: ReferralUrgency | null;
  specialty?: ReferralSpecialty | null;
  expectedVersion: number;
}

export interface ConfirmReferralPatientInput {
  expectedVersion: number;
  patientId?: string;
  createPatient?: {
    fullName: string;
    dateOfBirth: string;
    clinicMrn?: string | null;
  };
}

const VALID_URGENCIES = new Set<ReferralUrgency>(['routine', 'soon', 'urgent']);
const VALID_SPECIALTIES = new Set<ReferralSpecialty>([
  'cardiology',
  'dermatology',
  'orthopaedics',
  'neurology',
  'gastroenterology',
  'other',
]);

function formatDateOnly(value: Date | string | null): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function requireReferralVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ReferralReviewError('expectedVersion must be a positive integer', 400);
  }
}

export class ReferralReviewService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly matchingService: PatientMatchingService,
    private readonly auditService: AuditService,
  ) {}

  async getReferralDetails(auth: AuthenticatedUser, referralId: string) {
    return this.db.transaction().execute(async (trx) => {
      const { organisationId } = auth;
      const referral = await trx
        .selectFrom('referrals')
        .selectAll()
        .where('id', '=', referralId)
        .where('organisation_id', '=', organisationId)
        .forShare()
        .executeTakeFirst();

      if (!referral) {
        throw new ReferralReviewError('Referral not found', 404);
      }

      if (!(await canReadReferral(trx, auth, referral))) {
        throw new ReferralReviewError('You do not have access to this referral', 403);
      }

      const [patient, document, extraction] = await Promise.all([
        referral.patient_id
          ? trx
              .selectFrom('patients')
              .select(['id', 'organisation_id', 'full_name', 'date_of_birth', 'clinic_mrn'])
              .where('id', '=', referral.patient_id)
              .where('organisation_id', '=', organisationId)
              .executeTakeFirst()
          : Promise.resolve(undefined),
        trx
          .selectFrom('referral_documents')
          .select([
            'id',
            'organisation_id',
            'referral_id',
            'original_filename',
            'mime_type',
            'file_size_bytes',
            'processing_status',
            'processed_at',
            'uploaded_at',
            'created_at',
          ])
          .where('referral_id', '=', referralId)
          .where('organisation_id', '=', organisationId)
          .orderBy('created_at', 'desc')
          .executeTakeFirst(),
        trx
          .selectFrom('referral_extractions')
          .selectAll()
          .where('referral_id', '=', referralId)
          .where('organisation_id', '=', organisationId)
          .orderBy('created_at', 'desc')
          .executeTakeFirst(),
      ]);

      let patientMatching: PatientMatchResult | null = null;
      if (!referral.patient_id && extraction) {
        patientMatching = await this.matchingService.findMatches({
          organisationId,
          fullName: extraction.patient_name,
          dateOfBirth: formatDateOnly(extraction.patient_dob),
          clinicMrn: extraction.patient_mrn,
        });
      }

      return {
        referral: {
          id: referral.id,
          organisationId: referral.organisation_id,
          patientId: referral.patient_id,
          status: referral.status,
          receivedAt: referral.received_at,
          ...bookingDetails(referral),
          referringPractice: referral.referring_practice,
          referringDoctor: referral.referring_doctor,
          letterDate: formatDateOnly(referral.letter_date),
          urgency: referral.urgency,
          urgencyConfirmed: Boolean(referral.urgency_confirmed),
          specialtyConfirmed: Boolean(referral.specialty_confirmed),
          referringPracticeConfirmed: Boolean(referral.referring_practice_confirmed),
          specialty: referral.specialty,
          priority: referral.priority,
          externalReference: referral.external_reference,
          version: referral.version,
          submissionRound: referral.submission_round,
          onHoldComment: referral.on_hold_comment,
          rejectionReason: referral.rejection_reason,
          decidingRuleName: referral.deciding_rule_name,
          createdAt: referral.created_at,
          updatedAt: referral.updated_at,
        },
        patient: patient
          ? {
              id: patient.id,
              organisationId: patient.organisation_id,
              fullName: patient.full_name,
              dateOfBirth: formatDateOnly(patient.date_of_birth),
              clinicMrn: patient.clinic_mrn,
            }
          : null,
        document: document
          ? {
              id: document.id,
              organisationId: document.organisation_id,
              referralId: document.referral_id,
              originalFilename: document.original_filename,
              mimeType: document.mime_type,
              fileSizeBytes: document.file_size_bytes,
              processingStatus: document.processing_status,
              processingError: document.processing_status === 'failed' ? 'PDF extraction failed' : null,
              processedAt: document.processed_at,
              uploadedAt: document.uploaded_at,
              createdAt: document.created_at,
            }
          : null,
        extraction: extraction
          ? {
              id: extraction.id,
              documentId: extraction.document_id,
              patientName: extraction.patient_name,
              patientNameConfidence:
                extraction.patient_name_confidence !== null
                  ? Number(extraction.patient_name_confidence)
                  : null,
              patientDob: formatDateOnly(extraction.patient_dob),
              patientDobConfidence:
                extraction.patient_dob_confidence !== null
                  ? Number(extraction.patient_dob_confidence)
                  : null,
              patientMrn: extraction.patient_mrn,
              patientMrnConfidence:
                extraction.patient_mrn_confidence !== null
                  ? Number(extraction.patient_mrn_confidence)
                  : null,
              referringPractice: extraction.referring_practice,
              referringPracticeConfidence:
                extraction.referring_practice_confidence !== null
                  ? Number(extraction.referring_practice_confidence)
                  : null,
              referringDoctor: extraction.referring_doctor,
              referringDoctorConfidence:
                extraction.referring_doctor_confidence !== null
                  ? Number(extraction.referring_doctor_confidence)
                  : null,
              letterDate: formatDateOnly(extraction.letter_date),
              letterDateConfidence:
                extraction.letter_date_confidence !== null
                  ? Number(extraction.letter_date_confidence)
                  : null,
              urgency: extraction.urgency,
              urgencyConfidence:
                extraction.urgency_confidence !== null
                  ? Number(extraction.urgency_confidence)
                  : null,
              suggestedSpecialty: extraction.suggested_specialty,
              suggestedSpecialtyConfidence:
                extraction.suggested_specialty_confidence !== null
                  ? Number(extraction.suggested_specialty_confidence)
                  : null,
            }
          : null,
        patientMatching,
      };
    });
  }

  async retryExtraction(auth: AuthenticatedUser, referralId: string, documentId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const doc = await trx.selectFrom('referral_documents')
        .select('processing_status')
        .where('id', '=', documentId)
        .where('referral_id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forUpdate().executeTakeFirst();
      if (!doc) throw new ReferralReviewError('Referral document not found', 404);
      if (doc.processing_status !== 'failed') {
        throw new ReferralReviewError('Only failed extractions can be retried', 409);
      }

      await trx.updateTable('referral_documents')
        .set({
          processing_status: 'pending', processing_error: null, processing_attempts: 0,
          processing_expires_at: null, processing_token: null, processed_at: null, recovery_after: null,
        })
        .where('id', '=', documentId)
        .where('organisation_id', '=', auth.organisationId)
        .execute();

      await this.auditService.recordForUser(auth, {
        action: 'referral.extraction_retry_requested', entityType: 'referral', entityId: referralId,
        details: { documentId },
      }, trx);
    });
  }

  async updateReferralFields(
    auth: AuthenticatedUser,
    referralId: string,
    input: UpdateReferralFieldsInput,
  ) {
    requireReferralVersion(input.expectedVersion);
    if (
      (input.referringPractice != null && typeof input.referringPractice !== 'string') ||
      (input.referringDoctor != null && typeof input.referringDoctor !== 'string') ||
      (input.letterDate != null && typeof input.letterDate !== 'string')
    ) {
      throw new ReferralReviewError('Referral text fields must be strings or null', 400);
    }

    const updates: Record<string, unknown> = {};
    const changedFields: string[] = [];

    if (input.referringPractice !== undefined) {
      updates.referring_practice = input.referringPractice?.trim() || null;
      updates.referring_practice_confirmed = updates.referring_practice !== null;
      changedFields.push('referringPractice');
    }
    if (input.referringDoctor !== undefined) {
      updates.referring_doctor = input.referringDoctor?.trim() || null;
      changedFields.push('referringDoctor');
    }
    if (input.letterDate !== undefined) {
      if (input.letterDate === null || input.letterDate === '') {
        updates.letter_date = null;
      } else {
        const parsed = parseFlexibleDate(input.letterDate);
        if (!parsed) {
          throw new ReferralReviewError('Invalid letterDate format', 400);
        }
        updates.letter_date = parsed;
      }
      changedFields.push('letterDate');
    }
    if (input.urgency !== undefined) {
      if (input.urgency !== null && !VALID_URGENCIES.has(input.urgency)) {
        throw new ReferralReviewError('Invalid urgency value', 400);
      }
      updates.urgency = input.urgency;
      updates.urgency_confirmed = updates.urgency !== null;
      changedFields.push('urgency');
    }
    if (input.specialty !== undefined) {
      if (input.specialty !== null && !VALID_SPECIALTIES.has(input.specialty)) {
        throw new ReferralReviewError('Invalid specialty value', 400);
      }
      updates.specialty = input.specialty;
      updates.specialty_confirmed = updates.specialty !== null;
      changedFields.push('specialty');
    }

    if (changedFields.length === 0) {
      throw new ReferralReviewError('No valid referral fields provided', 400);
    }

    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('referrals')
        .select(['id', 'status', 'version', 'received_at', 'urgent_deadline_at'])
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forUpdate()
        .executeTakeFirst();

      if (!existing) {
        throw new ReferralReviewError('Referral not found', 404);
      }
      if (existing.status !== 'received' && existing.status !== 'on_hold') {
        throw new ReferralReviewError(
          `Cannot modify referral in "${existing.status}" state`,
          409,
        );
      }
      if (existing.version !== input.expectedVersion) {
        throw new ReferralReviewError(
          'Referral was modified by another user; reload and try again',
          409,
        );
      }

      if (input.urgency !== undefined) {
        updates.urgent_deadline_at = input.urgency === 'urgent'
          ? existing.urgent_deadline_at ?? await deadlineFromReceipt(trx, auth.organisationId, existing.received_at)
          : null;
      }

      const result = await trx
        .updateTable('referrals')
        .set({
          ...updates,
          version: existing.version + 1,
        })
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .where('version', '=', input.expectedVersion)
        .where('status', '=', existing.status)
        .executeTakeFirst();

      if (Number(result.numUpdatedRows) === 0) {
        throw new ReferralReviewError(
          'Referral was modified concurrently; reload and try again',
          409,
        );
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: 'referral.updated',
          entityType: 'referral',
          entityId: referralId,
          details: { changedFields },
        },
        trx,
      );
    });

    return this.getReferralDetails(auth, referralId);
  }

  async confirmPatient(
    auth: AuthenticatedUser,
    referralId: string,
    input: ConfirmReferralPatientInput,
  ): Promise<{ patient: MatchedPatient }> {
    requireReferralVersion(input.expectedVersion);
    if (input.patientId != null && typeof input.patientId !== 'string') {
      throw new ReferralReviewError('patientId must be a string', 400);
    }
    const hasExisting = Boolean(input.patientId?.trim());
    const hasCreate = Boolean(input.createPatient);
    if (hasExisting === hasCreate) {
      throw new ReferralReviewError(
        'Provide either patientId or createPatient',
        400,
      );
    }

    const linkedPatient = await this.db.transaction().execute(async (trx) => {
      const referral = await trx
        .selectFrom('referrals')
        .select(['id', 'status', 'version'])
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forUpdate()
        .executeTakeFirst();

      if (!referral) {
        throw new ReferralReviewError('Referral not found', 404);
      }
      if (referral.status !== 'received') {
        throw new ReferralReviewError(
          `Cannot link patient in "${referral.status}" state`,
          409,
        );
      }

      if (referral.version !== input.expectedVersion) {
        throw new ReferralReviewError('Referral was modified; reload and try again', 409);
      }

      let targetPatient: MatchedPatient;

      if (hasExisting) {
        const patientRow = await trx
          .selectFrom('patients')
          .select(['id', 'organisation_id', 'full_name', 'date_of_birth', 'clinic_mrn'])
          .where('id', '=', input.patientId!.trim())
          .where('organisation_id', '=', auth.organisationId)
          .executeTakeFirst();

        if (!patientRow) {
          throw new ReferralReviewError('Patient not found', 404);
        }

        targetPatient = {
          id: patientRow.id,
          organisationId: patientRow.organisation_id,
          fullName: patientRow.full_name,
          dateOfBirth: formatDateOnly(patientRow.date_of_birth)!,
          clinicMrn: patientRow.clinic_mrn,
        };
      } else {
        const createInput = input.createPatient!;
        if (
          typeof createInput.fullName !== 'string' ||
          typeof createInput.dateOfBirth !== 'string' ||
          (createInput.clinicMrn != null && typeof createInput.clinicMrn !== 'string')
        ) {
          throw new ReferralReviewError('Invalid patient fields', 400);
        }
        const fullName = createInput.fullName.trim();
        const dob = createInput.dateOfBirth
          ? parseFlexibleDate(createInput.dateOfBirth)
          : null;
        const mrn = createInput.clinicMrn?.trim() || null;

        if (!fullName || fullName.length > 255 || !dob || dob > new Date().toISOString().slice(0, 10) || (mrn && mrn.length > 64)) {
          throw new ReferralReviewError(
            'A valid fullName, dateOfBirth and optional clinicMrn are required',
            400,
          );
        }

        const normalizedName = normalizePatientName(fullName);
        const identityKey = createHash('sha256').update(JSON.stringify([normalizedName, dob])).digest('hex');
        // The upsert holds this identity's row lock until patient creation commits.
        await trx
          .insertInto('patient_identity_guards')
          .values({ organisation_id: auth.organisationId, identity_key: identityKey })
          .onDuplicateKeyUpdate({ identity_key: sql`identity_key` })
          .execute();

        const candidates = await trx
          .selectFrom('patients')
          .select(['full_name', 'clinic_mrn'])
          .where('organisation_id', '=', auth.organisationId)
          .where('date_of_birth', '=', dob)
          .execute();
        if (candidates.some((candidate) =>
          normalizePatientName(candidate.full_name) === normalizedName && (!mrn || !candidate.clinic_mrn),
        )) {
          throw new ReferralReviewError(
            'A patient with matching name and date of birth exists; confirm the identity before creating a record',
            409,
          );
        }

        const newPatientId = randomUUID();
        try {
          await trx
            .insertInto('patients')
            .values({
              id: newPatientId,
              organisation_id: auth.organisationId,
              full_name: fullName,
              date_of_birth: dob,
              clinic_mrn: mrn,
            })
            .execute();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/Duplicate entry/i.test(message)) {
            throw new ReferralReviewError(
              'A patient with this MRN already exists in the organisation',
              409,
            );
          }
          throw error;
        }

        await this.auditService.recordForUser(
          auth,
          {
            action: 'patient.created',
            entityType: 'patient',
            entityId: newPatientId,
            details: { hasMrn: Boolean(mrn) },
          },
          trx,
        );

        targetPatient = {
          id: newPatientId,
          organisationId: auth.organisationId,
          fullName,
          dateOfBirth: dob,
          clinicMrn: mrn,
        };
      }

      const result = await trx
        .updateTable('referrals')
        .set({
          patient_id: targetPatient.id,
          version: referral.version + 1,
        })
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .where('version', '=', input.expectedVersion)
        .where('status', '=', 'received')
        .executeTakeFirst();
      if (result.numUpdatedRows === 0n) {
        throw new ReferralReviewError('Referral was modified; reload and try again', 409);
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: 'referral.patient_linked',
          entityType: 'referral',
          entityId: referralId,
          details: { patientId: targetPatient.id },
        },
        trx,
      );

      return targetPatient;
    });

    return { patient: linkedPatient };
  }
}
