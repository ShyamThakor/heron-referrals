import { registerAttendanceRoute } from '../../src/referrals/attendance-routes.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import express, { type RequestHandler } from 'express';
import { handleApiError } from '../../src/api/error-handler.js';
import { KyselyPatientMatchingRepository, PatientMatchingService } from '../../src/patients/matching.js';
import { ReferralReviewService } from '../../src/referrals/review-service.js';
import { createReferralRouter } from '../../src/referrals/routes.js';
import type { ReferralUploadService } from '../../src/referrals/upload-service.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { registerReferralTriageRoutes } from '../../src/triage/triage-routes.js';
import { TriageService } from '../../src/triage/triage-service.js';
import { auditFor, referral, TestDatabase, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const documentReferral = '00000000-0000-4000-8000-000000000010';
const documentId = '00000000-0000-4000-8000-000000000011';
const pdf = Buffer.from('%PDF-1.4\n%%EOF');
const clinicalNote = 'Private clinical assessment';
const actors = [
  user('assigned', 'clinician'), user('unassigned', 'clinician'), user('admin', 'admin'),
  user('coordinator', 'coordinator'), user('foreign', 'admin', 'org-2'),
  user('disabled', 'clinician'), user('foreign-reviewer', 'clinician', 'org-2'),
];

function setup() {
  const db = new TestDatabase({
    referrals: [
      referral('ref-1', { status: 'awaiting_triage', submission_round: 2, submitted_by_user_id: 'coordinator',
        eligible_group: 'named_users', eligible_user_ids_json: JSON.stringify(['assigned']) }),
      ...['accept', 'reject', 'on_hold'].map((action) => referral('admin-' + action, {
        status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: 'coordinator', eligible_group: 'all_admins',
      })),
      referral('admin-own', { status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: 'admin',
        eligible_group: 'all_admins' }),
      referral('booked', { status: 'booked', version: 5 }),
      referral('own', { status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: 'assigned',
        eligible_group: 'all_clinicians' }),
      referral('ref-2', { status: 'on_hold', submission_round: 1, patient_id: null }),
      referral(documentReferral, { status: 'awaiting_triage', submission_round: 1, submitted_by_user_id: 'coordinator',
        eligible_group: 'named_users', eligible_user_ids_json: ['assigned'], deciding_rule_name: 'Original rule', patient_id: 'patient-1' }),
    ],
    users: actors.map((actor) => ({
      id: actor.userId, organisation_id: actor.organisationId, role: actor.role,
      is_active: actor.userId !== 'disabled', name: actor.userId === 'assigned' ? 'Assigned reviewer' : actor.userId,
      email: `${actor.userId}@example.test`,
    })),
    patients: [{ id: 'patient-1', organisation_id: 'org-1', full_name: 'Fixture Patient', date_of_birth: '1990-12-15', clinic_mrn: 'MRN-001' }],
    referral_documents: [{ id: documentId, organisation_id: 'org-1', referral_id: documentReferral,
      original_filename: 'letter.pdf', mime_type: 'application/pdf', storage_key: 'internal-key', processing_status: 'completed' }],
    referral_extractions: [{ id: 'extraction-1', organisation_id: 'org-1', referral_id: documentReferral,
      document_id: documentId, patient_name: 'Extracted Patient', patient_name_confidence: '0.95' }],
    triage_notes: [{
      id: 'note-1', organisation_id: 'org-1', referral_id: 'ref-1', author_user_id: 'assigned', note_text: clinicalNote,
    }],
    triage_decisions: [{
      id: 'booked-acceptance', organisation_id: 'org-1', referral_id: 'booked', decided_by_user_id: 'assigned',
      decision: 'accept', submission_round: 1, decided_at: new Date(),
    }, {
      id: 'previous-1', organisation_id: 'org-1', referral_id: 'ref-2', decided_by_user_id: 'assigned',
      decision: 'on_hold', submission_round: 1, comment: 'Add information', decided_at: new Date(),
    }],
  });

  const audit = auditFor(db);
  const review = new ReferralReviewService(db.db, new PatientMatchingService(new KyselyPatientMatchingRepository(db.db)), audit);
  const triage = new TriageService(db.db, new TriageRuleService(db.db, audit), audit);
  const authenticate: RequestHandler = (request, response, next) => {
    const auth = actors.find((actor) => request.header('authorization') === `Bearer ${actor.userId}`);
    if (!auth) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }
    request.auth = auth;
    next();
  };

  const app = express();
  app.use(express.json());
  const keys: string[] = [];
  const router = createReferralRouter({
    authenticate, reviewService: review, uploadService: {} as ReferralUploadService,
    documentStorage: { async getObject(key) { keys.push(key); return pdf; } },
  });
  registerReferralTriageRoutes(router, { authenticate, triageService: triage });
  registerAttendanceRoute(router, authenticate, db.db, audit);
  app.use('/referrals', router);
  app.use(handleApiError);
  return { db, keys, request: httpFor(app) };
}

function asUser(id: string, body?: Record<string, unknown>): RequestInit {
  return body ? {
    method: 'POST',
    headers: { authorization: `Bearer ${id}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  } : { headers: { authorization: `Bearer ${id}` } };
}

describe('referral-level HTTP access', () => {
  it('denies an unassigned clinician access to detail, history, triage and another clinician’s notes', async () => {
    const { db, request } = setup();
    for (const path of ['', '/submission-rounds', '/triage-notes']) {
      assert.equal((await request(`/referrals/ref-1${path}`, asUser('unassigned'))).status, 403);
    }
    assert.equal((await request('/referrals/ref-1/triage',
      asUser('unassigned', { decision: 'accept', submissionRound: 2, expectedVersion: 1 }))).status, 403);
    assert.equal((await request('/referrals/ref-1/triage-notes', asUser('unassigned', { noteText: 'No access' }))).status, 403);
    assert.equal(db.rows('audit_logs').length, 0);
  });

  it('authorizes assigned and past clinicians and preserves Admin note access and view auditing', async () => {
    const { db, request } = setup();
    assert.equal((await request('/referrals/ref-2', asUser('assigned'))).status, 200);
    const notes = await request('/referrals/ref-1/triage-notes', asUser('assigned'));
    assert.equal(notes.status, 200);
    assert.match(await notes.text(), /Private clinical assessment/);
    assert.equal((await request('/referrals/ref-1/triage-notes', asUser('admin', { noteText: 'Admin note' }))).status, 201);
    assert.equal((await request('/referrals/ref-1/triage-notes', asUser('admin'))).status, 200);
    assert.deepEqual(db.rows('audit_logs').filter((row) => row.action === 'triage_notes.viewed').map((row) => row.actor_user_id),
      ['assigned', 'admin']);
  });

  it('denies Coordinator and API-key-only note access and isolates other organisations', async () => {
    const { request } = setup();
    const ordinary = await request('/referrals/ref-1', asUser('coordinator'));
    assert.equal(ordinary.status, 200);
    assert.doesNotMatch(await ordinary.text(), /Private clinical assessment|noteText/);
    const history = await request('/referrals/ref-1/submission-rounds', asUser('coordinator'));
    assert.equal(history.status, 200);
    assert.doesNotMatch(await history.text(), /Private clinical assessment|noteText/);
    assert.equal((await request('/referrals/ref-1/triage-notes', asUser('coordinator'))).status, 403);
    assert.equal((await request('/referrals/ref-1/triage-notes', asUser('coordinator', { noteText: 'Denied' }))).status, 403);
    assert.equal((await request('/referrals/ref-1/triage-notes', { headers: { 'x-api-key': 'partner-test-key' } })).status, 401);
    assert.equal((await request('/referrals/ref-1/triage-notes', asUser('foreign'))).status, 404);
    assert.equal((await request('/referrals/ref-1/submission-rounds', asUser('foreign'))).status, 404);
  });

  it('returns HTTP 409 when a Coordinator patches an out-of-date referral version', async () => {
    const { request } = setup();
    const payload = asUser('coordinator', { expectedVersion: 1, referringPractice: 'Updated' });
    assert.equal((await request('/referrals/ref-2', { ...payload, method: 'PATCH' })).status, 200);
    assert.equal((await request('/referrals/ref-2', { ...payload, method: 'PATCH' })).status, 409);
  });

  it('returns HTTP 409 for a stale decision and HTTP 400 when its round is missing', async () => {
    const { request } = setup();
    assert.equal((await request('/referrals/ref-1/triage',
      asUser('assigned', { decision: 'accept', submissionRound: 1, expectedVersion: 1 }))).status, 409);
    assert.equal((await request('/referrals/ref-1/triage', asUser('assigned', { decision: 'accept' }))).status, 400);
  });
});

it('checks reassignment before reading details or private notes queued behind the writer', async () => {
  const { db, request } = setup();
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const locked = new Promise<void>((resolve) => { entered = resolve; });
  const writer = db.db.transaction().execute(async (trx) => {
    await trx.selectFrom('referrals').select('id').where('id', '=', 'ref-1').forUpdate().execute();
    entered();
    await held;
    await trx.updateTable('referrals').set({ eligible_user_ids_json: JSON.stringify(['unassigned']) })
      .where('id', '=', 'ref-1').execute();
  });
  await locked;
  const detail = request('/referrals/ref-1', asUser('assigned'));
  const notes = request('/referrals/ref-1/triage-notes', asUser('assigned'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  await writer;
  assert.equal((await detail).status, 403);
  assert.equal((await notes).status, 403);
  assert.equal(db.rows('audit_logs').length, 0);
});

it('returns private original PDF bytes only after staff referral and document ownership checks', async () => {
  const { request, keys } = setup();
  const path = `/referrals/${documentReferral}/documents/${documentId}/file`;
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, asUser('unassigned'))).status, 403);
  assert.equal((await request(path, asUser('foreign'))).status, 404);
  assert.equal((await request(path.replace(documentId, documentReferral), asUser('admin'))).status, 404);
  assert.deepEqual(keys, []);
  for (const role of ['admin', 'coordinator', 'assigned']) {
    const file = await request(path, asUser(role));
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type') ?? '', /^application\/pdf/);
    assert.equal(file.headers.get('cache-control'), 'private, no-store');
    assert.match(file.headers.get('content-disposition') ?? '', /^attachment/);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
  }
  assert.deepEqual(keys, ['internal-key', 'internal-key', 'internal-key']);
});

it('returns detail values without exposing document storage or notes', async () => {
  const { db, request } = setup();
  const path = `/referrals/${documentReferral}`;
  const response = await request(path, asUser('coordinator'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const details = await response.json();
  assert.equal(details.patient.fullName, 'Fixture Patient');
  assert.equal(details.document.processingStatus, 'completed');
  assert.equal(details.extraction.patientNameConfidence, 0.95);
  assert.equal(details.referral.decidingRuleName, 'Original rule');
  assert.deepEqual(details.referral.reviewerNames, ['Assigned reviewer']);
  assert.doesNotMatch(JSON.stringify(details), /internal-key|noteText/);
  db.rows('referral_documents')[0].processing_status = 'failed';
  db.rows('referral_extractions').length = 0;
  const failed = await (await request(path, asUser('assigned'))).json();
  assert.equal(failed.document.processingError, 'PDF extraction failed');
  assert.equal(failed.extraction, null);
  const unlinked = await (await request('/referrals/ref-2', asUser('coordinator'))).json();
  assert.equal(unlinked.patient, null);
  assert.equal(unlinked.document, null);
});

describe('clinical writes', () => {
  for (const [decision, status] of [['accept', 'triaged'], ['reject', 'rejected'], ['on_hold', 'on_hold']] as const) {
    it(`records ${decision} once and preserves its submission round`, async () => {
      const { db, request } = setup();
      const path = '/referrals/ref-1/triage';
      const payload = asUser('assigned', { decision, expectedVersion: 1, submissionRound: 2, comment: 'Fixture reason' });
      if (decision !== 'accept') {
        assert.equal((await request(path, asUser('assigned', { decision, expectedVersion: 1, submissionRound: 2 }))).status, 400);
      }
      assert.equal((await request(path, payload)).status, 200);
      assert.equal((await request(path, payload)).status, 409);
      assert.equal(db.rows('referrals').find((row) => row.id === 'ref-1')?.status, status);
      assert.equal(db.rows('triage_decisions').filter((row) => row.referral_id === 'ref-1' && row.submission_round === 2).length, 1);
    });
  }

  it('rejects stale versions, missing versions, self-triage and another tenant', async () => {
    const { request } = setup();
    const body = { decision: 'accept', submissionRound: 2, expectedVersion: 1 };
    const post = (id: string, actor: string, data: Record<string, unknown>) =>
      request(`/referrals/${id}/triage`, asUser(actor, data));
    assert.equal((await post('ref-1', 'assigned', { ...body, expectedVersion: undefined })).status, 400);
    const stale = await post('ref-1', 'assigned', { ...body, expectedVersion: 99 });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'REFERRAL_VERSION_CONFLICT');
    assert.equal((await post('own', 'assigned', { ...body, submissionRound: 1 })).status, 403);
    assert.equal((await post('ref-1', 'foreign', body)).status, 404);
  });

  it('allows only the note author to edit and preserves its submission context and audit trail', async () => {
    const { db, request } = setup();
    const path = '/referrals/ref-1/triage-notes';
    const created = await request(path, asUser('assigned', { noteText: 'Original clinical detail' }));
    assert.equal(created.status, 201);
    const { note } = await created.json();
    const patch = (actor: string, expectedUpdatedAt: string) => request(`${path}/${note.id}`, {
      ...asUser(actor, { noteText: 'Updated clinical detail', expectedUpdatedAt }), method: 'PATCH',
    });
    assert.equal((await patch('coordinator', note.updatedAt)).status, 403);
    assert.equal((await patch('admin', note.updatedAt)).status, 404);
    assert.equal((await patch('foreign', note.updatedAt)).status, 404);
    assert.equal((await patch('assigned', note.updatedAt)).status, 200);
    assert.equal((await patch('assigned', note.updatedAt)).status, 409);
    const loaded = await request(path, asUser('assigned'));
    const record = (await loaded.json()).notes.find((entry: { id: string }) => entry.id === note.id);
    assert.equal(record.submissionRound, 2);
    assert.equal(record.noteText, 'Updated clinical detail');
    assert.equal(record.canEdit, true);
    const actions = db.rows('audit_logs').map((row) => row.action);
    assert.ok(actions.includes('triage_note.updated'));
    assert.ok(actions.includes('triage_notes.viewed'));
  });

  it('records versioned staff attendance once, with the staff actor, and rejects invalid access', async () => {
    const { db, request } = setup();
    const post = (actor: string, expectedVersion: number, appointmentReference: string, id = 'booked') =>
      request(`/referrals/${id}/seen`, asUser(actor, { expectedVersion, appointmentReference }));
    assert.equal((await post('coordinator', 5, 'reference')).status, 403);
    assert.equal((await post('unassigned', 5, 'reference')).status, 404);
    assert.equal((await post('foreign', 5, 'reference')).status, 404);
    assert.equal((await post('assigned', 5, ' ')).status, 400);
    assert.equal((await post('assigned', 5, 'x'.repeat(256))).status, 400);
    assert.equal((await post('assigned', 4, 'reference')).status, 409);
    assert.equal((await post('admin', 1, 'reference', 'ref-1')).status, 409);
    const result = await post('assigned', 5, ' reference ');
    assert.equal(result.status, 200);
    const { referral: update } = await result.json();
    assert.equal(update.status, 'seen');
    assert.equal(update.appointmentReference, 'reference');
    assert.equal(update.version, 6);
    assert.equal((await post('assigned', 5, 'duplicate')).status, 409);
    assert.equal((await post('assigned', 6, 'duplicate')).status, 409);
    const attendance = db.rows('audit_logs').filter((row) => row.action === 'referral.seen');
    assert.equal(attendance.length, 1);
    assert.equal(attendance[0].actor_user_id, 'assigned');
  });
});

describe('Admin assignment and triage', () => {
  const path = '/referrals/ref-1';
  const precondition = { expectedVersion: 1, expectedSubmissionRound: 2 };
  it('changes reviewer access and records the previous and new assignments in the audit and detail', async () => {
    const { db, request } = setup();
    const options = await request(path + '/reassignment-options', asUser('admin'));
    assert.equal(options.status, 200);
    const choices = await options.json();
    assert.equal(choices.remainingVotes, 1);
    assert.deepEqual(choices.candidates.map(({ id }: { id: string }) => id).sort(), ['admin', 'assigned', 'unassigned']);

    const response = await request(path + '/reassign', asUser('admin', { ...precondition, eligibleUserIds: ['unassigned'] }));
    assert.equal(response.status, 200);
    assert.equal((await request(path, asUser('assigned'))).status, 403);
    assert.equal((await request(path, asUser('unassigned'))).status, 200);
    const detail = await (await request(path, asUser('admin'))).json();
    assert.equal(detail.referral.submissionRound, 2);
    assert.equal(detail.referral.canReassign, true);
    assert.equal(detail.referral.canDecide, false);
    assert.deepEqual(detail.workflowEvents[0].assignmentChange, {
      submissionRound: 2, previous: { group: 'named_users', reviewerNames: ['Assigned reviewer'] },
      next: { group: 'named_users', reviewerNames: ['unassigned'] },
    });
    const audit = db.rows('audit_logs').find(({ action }) => action === 'referral.triage_reassigned');
    assert.equal(audit?.actor_user_id, 'admin');
    assert.deepEqual(JSON.parse(audit!.details).previousAssignment.userIds, ['assigned']);
    assert.deepEqual(JSON.parse(audit!.details).newAssignment.userIds, ['unassigned']);
  });

  it('denies non-Admin roles, other tenants, invalid reviewers, disabled reviewers and non-waiting states', async () => {
    const { request } = setup();
    for (const actor of ['coordinator', 'assigned', 'foreign']) {
      const status = actor === 'foreign' ? 404 : 403;
      assert.equal((await request(path + '/reassignment-options', asUser(actor))).status, status);
      assert.equal((await request(path + '/reassign', asUser(actor, { ...precondition, eligibleUserIds: ['unassigned'] }))).status, status);
    }
    for (const id of ['disabled', 'foreign-reviewer', 'coordinator', 'unknown']) {
      assert.equal((await request(path + '/reassign', asUser('admin', { ...precondition, eligibleUserIds: [id] }))).status, 400);
    }
    const waitingOnly = '/referrals/ref-2';
    assert.equal((await request(waitingOnly + '/reassignment-options', asUser('admin'))).status, 409);
    assert.equal((await request(waitingOnly + '/reassign', asUser('admin', {
      expectedVersion: 1, expectedSubmissionRound: 1, eligibleUserIds: ['assigned'],
    }))).status, 409);
  });

  it('serializes competing reassignment requests and accepts an existing reviewer group', async () => {
    const { db, request } = setup();
    const writes = [
      { ...precondition, eligibleGroup: 'all_admins' },
      { ...precondition, eligibleUserIds: ['unassigned'] },
    ];
    const responses = await Promise.all(writes.map((body) => request(path + '/reassign', asUser('admin', body))));
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(db.rows('audit_logs').filter(({ action }) => action === 'referral.triage_reassigned').length, 1);
    const second = await request(path + '/reassign', asUser('admin', {
      ...precondition, expectedVersion: 2, eligibleGroup: 'all_clinicians',
    }));
    assert.equal(second.status, 200);
    assert.equal(db.rows('referrals').find(({ id }) => id === 'ref-1')?.eligible_group, 'all_clinicians');
  });

  it('keeps previous votes and access while requiring enough new reviewers', async () => {
    const { db, request } = setup();
    const referral = db.rows('referrals').find(({ id }) => id === 'ref-1')!;
    referral.required_acceptances = 3;
    db.rows('triage_decisions').push({
      id: 'prior-acceptance', organisation_id: 'org-1', referral_id: 'ref-1', submission_round: 2,
      decided_by_user_id: 'assigned', decision: 'accept', decided_at: new Date(),
    });
    const send = (eligibleGroup: string, eligibleUserIds?: string[]) => request(path + '/reassign', asUser('admin', {
      ...precondition, eligibleGroup, eligibleUserIds,
    }));
    assert.equal((await send('all_admins')).status, 400);
    assert.equal((await send('named_users', ['assigned', 'unassigned'])).status, 400);
    assert.equal((await send('named_users', ['admin', 'unassigned'])).status, 200);
    const read = await request(path, asUser('assigned'));
    assert.equal(read.status, 200);
    assert.equal((await read.json()).referral.canDecide, false);
    for (const [actor, version] of [['admin', 2], ['unassigned', 3]] as const) {
      const response = await request(path + '/triage', asUser(actor, {
        decision: 'accept', submissionRound: 2, expectedVersion: version,
      }));
      assert.equal(response.status, 200);
    }
    assert.equal(db.rows('referrals').find(({ id }) => id === 'ref-1')?.status, 'triaged');
    assert.equal(db.rows('triage_decisions').filter(({ referral_id }) => referral_id === 'ref-1').length, 3);
  });

  it('allows all three Admin decisions only when eligible and excludes the submitter', async () => {
    const { request } = setup();
    const post = (id: string, decision: string, submissionRound: number) => request(`/referrals/${id}/triage`, asUser('admin', {
      decision, submissionRound, expectedVersion: 1, comment: 'Synthetic justification',
    }));
    for (const [decision, status] of [['accept', 'triaged'], ['reject', 'rejected'], ['on_hold', 'on_hold']]) {
      const response = await post('admin-' + decision, decision, 1);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, status);
    }
    assert.equal((await post('ref-1', 'accept', 2)).status, 403);
    assert.equal((await post('admin-own', 'accept', 1)).status, 403);
  });
});
