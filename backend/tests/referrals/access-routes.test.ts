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

const clinicalNote = 'Private clinical assessment';
const actors = [
  user('assigned', 'clinician'), user('unassigned', 'clinician'), user('admin', 'admin'),
  user('coordinator', 'coordinator'), user('foreign', 'admin', 'org-2'),
];

function setup() {
  const db = new TestDatabase({
    referrals: [
      referral('ref-1', { status: 'awaiting_triage', submission_round: 2, submitted_by_user_id: 'coordinator',
        eligible_group: 'named_users', eligible_user_ids_json: JSON.stringify(['assigned']) }),
      referral('ref-2', { status: 'on_hold', submission_round: 1 }),
    ],
    triage_notes: [{
      id: 'note-1', organisation_id: 'org-1', referral_id: 'ref-1', author_user_id: 'assigned', note_text: clinicalNote,
    }],
    triage_decisions: [{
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
  const router = createReferralRouter({ authenticate, reviewService: review, uploadService: {} as ReferralUploadService });
  registerReferralTriageRoutes(router, { authenticate, triageService: triage });
  app.use('/referrals', router);
  app.use(handleApiError);
  return { db, request: httpFor(app) };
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
      asUser('unassigned', { decision: 'accept', submissionRound: 2 }))).status, 403);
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
      asUser('assigned', { decision: 'accept', submissionRound: 1 }))).status, 409);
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
