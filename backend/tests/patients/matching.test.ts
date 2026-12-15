import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  normalizePatientName,
  PatientMatchingService,
  type MatchedPatient,
  type PatientMatchingRepository,
} from '../../src/patients/matching.js';

class InMemoryPatientMatchingRepository implements PatientMatchingRepository {
  constructor(private readonly patients: MatchedPatient[]) {}

  async findByMrn(organisationId: string, mrn: string): Promise<MatchedPatient[]> {
    return this.patients.filter(
      (p) => p.organisationId === organisationId && p.clinicMrn === mrn,
    );
  }

  async findByDateOfBirth(
    organisationId: string,
    dateOfBirth: string,
  ): Promise<MatchedPatient[]> {
    return this.patients.filter(
      (p) => p.organisationId === organisationId && p.dateOfBirth === dateOfBirth,
    );
  }
}

describe('normalizePatientName', () => {
  it('normalizes case, extra spaces, and surname-first format', () => {
    assert.equal(normalizePatientName('  Ada   Testwell '), 'ada testwell');
    assert.equal(normalizePatientName('THAKOR,   Shyam'), 'shyam thakor');
    assert.equal(normalizePatientName('DRAYCOTT, Imogen'), 'imogen draycott');
  });
});

describe('PatientMatchingService', () => {
  const patients: MatchedPatient[] = [
    {
      id: 'pat-org1-ada',
      organisationId: 'org-1',
      fullName: 'Ada Testwell',
      dateOfBirth: '1958-03-14',
      clinicMrn: 'HR-204811',
    },
    {
      id: 'pat-org2-ada',
      organisationId: 'org-2',
      fullName: 'Ada Testwell',
      dateOfBirth: '1958-03-14',
      clinicMrn: 'HR-204811',
    },
    {
      id: 'pat-org1-dup1',
      organisationId: 'org-1',
      fullName: 'John Smith',
      dateOfBirth: '1980-05-10',
      clinicMrn: null,
    },
    {
      id: 'pat-org1-dup2',
      organisationId: 'org-1',
      fullName: 'SMITH, John',
      dateOfBirth: '1980-05-10',
      clinicMrn: null,
    },
  ];
  const service = new PatientMatchingService(
    new InMemoryPatientMatchingRepository(patients),
  );

  it('matches exact MRN within organisation and isolates other organisations', async () => {
    const res1 = await service.findMatches({
      organisationId: 'org-1',
      clinicMrn: 'HR-204811',
    });
    assert.equal(res1.outcome, 'exact_mrn_match');
    assert.equal(res1.matches[0]?.id, 'pat-org1-ada');

    const res2 = await service.findMatches({
      organisationId: 'org-2',
      clinicMrn: 'HR-204811',
    });
    assert.equal(res2.outcome, 'exact_mrn_match');
    assert.equal(res2.matches[0]?.id, 'pat-org2-ada');

    const noMatch = await service.findMatches({
      organisationId: 'org-1',
      clinicMrn: 'HR-999999',
    });
    assert.equal(noMatch.outcome, 'no_match');
  });

  it('matches by normalized name and DOB when MRN is missing', async () => {
    const res = await service.findMatches({
      organisationId: 'org-1',
      fullName: 'TESTWELL,   Ada',
      dateOfBirth: '1958-03-14',
      clinicMrn: null,
    });
    assert.equal(res.outcome, 'exact_name_dob_match');
    assert.equal(res.matches[0]?.id, 'pat-org1-ada');
  });

  it('returns multiple_matches when multiple candidates share normalized name and DOB', async () => {
    const res = await service.findMatches({
      organisationId: 'org-1',
      fullName: 'john smith',
      dateOfBirth: '1980-05-10',
    });
    assert.equal(res.outcome, 'multiple_matches');
    assert.equal(res.matches.length, 2);
  });

  it('returns insufficient_data when MRN and DOB/name are missing', async () => {
    const res = await service.findMatches({
      organisationId: 'org-1',
      fullName: 'Ada Testwell',
      dateOfBirth: null,
      clinicMrn: null,
    });
    assert.equal(res.outcome, 'insufficient_data');
    assert.deepEqual(res.matches, []);
  });
});
