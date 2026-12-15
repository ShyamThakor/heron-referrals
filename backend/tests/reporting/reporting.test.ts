import assert from 'node:assert/strict';
import express from 'express';
import { test } from 'node:test';
import { csvCell, CSV_HEADER } from '../../src/exports/csv.js';
import { createCsvExportRouter } from '../../src/exports/routes.js';
import { CsvExportService } from '../../src/exports/service.js';
import { createReportsRouter } from '../../src/reports/routes.js';
import { reportPeriod, summarizeReport, type ReportsService } from '../../src/reports/service.js';
import { parseReferralListQuery } from '../../src/referrals/list-query.js';
import { auditFor, TestDatabase, user } from '../helpers/database.js';
import { httpFor } from '../helpers/http.js';

const now = new Date('2026-04-11T17:00:00Z');

test('report periods preserve actual DST transitions, monthly boundaries and inclusive calendar-date windows', () => {
  const period = reportPeriod('Europe/London', now, new Date('2026-03-28T00:00Z'), new Date('2026-04-04T23:00Z'));
  assert.deepEqual(period.months.map(({ month }) => month), ['2026-03', '2026-04']);
  assert.equal(period.months[0].end.toISOString(), '2026-03-31T23:00:00.000Z');
  assert.equal(period.to.toISOString(), '2026-04-04T23:00:00.000Z');
  const defaultPeriod = reportPeriod('Asia/Kolkata', now);
  assert.equal(defaultPeriod.months.length, 12);
  assert.equal(defaultPeriod.months.at(-1)?.month, '2026-04');
  assert.equal(defaultPeriod.to.toISOString(), '2026-04-11T18:30:00.000Z');
  assert.throws(() => reportPeriod('UTC', now, now), /both/);
  assert.throws(() => reportPeriod('UTC', now, now, now), /range/);
  assert.throws(() => reportPeriod('UTC', now, new Date('2000-01-01'), now), /120/);
});

test('monthly urgent counts distinguish pending and missing attendance, booking averages are weighted', () => {
  const period = reportPeriod('UTC', now, new Date('2026-03-01'), new Date('2026-05-01'));
  const output = summarizeReport('UTC', period, [
    { month: '2026-03', specialty: 'cardiology', received: 4, urgent: 4, on_time: 1, missed: 1, unknown_timing: 1,
      booked: 1, booking_micros: 86_400_000_000 },
    { month: '2026-04', specialty: 'cardiology', received: 3, urgent: 1, on_time: 1, missed: 0, unknown_timing: 0,
      booked: 3, booking_micros: 3 * 86_400_000_000 * 3 },
    { month: '2026-04', specialty: null, received: 1, urgent: 0, on_time: 0, missed: 0, unknown_timing: 0,
      booked: 0, booking_micros: null },
  ]);
  assert.deepEqual(output.months[0], { month: '2026-03', urgentOnTime: 1, urgentMissed: 1, urgentPending: 1, urgentUnknown: 1 });
  assert.deepEqual(output.booking, [
    { specialty: 'cardiology', booked: 4, averageDays: 2.5 }, { specialty: null, booked: 0, averageDays: null },
  ]);
  assert.equal(summarizeReport('UTC', period, []).volume.length, 0);
});

test('CSV quotes record separators and neutralizes formulas including whitespace and full-width characters', () => {
  assert.equal(csvCell('Clinique, "é"\nSecond line'), '"Clinique, ""é""\nSecond line"');
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(''), '""');
  assert.equal(csvCell(new Date('2026-04-08T08:00Z')), '"2026-04-08T08:00:00.000Z"');
  for (const input of ['=SUM(A1:A3)', '+3', '-4', '@SUM(1)', '  =1', '\t42', '\r42', '\n42', '＝1', '\u200B@SUM(1)']) {
    assert.equal(csvCell(input), '"Text: ' + input + '"');
  }
  assert.match(CSV_HEADER, /^referral_id,received_at,/);
  assert.doesNotMatch(CSV_HEADER, /patient|storage|secret|note/);
});

test('reports and export routes deny unauthorized roles and apply the same validated filter shape', async () => {
  const app = express();
  const store = new TestDatabase({ organisations: [{ id: 'org-1' }, { id: 'org-2' }] });
  const exports = new CsvExportService(store.db, {
    uploadExport: async () => {}, openExport: async () => { throw new Error('Unexpected download'); }, deleteObject: async () => {},
  }, auditFor(store));
  let observed: unknown;
  const reports = {
    referralSummary: async (auth: Parameters<ReportsService['referralSummary']>[0],
      filters: Parameters<ReportsService['referralSummary']>[1]) => {
      observed = { auth, filters };
      return summarizeReport('UTC', reportPeriod('UTC', now), []);
    },
  };
  const staff: express.RequestHandler = (req, res, next) => {
    const role = req.header('role');
    if (role === 'admin' || role === 'coordinator' || role === 'clinician') {
      req.auth = user(req.header('actor') ?? 'staff', role, req.header('tenant') ?? 'org-1');
      next();
    } else res.sendStatus(401);
  };
  app.use('/reports', createReportsRouter(staff, reports));
  app.use('/csv-exports', createCsvExportRouter(staff, exports));
  const request = httpFor(app);
  for (const role of ['coordinator', 'clinician']) {
    assert.equal((await request('/reports/referrals', { headers: { role } })).status, 403);
    assert.equal((await request('/csv-exports', { method: 'POST', headers: { role } })).status, 403);
  }
  assert.equal((await request('/csv-exports')).status, 401);
  const valid = '?status=booked&specialty=cardiology&urgency=urgent&receivedFrom=2026-03-01T00%3A00%3A00Z&receivedTo=2026-04-01T00%3A00%3A00Z';
  const admin = { role: 'admin' };
  assert.equal((await request('/reports/referrals' + valid, { headers: admin })).status, 200);
  assert.deepEqual(observed, { auth: user('staff', 'admin', 'org-1'), filters: parseReferralListQuery(new URLSearchParams(valid)).filters });
  for (const query of ['?organisationId=org-2', '?status=seen&status=booked', '?receivedFrom=2026-02-30T00:00:00Z', '?cursor=untrusted']) {
    assert.equal((await request('/reports/referrals' + query, { headers: admin })).status, 400);
    assert.equal((await request('/csv-exports' + query, { method: 'POST', headers: admin })).status, 400);
  }
  const queued = await request('/csv-exports' + valid, { method: 'POST', headers: admin });
  assert.equal(queued.status, 202);
  const { export: record } = await queued.json();
  const row = store.rows('csv_exports')[0];
  assert.equal(row.organisation_id, 'org-1');
  assert.equal(row.user_id, 'staff');
  assert.equal(row.query_string, valid.slice(1));
  for (const headers of [{ ...admin, tenant: 'org-2' }, { ...admin, actor: 'another' }]) {
    assert.equal((await request('/csv-exports/' + record.id, { headers })).status, 404);
    assert.equal((await request('/csv-exports/' + record.id + '/file', { headers })).status, 404);
  }
  assert.equal(store.rows('audit_logs')[0].action, 'referral.export_requested');
});

test('expired CSV artifacts are purged per attempt without deleting an active worker result', async () => {
  const expired = new Date(Date.now() - 600_000);
  const recent = new Date(Date.now() + 600_000);
  const removed: string[] = [];
  const store = new TestDatabase({ csv_exports: [
    { id: 'old', organisation_id: 'org-1', status: 'ready', attempts: 2, cleanup_at: expired, lease_until: null },
    { id: 'active', organisation_id: 'org-2', status: 'processing', attempts: 1, cleanup_at: expired, lease_until: recent },
    { id: 'ready', organisation_id: 'org-2', status: 'ready', attempts: 1, cleanup_at: recent, lease_until: null },
  ] });
  const service = new CsvExportService(store.db, {
    uploadExport: async () => {}, openExport: async () => { throw new Error('Unexpected download'); },
    deleteObject: async (key) => { removed.push(key); },
  });
  await service.purgeExpired();
  await service.purgeExpired();
  assert.deepEqual(removed, ['organisations/org-1/exports/old/1.csv', 'organisations/org-1/exports/old/2.csv']);
  assert.deepEqual(store.rows('csv_exports').map((row) => row.status), ['expired', 'processing', 'ready']);
  assert.equal(store.rows('csv_exports')[0].cleanup_at, null);
});
