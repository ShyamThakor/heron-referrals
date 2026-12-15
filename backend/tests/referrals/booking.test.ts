import assert from 'node:assert/strict';
import { it } from 'node:test';
import express, { type RequestHandler } from 'express';
import { BookingService } from '../../src/referrals/booking.js';
import { registerBookingRoutes } from '../../src/referrals/booking-routes.js';
import { ReferralReviewService } from '../../src/referrals/review-service.js';
import { KyselyPatientMatchingRepository, PatientMatchingService } from '../../src/patients/matching.js';
import { OrganisationSettingsService } from '../../src/organisations/settings.js';
import { createOrganisationSettingsRouter } from '../../src/organisations/settings-routes.js';
import { TriageRuleService } from '../../src/triage/rule-service.js';
import { TriageService } from '../../src/triage/triage-service.js';
import { TestDatabase, auditFor, referral, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const arrival = new Date('2026-01-05T09:00:00Z');
const deadline = new Date('2026-01-09T17:00:00Z');
const coordinator = user('coord-1', 'coordinator');
const admin = user('admin-1', 'admin');
const clinician = user('clin-1', 'clinician');
const foreign = user('coord-2', 'coordinator', 'org-2');

function setup(rows = [referral('r', { status: 'triaged', urgency: 'urgent', received_at: arrival, urgent_deadline_at: deadline })]) {
  const db = new TestDatabase({ organisations: [{ id: 'org-1' }, { id: 'org-2' }], referrals: rows });
  const audit = auditFor(db);
  let now = deadline;
  const settings = new OrganisationSettingsService(db.db, audit);
  const booking = new BookingService(db.db, audit, () => now);
  const review = new ReferralReviewService(db.db, new PatientMatchingService(new KyselyPatientMatchingRepository(db.db)), audit);
  const auth: RequestHandler = (req, _res, next) => {
    req.auth = [admin, coordinator, clinician, foreign].find((actor) => actor.userId === req.get('x-user'));
    next();
  };
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerBookingRoutes(router, auth, booking);
  app.use('/referrals', router);
  app.use('/organisation-settings', createOrganisationSettingsRouter(auth, settings));
  return { db, booking, review, settings, http: httpFor(app), setTime: (time: Date) => { now = time; } };
}

it('persists the deadline from receipt on confirmation, preserves it after settings changes, and clears it on correction', async () => {
  const { review, settings, db } = setup([
    referral('r', { received_at: arrival, urgency: 'urgent', urgency_confirmed: false }),
    referral('new', { received_at: arrival }), referral('routine', { received_at: arrival }),
  ]);
  assert.equal((await review.getReferralDetails(coordinator, 'r')).referral.urgentDeadlineAt, null);
  await review.updateReferralFields(coordinator, 'r', { expectedVersion: 1, urgency: 'urgent' });
  assert.deepEqual(db.rows('referrals')[0].urgent_deadline_at, deadline);
  await settings.update(admin, { timezone: 'America/New_York', urgentDeadlineBusinessHours: 2 });
  await review.updateReferralFields(coordinator, 'r', { expectedVersion: 2, urgency: 'urgent' });
  assert.deepEqual(db.rows('referrals')[0].urgent_deadline_at, deadline);
  const next = await review.updateReferralFields(coordinator, 'new', { expectedVersion: 1, urgency: 'urgent' });
  assert.equal(next.referral.urgentDeadlineAt?.toISOString(), '2026-01-05T15:00:00.000Z');
  assert.equal((await review.getReferralDetails(coordinator, 'routine')).referral.urgentDeadlineAt, null);
  await review.updateReferralFields(coordinator, 'r', { expectedVersion: 3, urgency: 'soon' });
  assert.equal(db.rows('referrals')[0].urgent_deadline_at, null);
});

it('books on the boundary, allows late rebooking and audits transaction and appointment timing independently', async () => {
  const { booking, db, setTime } = setup();
  setTime(new Date(+deadline - 1));
  const before = await booking.book(coordinator, 'r', { expectedVersion: 1, appointmentAt: '2026-01-09T17:00:00Z' });
  assert.equal(before.appointmentAfterDeadline, false);
  assert.equal(before.bookedAfterDeadline, false);
  setTime(deadline);
  const exact = await booking.book(coordinator, 'r', { expectedVersion: 2, appointmentAt: '2026-01-09T22:30:00+05:30' });
  assert.equal(exact.appointmentAfterDeadline, false);
  assert.equal(exact.bookedAfterDeadline, false);
  setTime(new Date(+deadline + 1));
  const late = await booking.book(admin, 'r', { expectedVersion: 3, appointmentAt: '2026-01-09T17:00:00.001Z' });
  assert.equal(late.appointmentAfterDeadline, true);
  assert.equal(late.bookedAfterDeadline, true);
  assert.equal(late.overdue, false);
  assert.deepEqual(db.rows('audit_logs').map((row) => row.action), ['referral.booked', 'referral.rebooked', 'referral.rebooked']);
  assert.deepEqual(db.rows('referrals')[0].urgent_deadline_at, deadline);
});

it('tracks overdue from the clock, filters tenant and workflow, and supports cursor pagination', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => referral(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    { status: 'triaged', urgent_deadline_at: deadline }));
  const { booking, setTime } = setup([
    ...rows, referral('foreign', { organisation_id: 'org-2', urgent_deadline_at: deadline }),
    referral('final', { status: 'rejected', urgent_deadline_at: deadline }),
    referral('booked', { status: 'booked', urgent_deadline_at: deadline }),
    referral('routine'),
  ]);
  assert.deepEqual(await booking.listOverdue('org-1'), { referrals: [], nextCursor: null });
  setTime(new Date(+deadline + 1));
  const first = await booking.listOverdue('org-1');
  assert.equal(first.referrals.length, 100);
  const next = await booking.listOverdue('org-1', first.nextCursor);
  assert.deepEqual(next.referrals.map((value) => value.id), [rows[100].id]);
  assert.equal(next.nextCursor, null);
  assert.deepEqual((await booking.listOverdue('org-2')).referrals.map((value) => value.id), ['foreign']);
});

it('serializes competing bookings and refuses stale updates, invalid time input and invalid transitions', async () => {
  const { booking, db } = setup([referral('r', { status: 'triaged' }), referral('waiting')]);
  const attempts = await Promise.allSettled(['2026-01-10T09:00:00Z', '2026-01-10T10:00:00Z']
    .map((appointmentAt) => booking.book(coordinator, 'r', { expectedVersion: 1, appointmentAt })));
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1);
  const rejected = attempts.find((x) => x.status === 'rejected');
  assert.equal(rejected?.reason.statusCode, 409);
  assert.equal(db.rows('audit_logs').length, 1);
  assert.equal(db.rows('referrals')[0].version, 2);
  assert.equal(db.rows('referrals')[0].urgent_deadline_at, null);
  const valid = { expectedVersion: 1, appointmentAt: '2026-01-10T09:00:00Z' };
  await assert.rejects(booking.book(coordinator, 'waiting', valid), { statusCode: 409 });
  await assert.rejects(booking.book(foreign, 'r', valid), { statusCode: 404 });
  for (const appointmentAt of ['2026-01-10T09:00', '2026-02-30T09:00:00Z', '2026-01-10T09:00:60Z']) {
    await assert.rejects(booking.book(coordinator, 'r', { expectedVersion: 2, appointmentAt }), { statusCode: 400 });
  }
});

it('requires the post-triage version when a booking races the final vote', async () => {
  const { booking, db } = setup([referral('r', {
    status: 'awaiting_triage', submission_round: 1, eligible_group: 'all_clinicians', required_acceptances: 1,
  })]);
  const audit = auditFor(db);
  const triage = new TriageService(db.db, new TriageRuleService(db.db, audit), audit);
  const appointmentAt = '2026-01-10T09:00:00Z';
  const results = await Promise.allSettled([
    triage.recordDecision(clinician, 'r', { decision: 'accept', submissionRound: 1 }),
    booking.book(coordinator, 'r', { expectedVersion: 1, appointmentAt }),
  ]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  if (results[1].status === 'rejected') assert.equal(results[1].reason.statusCode, 409);
  assert.equal(db.rows('referrals')[0].status, 'triaged');
  assert.equal(db.rows('triage_decisions').length, 1);
  assert.equal((await booking.book(coordinator, 'r', { expectedVersion: 2, appointmentAt })).status, 'booked');
});

it('enforces booking and settings roles and exposes safe validation errors over HTTP', async () => {
  const { http } = setup();
  const call = (url: string, actor: typeof admin, method = 'GET', body?: object) => http(url, {
    method, headers: { 'x-user': actor.userId, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  assert.equal((await call('/referrals/overdue', clinician)).status, 403);
  assert.equal((await call('/referrals/overdue?cursor=!', coordinator)).status, 400);
  const body = { expectedVersion: 1, appointmentAt: '2026-01-09T17:00:00Z' };
  assert.equal((await call('/referrals/r/book', clinician, 'POST', body)).status, 403);
  assert.equal((await call('/referrals/r/book', foreign, 'POST', body)).status, 404);
  assert.equal((await call('/referrals/r/book', coordinator, 'POST', body)).status, 200);
  assert.equal((await call('/organisation-settings', coordinator)).status, 403);
  assert.deepEqual(await (await call('/organisation-settings', admin)).json(), {
    settings: { timezone: 'UTC', urgentDeadlineBusinessHours: 48 },
  });
  assert.equal((await call('/organisation-settings', admin, 'PATCH', { timezone: 'nowhere', urgentDeadlineBusinessHours: 0 })).status, 400);
  assert.equal((await call('/organisation-settings', admin, 'PATCH', { timezone: 'Asia/Kolkata' })).status, 200);
  assert.equal((await call('/organisation-settings', admin, 'PATCH', { urgentDeadlineBusinessHours: 5 })).status, 200);
  assert.deepEqual(await (await call('/organisation-settings', admin)).json(), {
    settings: { timezone: 'Asia/Kolkata', urgentDeadlineBusinessHours: 5 },
  });
});

it('returns only the configured timezone to authenticated staff in their own organisation', async () => {
  const { db, http } = setup();
  const rows = db.rows('organisation_settings');
  rows.push(
    { organisation_id: 'org-1', timezone: 'Europe/London', urgent_deadline_business_hours: 12 },
    { organisation_id: 'org-2', timezone: 'Asia/Kolkata', urgent_deadline_business_hours: 24 },
  );
  const endpoint = '/organisation-settings/timezone';
  assert.equal((await http(endpoint)).status, 401);
  for (const actor of [admin, coordinator, clinician, foreign]) {
    const otherOrganisation = actor === foreign ? 'org-1' : 'org-2';
    const response = await http(`${endpoint}?organisationId=${otherOrganisation}`, {
      headers: { 'x-user': actor.userId },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { timezone: actor === foreign ? 'Asia/Kolkata' : 'Europe/London' });
  }
  for (const actor of [coordinator, clinician]) {
    assert.equal((await http('/organisation-settings', { headers: { 'x-user': actor.userId } })).status, 403);
  }

  rows[0].timezone = 'Invalid/Zone';
  const options = { headers: { 'x-user': coordinator.userId } };
  for (const state of ['invalid', 'missing']) {
    if (state === 'missing') rows.shift();
    const response = await http(endpoint, options);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'Organisation timezone is unavailable' });
  }
});
