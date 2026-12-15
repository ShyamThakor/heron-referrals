import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import express, { type RequestHandler } from 'express';
import { handleApiError } from '../../src/api/error-handler.js';
import { KyselyPatientMatchingRepository, PatientMatchingService } from '../../src/patients/matching.js';
import { BookingService } from '../../src/referrals/booking.js';
import { ReferralListService } from '../../src/referrals/list-service.js';
import { ReferralReviewService } from '../../src/referrals/review-service.js';
import { createReferralRouter } from '../../src/referrals/routes.js';
import type { ReferralUploadService } from '../../src/referrals/upload-service.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { createTriageRouter, registerReferralTriageRoutes } from '../../src/triage/triage-routes.js';
import { TriageService } from '../../src/triage/triage-service.js';
import { auditFor, referral, TestDatabase, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';
import { createListDatabase } from '../helpers/list-database.js';

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const admin = user(id(90), 'admin');
const coordinator = user(id(91), 'coordinator');
const clinician = user(id(92), 'clinician');
const former = user(id(93), 'clinician');
const inactive = user(id(94), 'clinician');
const foreign = user(id(95), 'admin', 'org-2');
const NOW = '2026-01-07T12:00:00.000Z';
const BEFORE = '2026-01-06T12:00:00.000Z';
const AFTER = '2026-01-08T12:00:00.000Z';
const SECRET = 'synthetic-list-test-key-for-only-this-suite';
const named = (...actors: (typeof admin)[]) => JSON.stringify(actors.map((actor) => actor.userId));

function setup(t: TestContext) {
  const { db, sqlite, queries } = createListDatabase();
  t.after(() => db.destroy());
  const insertUser = sqlite.prepare('insert into users values (?, ?, ?, ?)');
  for (const actor of [admin, coordinator, clinician, former, inactive, foreign]) {
    insertUser.run(actor.userId, actor.organisationId, actor.role, actor === inactive ? 0 : 1);
  }
  const insertPatient = sqlite.prepare('insert into patients values (?, ?, ?)');
  insertPatient.run(id(80), 'org-1', 'Synthetic patient');
  insertPatient.run(id(80), 'org-2', 'Other organisation patient');
  insertPatient.run(id(81), 'org-2', 'Foreign only');
  const columns = [
    'id', 'organisation_id', 'patient_id', 'status', 'submitted_by_user_id', 'submission_round', 'eligible_group',
    'eligible_user_ids_json', 'specialty', 'urgency', 'urgency_confirmed', 'received_at', 'updated_at', 'urgent_deadline_at',
    'booked_at', 'appointment_at', 'on_hold_comment',
  ];
  const insert = sqlite.prepare(`insert into referrals values (${columns.map(() => '?').join(', ')})`);
  function add(number: number, patch: Record<string, string | number | null> = {}) {
    const values: Record<string, string | number | null> = {
      id: id(number), organisation_id: 'org-1', patient_id: id(80), status: 'awaiting_triage',
      submitted_by_user_id: coordinator.userId, submission_round: 2, eligible_group: 'all_clinicians',
      eligible_user_ids_json: null, specialty: 'cardiology', urgency: 'urgent', urgency_confirmed: 1,
      received_at: BEFORE, updated_at: NOW, urgent_deadline_at: BEFORE, booked_at: null, appointment_at: null,
      on_hold_comment: 'Clinical content excluded', ...patch,
    };
    insert.run(...columns.map((column) => values[column]));
  }
  const insertDecision = sqlite.prepare('insert into triage_decisions values (?, ?, ?, ?, ?, ?)');
  const decide = (number: number, actor = clinician, round = 1, tenant = 'org-1') => {
    insertDecision.run(id(1000 + number + round), tenant, id(number), actor.userId, round, 'Private decision comment');
  };

  const booking = new BookingService(db, auditFor(new TestDatabase()), () => new Date(NOW));
  const app = express();
  const authenticate: RequestHandler = (req, res, next) => {
    const actor = [admin, coordinator, clinician, former, foreign].find((a) => a.userId === req.header('x-test-user'));
    if (!actor) { res.status(401).json({ error: 'Authentication required' }); return; }
    req.auth = actor;
    next();
  };
  const listService = new ReferralListService(db, SECRET, () => new Date(NOW));
  app.use('/referrals', createReferralRouter({ authenticate, bookingService: booking, listService,
    uploadService: {} as ReferralUploadService }));
  app.use(handleApiError);
  const http = httpFor(app);
  const request = (query = '', actor = coordinator) =>
    http('/referrals' + query, { headers: { 'x-test-user': actor.userId } });
  async function list(query = '', actor = coordinator) {
    const response = await request(query, actor);
    assert.equal(response.status, 200);
    return response.json() as Promise<{ referrals: { id: string; overdue: boolean; patient: { fullName: string } | null }[];
      nextCursor: string | null }>;
  }
  return { add, decide, list, request, http, queries, sqlite };
}

const ids = (page: { referrals: { id: string }[] }) => page.referrals.map((row) => row.id);

it('enforces staff roles and tenant isolation, joins only tenant patients, and projects the approved fields', async (t) => {
  const { add, decide, list, http, queries } = setup(t);
  add(1);
  add(2, { status: 'received', patient_id: id(81) });
  add(3, { organisation_id: 'org-2' });
  decide(2, clinician, 1, 'org-2');
  assert.equal((await http('/referrals', { headers: { 'x-api-key': 'fake' } })).status, 401);
  for (const actor of [coordinator, admin]) {
    const result = await list('', actor);
    assert.deepEqual(ids(result), [id(2), id(1)]);
    assert.equal(result.nextCursor, null);
    assert.equal(result.referrals[0].patient, null);
    assert.deepEqual(result.referrals[1], {
      id: id(1), status: 'awaiting_triage', patient: { fullName: 'Synthetic patient' },
      specialty: 'cardiology', urgency: 'urgent', urgencyConfirmed: true, receivedAt: BEFORE, updatedAt: NOW,
      urgentDeadlineAt: BEFORE, bookedAt: null, appointmentAt: null, overdue: true,
    });
  }
  assert.deepEqual(ids(await list('', clinician)), [id(1)]);
  assert.deepEqual(ids(await list('', foreign)), [id(3)]);
  assert.equal(queries.length, 4, 'each list request executes exactly one query');
  assert.match(queries[0], /from \(select .* from `referrals` .*limit \?\) as `page` left join `patients`/);
});

it('preserves current and prior clinician visibility after reassignment and excludes the submitter', async (t) => {
  const { add, decide, list, sqlite } = setup(t);
  add(1);
  add(2, { eligible_group: 'all_admins' });
  add(3, { eligible_group: 'named_users', eligible_user_ids_json: named(clinician) });
  add(4, { eligible_group: 'named_users', eligible_user_ids_json: named(former) });
  add(5, { submitted_by_user_id: clinician.userId });
  add(6, { status: 'booked' });
  decide(6);
  add(7, { eligible_group: 'named_users', eligible_user_ids_json: named(former) });
  decide(7);
  add(8, { eligible_group: 'named_users', eligible_user_ids_json: JSON.stringify(named(clinician)) });
  add(9, { eligible_group: 'named_users', eligible_user_ids_json: JSON.stringify([[clinician.userId]]) });
  add(10, { eligible_group: 'named_users', eligible_user_ids_json: JSON.stringify('not a JSON array') });
  add(11, { eligible_group: 'named_users', eligible_user_ids_json: named(clinician) });
  decide(11, clinician, 1);
  decide(11, clinician, 2);
  assert.deepEqual(ids(await list('', clinician)), [11, 8, 7, 6, 3, 1].map(id));
  assert.deepEqual(ids(await list(`?clinicianId=${clinician.userId}`)), [8, 3, 1].map(id));
  assert.deepEqual(ids(await list(`?clinicianId=${clinician.userId}&clinicianScope=participated`)), [11, 7, 6].map(id));
  assert.deepEqual(ids(await list(`?clinicianId=${admin.userId}`)), [id(2)]);
  assert.deepEqual(ids(await list(`?clinicianId=${inactive.userId}`)), []);
  assert.deepEqual(ids(await list(`?clinicianId=${foreign.userId}`)), []);
  assert.deepEqual(ids(await list(`?clinicianId=${id(99)}&clinicianScope=participated`)), []);
  assert.deepEqual(ids(await list(`?clinicianId=${former.userId}`, clinician)), [7, 1].map(id));

  sqlite.prepare('update referrals set eligible_user_ids_json = ? where id in (?, ?)').run(named(former), id(3), id(11));
  assert.deepEqual(ids(await list('', clinician)), [11, 8, 7, 6, 1].map(id));
  assert.deepEqual(ids(await list(`?clinicianId=${former.userId}`)), [11, 7, 5, 4, 3, 1].map(id));
  assert.deepEqual(ids(await list(`?clinicianId=${clinician.userId}&status=booked&clinicianScope=participated`)), [id(6)]);
});

it('applies all filters cumulatively and uses inclusive/exclusive receipt bounds', async (t) => {
  const { add, list } = setup(t);
  add(1);
  add(2, { specialty: 'dermatology' });
  add(3, { urgency: 'routine' });
  add(4, { status: 'triaged' });
  add(5, { received_at: NOW });
  add(6, { received_at: '2026-01-06T11:59:59.999Z' });
  add(7, { eligible_group: 'named_users', eligible_user_ids_json: named(former) });
  add(8, { specialty: null });
  assert.deepEqual(ids(await list('?specialty=cardiology')), [5, 7, 4, 3, 1, 6].map(id));
  assert.deepEqual(ids(await list('?urgency=routine')), [id(3)]);
  assert.deepEqual(ids(await list('?status=triaged')), [id(4)]);
  const combined = new URLSearchParams({
    status: 'awaiting_triage', specialty: 'cardiology', urgency: 'urgent', clinicianId: clinician.userId,
    receivedFrom: '2026-01-06T07:00:00-05:00', receivedTo: NOW,
  });
  assert.deepEqual(ids(await list('?' + combined)), [id(1)]);
  assert.deepEqual(ids(await list('?receivedFrom=' + NOW)), [id(5)]);
  assert.deepEqual(ids(await list('?receivedTo=' + BEFORE)), [id(6)]);
  assert.deepEqual(await list('?status=seen'), { referrals: [], nextCursor: null });
  assert.equal((await list('?status=%20&specialty=&urgency=&clinicianId=&receivedFrom=&receivedTo=')).referrals.length, 8);
});

it('uses stable keyset ordering for both timestamp sorts and directions, including identical timestamps', async (t) => {
  const { add, list } = setup(t);
  add(1, { received_at: BEFORE, updated_at: AFTER });
  add(2, { received_at: NOW, updated_at: BEFORE });
  add(3, { received_at: BEFORE, updated_at: AFTER });
  for (const [sort, ascending] of [['receivedAt', [1, 3, 2]], ['updatedAt', [2, 1, 3]]] as const) {
    for (const direction of ['asc', 'desc'] as const) {
      const query = `?limit=1&sort=${sort}&direction=${direction}`;
      const first = await list(query);
      assert.ok(first.nextCursor);
      const second = await list(query + '&cursor=' + first.nextCursor);
      assert.ok(second.nextCursor);
      const third = await list(query + '&cursor=' + second.nextCursor);
      assert.equal(third.nextCursor, null);
      assert.deepEqual([...ids(first), ...ids(second), ...ids(third)],
        (direction === 'asc' ? ascending : [...ascending].reverse()).map(id));
    }
  }
  assert.deepEqual(ids(await list()), [2, 3, 1].map(id));
});

it('caps pages and rejects invalid cursor scope or tampering, while allowing equivalent normalized filters', async (t) => {
  const { add, list, request } = setup(t);
  for (let i = 1; i <= 105; i++) add(i);
  const first = await list('?urgency=%20urgent&receivedFrom=' + BEFORE);
  assert.equal(first.referrals.length, 25);
  assert.ok(first.nextCursor);
  const cursor = first.nextCursor;
  assert.equal((await list('?urgency=urgent&receivedFrom=2026-01-06T12:00Z&limit=100&cursor=' + cursor)).referrals.length, 80);
  const original = '?urgency=urgent&receivedFrom=' + BEFORE + '&cursor=';
  const tampered = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1);
  for (const [query, actor] of [
    [original + tampered, coordinator], [original + cursor, admin], [original + cursor, foreign],
    ['?urgency=routine&receivedFrom=' + BEFORE + '&cursor=' + cursor, coordinator],
    [original + cursor + '&direction=asc', coordinator], [original + cursor + '&sort=updatedAt', coordinator],
    ['?cursor=', coordinator], ['?cursor=not-a-token', coordinator],
  ] as const) {
    const response = await request(query, actor);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVALID_CURSOR');
  }
  assert.equal((await list('?limit=100')).referrals.length, 100);
});

it('rejects invalid enums, UUIDs, dates, repeated and unknown parameters', async (t) => {
  const { request, queries } = setup(t);
  for (const input of [
    'status=unknown', 'specialty=unrecognized', 'urgency=high', 'clinicianId=123', 'clinicianScope=current',
    `clinicianId=${clinician.userId}&clinicianScope=other`, 'receivedFrom=2026-01-06', 'receivedTo=2026-02-30T10:00:00Z',
    'receivedFrom=2026-01-06T10:00:00', `receivedFrom=${NOW}&receivedTo=${NOW}`, `receivedFrom=${NOW}&receivedTo=${BEFORE}`,
    'status=&status=triaged', 'limit=25&limit=26', 'status[]=booked', 'unknown=true',
    'sort=', 'direction=', 'sort=status', 'direction=sideways', 'limit=', 'limit=0', 'limit=101', 'limit=2.5',
  ]) {
    assert.equal((await request('?' + input)).status, 400, input);
  }
  assert.equal(queries.length, 0);
});

it('marks overdue only strictly after the deadline for an unbooked active referral', async (t) => {
  const { add, list } = setup(t);
  add(1);
  add(2, { urgent_deadline_at: NOW });
  add(3, { urgent_deadline_at: AFTER });
  add(4, { status: 'rejected' });
  add(5, { status: 'booked', booked_at: NOW });
  add(6, { urgency: 'routine', urgent_deadline_at: null });
  add(7, { booked_at: NOW, appointment_at: AFTER });
  assert.deepEqual((await list()).referrals.map((row) => row.overdue), [false, false, false, false, false, false, true]);
});

it('keeps overdue, waiting, detail and history routes reachable with the list registered', async () => {
  const legacy = new TestDatabase({ referrals: [referral(id(1), {
    status: 'awaiting_triage', eligible_group: 'all_clinicians', urgent_deadline_at: new Date(BEFORE),
  })] });
  const audit = auditFor(legacy);
  const auth: RequestHandler = (req, _res, next) => {
    req.auth = req.header('x-test-user') === 'clinician' ? clinician : coordinator;
    next();
  };
  const triage = new TriageService(legacy.db, new TriageRuleService(legacy.db, audit), audit);
  const review = new ReferralReviewService(legacy.db, new PatientMatchingService(new KyselyPatientMatchingRepository(legacy.db)), audit);
  const router = createReferralRouter({ authenticate: auth, reviewService: review, uploadService: {} as ReferralUploadService,
    bookingService: new BookingService(legacy.db, audit, () => new Date(NOW)),
    listService: new ReferralListService(legacy.db, SECRET) });
  registerReferralTriageRoutes(router, { authenticate: auth, triageService: triage });
  const app = express();
  app.use('/referrals', router);
  app.use('/triage', createTriageRouter({ authenticate: auth, triageService: triage }));
  const request = httpFor(app);
  for (const [path, actor] of [
    ['/referrals/overdue', 'coordinator'], [`/referrals/${id(1)}`, 'clinician'],
    [`/referrals/${id(1)}/submission-rounds`, 'coordinator'], ['/triage/waiting', 'clinician'],
  ]) {
    assert.equal((await request(path, { headers: { 'x-test-user': actor } })).status, 200, path);
  }
});
