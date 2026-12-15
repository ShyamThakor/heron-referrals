import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PatientMatchingService, KyselyPatientMatchingRepository } from '../../src/patients/matching.js';
import { ReferralReviewService } from '../../src/referrals/review-service.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { TriageService } from '../../src/triage/triage-service.js';
import { auditFor, referral, TestDatabase, user } from '../helpers/database.js';

const coordinator = user('coord-1', 'coordinator');
const otherCoordinator = user('coord-2', 'coordinator', 'org-2');

function setup() {
  const db = new TestDatabase({
    organisations: [{ id: 'org-1' }, { id: 'org-2' }],
    users: [{ id: 'clinician-1', role: 'clinician', organisation_id: 'org-1', is_active: true }],
    referrals: [referral('ref-1'), referral('ref-2'), referral('ref-3', { organisation_id: 'org-2', patient_id: null })],
    patients: [
      { id: 'patient-1', organisation_id: 'org-1', full_name: 'Old Patient', date_of_birth: '1980-01-01', clinic_mrn: 'MRN-001' },
      { id: 'patient-2', organisation_id: 'org-1', full_name: 'New Patient', date_of_birth: '2020-01-01', clinic_mrn: 'MRN-002' },
    ],
  });
  const audit = auditFor(db);
  return {
    db,
    review: new ReferralReviewService(db.db, new PatientMatchingService(new KyselyPatientMatchingRepository(db.db)), audit),
    triage: new TriageService(db.db, new TriageRuleService(db.db, audit), audit),
  };
}

describe('review writes and patient creation', () => {
  it('allows only one concurrent edit of the same version and rejects versionless edits', async () => {
    const { db, review } = setup();
    const results = await Promise.allSettled(['urgent', 'soon'].map((urgency) =>
      review.updateReferralFields(coordinator, 'ref-1', { expectedVersion: 1, urgency: urgency as 'urgent' | 'soon' }),
    ));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.find((result) => result.status === 'rejected')?.reason.statusCode, 409);
    assert.equal(db.rows('referrals')[0].version, 2);
    assert.equal(db.rows('audit_logs').filter((row) => row.action === 'referral.updated').length, 1);
    await assert.rejects(review.updateReferralFields(coordinator, 'ref-1', { expectedVersion: 0, urgency: 'routine' }), { statusCode: 400 });
  });

  it('prevents patient linking from changing the evaluated patient after submission wins the lock', async () => {
    const { db, review, triage } = setup();
    const [submit, link] = await Promise.allSettled([
      triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 1, expectedSubmissionRound: 0 }),
      review.confirmPatient(coordinator, 'ref-1', { expectedVersion: 1, patientId: 'patient-2' }),
    ]);
    assert.equal(submit.status, 'fulfilled');
    assert.equal(link.status, 'rejected');
    if (link.status === 'rejected') assert.equal(link.reason.statusCode, 409);
    assert.equal(db.rows('referrals')[0].patient_id, 'patient-1');
    assert.equal(db.rows('referrals')[0].status, 'awaiting_triage');
  });

  it('deduplicates concurrent MRN-less patients by tenant, normalized name and DOB', async () => {
    const { db, review } = setup();
    const dateOfBirth = '1989-03-14';
    const results = await Promise.allSettled([
      review.confirmPatient(coordinator, 'ref-1', { expectedVersion: 1, createPatient: { fullName: 'Sam Example', dateOfBirth } }),
      review.confirmPatient(coordinator, 'ref-2', { expectedVersion: 1, createPatient: { fullName: 'EXAMPLE,   Sam', dateOfBirth } }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.find((result) => result.status === 'rejected')?.reason.statusCode, 409);
    assert.equal(db.rows('patients').filter((row) => row.date_of_birth === dateOfBirth).length, 1);
    await review.confirmPatient(otherCoordinator, 'ref-3', {
      expectedVersion: 1, createPatient: { fullName: 'Sam Example', dateOfBirth },
    });
    assert.equal(db.rows('patients').filter((row) => row.date_of_birth === dateOfBirth).length, 2);
  });

  it('does not merge similar names or let an organisation link to another tenant', async () => {
    const { db, review } = setup();
    const dateOfBirth = '1989-03-14';
    await assert.rejects(
      review.confirmPatient(otherCoordinator, 'ref-3', { expectedVersion: 1, patientId: 'patient-1' }),
      { statusCode: 404 },
    );
    const results = await Promise.all([
      review.confirmPatient(coordinator, 'ref-1', { expectedVersion: 1, createPatient: { fullName: 'Sam Example', dateOfBirth } }),
      review.confirmPatient(coordinator, 'ref-2', { expectedVersion: 1, createPatient: { fullName: 'Sami Example', dateOfBirth } }),
    ]);
    assert.notEqual(results[0].patient.id, results[1].patient.id);
    assert.equal(db.rows('patients').filter((row) => row.date_of_birth === dateOfBirth).length, 2);
  });
});
