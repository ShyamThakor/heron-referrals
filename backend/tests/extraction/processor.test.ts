import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { StorageService } from '../../src/storage/s3.js';
import { EXTRACTION_LEASE_MS, processReferralExtractionJob } from '../../src/extraction/processor.js';
import { recoverStalePendingDocuments } from '../../src/extraction/recovery.js';
import { ReferralReviewService } from '../../src/referrals/review-service.js';
import { PatientMatchingService, KyselyPatientMatchingRepository } from '../../src/patients/matching.js';
import type { ReferralExtractionJobData } from '../../src/queue/referral-extraction.js';
import { TriageService } from '../../src/triage/triage-service.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { auditFor, referral, TestDatabase, user } from '../helpers/database.js';

const job = { organisationId: 'org-1', referralId: 'ref-1', documentId: 'doc-1', storageKey: 'job-key' };
const letter = 'Patient: Example Person\nDOB: 2000-03-20\nUrgency: Routine\nReason: Rash';

function setup(status = 'pending') {
  let clock = new Date('2026-12-14T12:00:00.000Z').getTime();
  const db = new TestDatabase({
    referrals: [referral('ref-1')],
    referral_documents: [{
      id: job.documentId, organisation_id: job.organisationId, referral_id: job.referralId,
      storage_key: 'canonical-key', processing_status: status, processing_attempts: 0,
      processing_expires_at: null, processing_token: null, recovery_after: null, created_at: new Date(clock - 120_000),
    }],
  });
  const storage: StorageService = {
    generateStorageKey: () => '',
    ensureBucketExists: async () => {},
    uploadObject: async () => {},
    getObject: async (key) => {
      assert.equal(key, 'canonical-key');
      return Buffer.from(letter);
    },
    deleteObject: async () => {},
  };
  const audit = auditFor(db);
  return {
    db,
    deps: { db: db.db, storageService: storage, auditService: audit, extractText: async (buffer: Buffer) => buffer.toString(), now: () => new Date(clock) },
    review: new ReferralReviewService(db.db, new PatientMatchingService(new KyselyPatientMatchingRepository(db.db)), audit),
    advance: (ms: number) => { clock += ms; },
  };
}

function deferred() {
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('extraction leases', () => {
  it('skips already completed jobs and prevents two concurrent workers from both extracting', async () => {
    const { db, deps } = setup();
    const held = deferred();
    const entered = deferred();
    const first = processReferralExtractionJob(job, {
      ...deps, extractText: () => { entered.resolve(''); return held.promise; },
    });
    await entered.promise;
    let duplicateRan = false;
    const duplicate = { ...deps, extractText: async () => { duplicateRan = true; return letter; } };
    await processReferralExtractionJob(job, duplicate);
    held.resolve(letter);
    await first;
    await processReferralExtractionJob(job, duplicate);
    assert.equal(duplicateRan, false);
    assert.equal(db.rows('referral_documents')[0].processing_status, 'completed');
    assert.equal(db.rows('referral_extractions').length, 1);
  });

  it('reclaims after a crash during extraction and fences the old worker’s late failure', async () => {
    const { db, deps, advance } = setup();
    const held = deferred();
    const entered = deferred();
    const first = processReferralExtractionJob(job, {
      ...deps, extractText: () => { entered.resolve(''); return held.promise; },
    });
    await entered.promise;
    advance(EXTRACTION_LEASE_MS + 1);
    await processReferralExtractionJob(job, deps);
    held.reject(new Error('stale attempt'));
    await first;
    assert.equal(db.rows('referral_documents')[0].processing_status, 'completed');
    assert.equal(db.rows('referral_extractions')[0].extracted_text, letter);
    assert.equal(db.rows('audit_logs').filter((row) => row.action === 'referral.extraction_failed').length, 0);
  });

  it('discards stale results even when extraction finished before a worker could finalize', async () => {
    const { db, deps, advance } = setup();
    const held = deferred();
    const entered = deferred();
    const first = processReferralExtractionJob(job, {
      ...deps, extractText: () => { entered.resolve(''); return held.promise; },
    });
    await entered.promise;
    advance(EXTRACTION_LEASE_MS + 1);
    await processReferralExtractionJob(job, deps);
    held.resolve('Patient: Old Result');
    await first;
    assert.equal(db.rows('referral_extractions').length, 1);
    assert.equal(db.rows('referral_extractions')[0].extracted_text, letter);
  });

  it('rolls back completion if its transaction fails after extracting and retries safely', async () => {
    const { db, deps } = setup();
    const record = deps.auditService.record.bind(deps.auditService);
    deps.auditService.record = async (event, executor) => {
      if (event.action === 'referral.extracted') throw new Error('Commit interrupted');
      return record(event, executor);
    };
    await assert.rejects(processReferralExtractionJob(job, deps), { message: 'PDF extraction failed' });
    assert.equal(db.rows('referral_documents')[0].processing_status, 'pending');
    assert.equal(db.rows('referral_extractions').length, 0);

    deps.auditService.record = record;
    await processReferralExtractionJob(job, deps);
    assert.equal(db.rows('referral_documents')[0].processing_status, 'completed');
  });

  it('marks exhausted attempts failed and allows a Coordinator to request a fresh retry', async () => {
    const { db, deps, review } = setup();
    const secret = 'Sensitive patient text';
    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(processReferralExtractionJob(job, { ...deps, extractText: async () => { throw new Error(secret); } }),
        { message: 'PDF extraction failed' });
      assert.equal(db.rows('referral_documents')[0].processing_status, attempt < 2 ? 'pending' : 'failed');
    }
    assert.doesNotMatch(JSON.stringify(db.rows('audit_logs')), /Sensitive patient text/);
    assert.equal(db.rows('referral_documents')[0].processing_error, 'PDF extraction failed');
    await processReferralExtractionJob(job, deps);
    assert.equal(db.rows('referral_extractions').length, 0);

    await review.retryExtraction(user('coord-1', 'coordinator'), 'ref-1', 'doc-1');
    await processReferralExtractionJob(job, deps);
    assert.equal(db.rows('referral_documents')[0].processing_status, 'completed');
    await assert.rejects(review.retryExtraction(user('coord-1', 'coordinator'), 'ref-1', 'doc-1'), { statusCode: 409 });
  });

  it('reconciles a legacy failed status with its committed extraction on retry', async () => {
    const { db, deps, review } = setup('failed');
    db.rows('referral_extractions').push({
      id: 'existing-extraction', organisation_id: 'org-1', referral_id: 'ref-1',
      document_id: 'doc-1', extracted_text: letter, created_at: deps.now(),
    });
    await review.retryExtraction(user('coord-1', 'coordinator'), 'ref-1', 'doc-1');
    await processReferralExtractionJob(job, { ...deps, extractText: async () => { assert.fail('Extraction already exists'); } });
    assert.equal(db.rows('referral_documents')[0].processing_status, 'completed');
    assert.equal(db.rows('referral_extractions').length, 1);
    assert.equal(db.rows('referral_extractions')[0].id, 'existing-extraction');
  });

  it('terminally fails an expired claim when its crash used the last attempt', async () => {
    const { db, deps } = setup('processing');
    db.rows('referral_documents')[0].processing_attempts = 3;
    db.rows('referral_documents')[0].processing_expires_at = new Date(deps.now().getTime() - 1);
    await processReferralExtractionJob(job, deps);
    assert.equal(db.rows('referral_documents')[0].processing_status, 'failed');
    assert.equal(db.rows('referral_extractions').length, 0);
  });

  it('times out a stalled attempt and keeps confirmed referral fields untouched', async () => {
    const { db, deps } = setup();
    await assert.rejects(processReferralExtractionJob(job, {
      ...deps, timeoutMs: 5, extractText: () => new Promise(() => {}),
    }), { message: 'PDF extraction failed' });
    assert.equal(db.rows('referral_documents')[0].processing_status, 'pending');
    Object.assign(db.rows('referrals')[0], { version: 2, urgency: 'urgent', letter_date: null, specialty: null });
    await processReferralExtractionJob(job, deps);
    assert.equal(db.rows('referrals')[0].urgency, 'urgent');
    assert.equal(db.rows('referrals')[0].specialty, null);
    assert.equal(db.rows('referrals')[0].version, 2);
  });
});

describe('extraction recovery sweeps', () => {
  it('recovers pending and expired processing only once across concurrent sweepers', async () => {
    const { db, deps } = setup();
    const pending = db.rows('referral_documents')[0];
    db.rows('referral_documents').push(
      { ...pending, id: 'expired', processing_status: 'processing', processing_expires_at: new Date(deps.now().getTime() - 1) },
      { ...pending, id: 'active', processing_status: 'processing', processing_expires_at: new Date(deps.now().getTime() + 1) },
      { ...pending, id: 'complete', processing_status: 'completed' },
    );
    const enqueued: string[] = [];
    const queue = {
      enqueue: async (data: ReferralExtractionJobData) => { enqueued.push(data.documentId); },
      close: async () => {},
    };
    const sweep = () => recoverStalePendingDocuments(db.db, queue, assert.fail, deps.now());
    await Promise.all([sweep(), sweep()]);
    assert.deepEqual(enqueued.sort(), ['doc-1', 'expired']);
  });

  it('continues after an enqueue error and retries the missed dispatch after the recovery claim expires', async () => {
    const { db, deps, advance } = setup();
    db.rows('referral_documents').push({ ...db.rows('referral_documents')[0], id: 'doc-2' });
    const enqueued: string[] = [];
    const failed: string[] = [];
    const queue = {
      enqueue: async (data: ReferralExtractionJobData) => {
        if (data.documentId === 'doc-1' && failed.length === 0) throw new Error('Queue unavailable');
        enqueued.push(data.documentId);
      },
      close: async () => {},
    };
    const sweep = () => recoverStalePendingDocuments(db.db, queue, (id) => failed.push(id), deps.now());
    await sweep();
    assert.deepEqual(failed, ['doc-1']);
    assert.deepEqual(enqueued, ['doc-2']);
    advance(100_000);
    await sweep();
    assert.ok(enqueued.includes('doc-1'));
  });
});
it('requires confirmation after extraction prefill and patient linking before auto-rejecting', async () => {
  const { db, deps, review } = setup();
  Object.assign(db.rows('referrals')[0], {
    patient_id: null, urgency: null, specialty: null, urgency_confirmed: false, specialty_confirmed: false,
  });
  db.rows('organisations').push({ id: 'org-1' });
  db.rows('patients').push({ id: 'patient-1', organisation_id: 'org-1', date_of_birth: '2000-03-20', full_name: 'Example Person' });
  const coordinator = user('coord', 'coordinator');
  const rules = new TriageRuleService(db.db, deps.auditService);
  const triage = new TriageService(db.db, rules, deps.auditService);
  await rules.createRule(user('admin', 'admin'), {
    name: 'Auto reject', outcomeType: 'auto_reject', rejectionReason: 'Outside service',
    conditions: [{ field: 'specialty', operator: 'equals', value: 'dermatology' }],
  });
  await processReferralExtractionJob(job, deps);
  assert.equal(db.rows('referrals')[0].specialty, 'dermatology');
  await review.confirmPatient(coordinator, 'ref-1', { expectedVersion: 2, patientId: 'patient-1' });
  await assert.rejects(triage.submitForTriage(coordinator, 'ref-1', {
    expectedVersion: 3, expectedSubmissionRound: 0,
  }), { statusCode: 400 });
  assert.equal(db.rows('referral_submission_rounds').length, 0);
  await review.updateReferralFields(coordinator, 'ref-1', {
    expectedVersion: 3, urgency: 'routine', specialty: 'dermatology',
  });
  const submitted = await triage.submitForTriage(coordinator, 'ref-1', { expectedVersion: 4, expectedSubmissionRound: 0 });
  assert.equal(submitted.status, 'rejected');
});

it('requests parser cancellation and ignores a late result after timeout', async () => {
  const { db, deps } = setup();
  const held = deferred();
  let signal: AbortSignal | undefined;
  await assert.rejects(processReferralExtractionJob(job, {
    ...deps, timeoutMs: 5, extractText: (_buffer, attemptSignal) => {
      signal = attemptSignal;
      return held.promise;
    },
  }), { message: 'PDF extraction failed' });
  assert.equal(signal?.aborted, true);
  held.resolve(letter);
  assert.equal(db.rows('referral_extractions').length, 0);
});
