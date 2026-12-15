import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';

export type PatientMatchOutcome =
  | 'exact_mrn_match'
  | 'exact_name_dob_match'
  | 'multiple_matches'
  | 'no_match'
  | 'insufficient_data';

export interface MatchedPatient {
  id: string;
  organisationId: string;
  fullName: string;
  dateOfBirth: string;
  clinicMrn: string | null;
}

export interface PatientMatchInput {
  organisationId: string;
  fullName?: string | null;
  dateOfBirth?: string | null;
  clinicMrn?: string | null;
}

export interface PatientMatchResult {
  outcome: PatientMatchOutcome;
  matches: MatchedPatient[];
}

export interface PatientMatchingRepository {
  findByMrn(organisationId: string, mrn: string): Promise<MatchedPatient[]>;
  findByDateOfBirth(
    organisationId: string,
    dateOfBirth: string,
  ): Promise<MatchedPatient[]>;
}

function formatDateOnly(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

export class KyselyPatientMatchingRepository
  implements PatientMatchingRepository
{
  constructor(private readonly db: Kysely<Database>) {}

  async findByMrn(
    organisationId: string,
    mrn: string,
  ): Promise<MatchedPatient[]> {
    const rows = await this.db
      .selectFrom('patients')
      .select(['id', 'organisation_id', 'full_name', 'date_of_birth', 'clinic_mrn'])
      .where('organisation_id', '=', organisationId)
      .where('clinic_mrn', '=', mrn)
      .execute();

    return rows.map((row) => ({
      id: row.id,
      organisationId: row.organisation_id,
      fullName: row.full_name,
      dateOfBirth: formatDateOnly(row.date_of_birth),
      clinicMrn: row.clinic_mrn,
    }));
  }

  async findByDateOfBirth(
    organisationId: string,
    dateOfBirth: string,
  ): Promise<MatchedPatient[]> {
    const rows = await this.db
      .selectFrom('patients')
      .select(['id', 'organisation_id', 'full_name', 'date_of_birth', 'clinic_mrn'])
      .where('organisation_id', '=', organisationId)
      .where('date_of_birth', '=', dateOfBirth)
      .execute();

    return rows.map((row) => ({
      id: row.id,
      organisationId: row.organisation_id,
      fullName: row.full_name,
      dateOfBirth: formatDateOnly(row.date_of_birth),
      clinicMrn: row.clinic_mrn,
    }));
  }
}

export function normalizePatientName(name: string): string {
  const collapsed = name.replace(/\s+/g, ' ').trim();
  const commaMatch = /^([^,]+),\s*(.+)$/.exec(collapsed);
  const reordered = commaMatch
    ? `${commaMatch[2].trim()} ${commaMatch[1].trim()}`
    : collapsed;
  return reordered.replace(/\s+/g, ' ').trim().toLowerCase();
}

export class PatientMatchingService {
  constructor(private readonly repository: PatientMatchingRepository) {}

  async findMatches(input: PatientMatchInput): Promise<PatientMatchResult> {
    const organisationId = input.organisationId.trim();
    if (!organisationId) {
      throw new Error('organisationId is required for patient matching');
    }

    const mrn = input.clinicMrn?.trim();
    if (mrn) {
      const mrnMatches = await this.repository.findByMrn(organisationId, mrn);
      if (mrnMatches.length === 1) {
        return { outcome: 'exact_mrn_match', matches: mrnMatches };
      }
      if (mrnMatches.length > 1) {
        return { outcome: 'multiple_matches', matches: mrnMatches };
      }
      return { outcome: 'no_match', matches: [] };
    }

    const rawName = input.fullName?.trim();
    const dob = input.dateOfBirth?.trim();
    if (!rawName || !dob) {
      return { outcome: 'insufficient_data', matches: [] };
    }

    const normalizedTarget = normalizePatientName(rawName);
    const dobCandidates = await this.repository.findByDateOfBirth(
      organisationId,
      dob,
    );
    const matches = dobCandidates.filter(
      (candidate) => normalizePatientName(candidate.fullName) === normalizedTarget,
    );

    if (matches.length === 1) {
      return { outcome: 'exact_name_dob_match', matches };
    }
    if (matches.length > 1) {
      return { outcome: 'multiple_matches', matches };
    }
    return { outcome: 'no_match', matches: [] };
  }
}
