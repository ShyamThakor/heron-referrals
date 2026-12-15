import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { sql } from 'kysely';
import { csvQuery } from '../../src/exports/csv.js';
import { parseReferralListQuery } from '../../src/referrals/list-query.js';
import { referralReportQuery, reportPeriod } from '../../src/reports/service.js';
import type { AuthenticatedUser } from '../../src/auth/types.js';

const base = process.env.HERON_REPORT_TEST_URL;
const peer = process.env.HERON_REPORT_TEST_PEER;
const brook = '281f8d6e-c377-82e3-a0a5-38ac64b8b796';
const vale = 'bb81ca08-dcde-800c-983c-1e86d855caac';

test('live reporting, Admin access and 200,000-row export across replicas and export workers', {
  skip: !(base && peer) && 'requires the isolated Phase 10 Docker stack',
  timeout: 150_000,
}, async () => {
  const { database } = await import('../../src/config/database.js');
  try {
    const request = (token: string, path: string, method = 'GET', body?: unknown, origin = base!) =>
      fetch(origin + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
    async function login(organisationId: string, email: string, password = 'HeronLocalDemo!2026') {
      const response = await request('', '/auth/login', 'POST', { email, password });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.user.organisationId, organisationId);
      return result as { accessToken: string; user: { id: string; name: string } };
    }
    const { accessToken: admin, user } = await login(brook, 'admin@brook.example.org');
    const { accessToken: foreign } = await login(vale, 'admin@vale.example.org');
    const { accessToken: coordinator } = await login(brook, 'coordinator@brook.example.org');
    const { accessToken: clinician } = await login(brook, 'clinician1@brook.example.org');
    for (const token of [coordinator, clinician]) {
      for (const path of ['/reports/referrals', '/csv-exports', '/users', '/triage-rules']) {
        assert.equal((await request(token, path)).status, 403);
      }
      assert.equal((await request(token, '/csv-exports', 'POST')).status, 403);
    }
    assert.equal((await request(admin, '/organisation-settings', 'PATCH', { organisationId: vale, timezone: 'UTC' })).status, 400);
    const staffPassword = 'disposable-phase10-staff-password';
    const staffEmail = 'phase10-fixture@brook.example.org';
    const staffResponse = await request(admin, '/users', 'POST', {
      name: 'Phase 10 Fixture', email: staffEmail, timezone: 'Europe/London', role: 'clinician', password: staffPassword,
    });
    assert.equal(staffResponse.status, 201);
    const { user: staff } = await staffResponse.json();
    assert.deepEqual(Object.keys(staff).sort(), ['active', 'email', 'id', 'name', 'role', 'timezone']);
    const staffToken = (await login(brook, staffEmail, staffPassword)).accessToken;
    assert.equal((await request(foreign, '/users/' + staff.id, 'PATCH', { role: 'admin' })).status, 404);
    assert.equal((await request(staffToken, '/users/' + staff.id, 'PATCH', { role: 'admin' })).status, 403);
    assert.equal((await request(admin, '/users/' + staff.id, 'PATCH', { active: false })).status, 200);
    assert.equal((await request(admin, '/users/' + staff.id, 'PATCH', { active: true, role: 'admin' })).status, 200);
    assert.equal((await request(staffToken, '/auth/me', 'GET', undefined, peer)).status, 401);
    const promoted = (await login(brook, staffEmail, staffPassword)).accessToken;
    assert.equal((await request(promoted, '/users/' + staff.id, 'PATCH', { role: 'clinician' })).status, 409);
    const audit = await request(admin, '/audit-logs?entityType=user&entityId=' + staff.id);
    assert.deepEqual((await audit.json()).items.map((entry: { action: string }) => entry.action).sort(),
      ['user.created', 'user.updated', 'user.updated']);
    assert.equal((await request(admin, '/users', 'POST', {
      name: 'Duplicate', email: staffEmail, timezone: 'UTC', role: 'clinician', password: staffPassword,
    })).status, 409);

    const ruleResponse = await request(admin, '/triage-rules', 'POST', {
      name: 'Inactive Phase 10 test rule', isEnabled: false, conditions: [],
      outcomeType: 'require_acceptances', eligibleGroup: 'all_admins',
    });
    assert.equal(ruleResponse.status, 201);
    const { rule } = await ruleResponse.json();
    assert.equal((await request(foreign, '/triage-rules/' + rule.id + '/enabled', 'PATCH', { isEnabled: true })).status, 404);
    assert.equal((await request(admin, '/triage-rules/' + rule.id, 'DELETE')).status, 204);
    const keyResponse = await request(admin, '/partner-api-keys', 'POST', { scope: 'read-only' });
    assert.equal(keyResponse.status, 201);
    const { key } = await keyResponse.json();
    const keys = await (await request(admin, '/partner-api-keys')).text();
    assert.ok(keys.includes(key.id));
    assert.ok(!keys.includes(key.secret));
    assert.ok(!(await (await request(foreign, '/partner-api-keys')).text()).includes(key.id));

    const early = randomUUID(), late = randomUUID(), pending = randomUUID(), unknown = randomUUID(), cross = randomUUID();
    const shared = { status: 'seen' as const, urgency: 'urgent' as const, specialty: 'cardiology' as const };
    const d = (value: string) => new Date(value);
    await database.insertInto('referrals').values([
      { ...shared, id: early, organisation_id: brook, received_at: d('2026-03-28T23:30Z'),
        seen_at: d('2026-04-04T12:00Z'), urgent_deadline_at: d('2026-04-04T12:00Z'),
        booked_at: d('2026-04-02T23:30Z'), referring_practice: ' =1+1,"fixture"\nÉquipe' },
      { ...shared, id: late, organisation_id: brook, received_at: d('2026-03-31T23:30Z'),
        seen_at: d('2026-04-04T12:01Z'), urgent_deadline_at: d('2026-04-04T12:00Z'),
        booked_at: d('2026-04-04T23:30Z') },
      { ...shared, id: pending, organisation_id: brook, received_at: d('2026-04-03T12:00Z'),
        seen_at: null, status: 'booked', urgent_deadline_at: new Date(Date.now() + 86_400_000), specialty: 'neurology' },
      { ...shared, id: unknown, organisation_id: brook, received_at: d('2026-04-03T12:00Z'), seen_at: null,
        urgent_deadline_at: d('2026-04-04T12:00Z') },
      { ...shared, id: cross, organisation_id: vale, received_at: d('2026-04-03T12:00Z'), seen_at: d('2026-04-04T11:00Z'),
        urgent_deadline_at: d('2026-04-04T12:00Z') },
    ]).execute();
    await database.insertInto('audit_logs').values({
      id: randomUUID(), organisation_id: brook, actor_user_id: user.id, action: 'referral.booked', entity_type: 'referral',
      entity_id: early, details: '{}', created_at: d('2026-03-30T23:30Z'),
    }).execute();
    const range = '?receivedFrom=2026-03-01T00:00:00Z&receivedTo=2026-04-30T23:00:00Z';
    const statsResponse = await request(admin, '/reports/referrals' + range);
    assert.equal(statsResponse.status, 200);
    const stats = await statsResponse.json();
    assert.equal(stats.timezone, 'Europe/London');
    assert.deepEqual(stats.months, [
      { month: '2026-03', urgentOnTime: 1, urgentMissed: 0, urgentPending: 0, urgentUnknown: 0 },
      { month: '2026-04', urgentOnTime: 0, urgentMissed: 1, urgentPending: 1, urgentUnknown: 1 },
    ]);
    assert.deepEqual(stats.volume.map(({ month, specialty, received }: { month: string; specialty: string; received: number }) =>
      [month, specialty, received]), [['2026-03', 'cardiology', 1], ['2026-04', 'cardiology', 2], ['2026-04', 'neurology', 1]]);
    assert.deepEqual(stats.booking.find((row: { specialty: string }) => row.specialty === 'cardiology'),
      { specialty: 'cardiology', booked: 2, averageDays: 3 });
    const filtered = await (await request(admin, '/reports/referrals' + range + '&urgency=urgent&status=booked')).json();
    assert.deepEqual(filtered.volume, [{ month: '2026-04', specialty: 'neurology', received: 1 }]);
    const foreignReport = await (await request(foreign, '/reports/referrals' + range)).json();
    assert.equal(foreignReport.volume.length, 1);
    assert.equal(foreignReport.volume[0].received, 1);
    assert.equal((await request(admin, '/reports/referrals?organisationId=' + vale)).status, 400);
    assert.equal((await request(admin, '/reports/referrals?receivedFrom=2026-01-01T00:00:00Z')).status, 400);

    async function enqueue(query: string, token = admin) {
      const result = await request(token, '/csv-exports' + query, 'POST');
      assert.equal(result.status, 202);
      return (await result.json()).export.id as string;
    }
    async function ready(id: string, token = admin) {
      for (let attempt = 0; attempt < 160; attempt++) {
        const response = await request(token, '/csv-exports/' + id, 'GET', undefined, peer);
        assert.equal(response.status, 200);
        const item = (await response.json()).export;
        assert.notEqual(item.status, 'failed');
        if (item.status === 'ready') return item;
        await setTimeout(250);
      }
      throw new Error('CSV export did not become ready');
    }
    const smallQuery = range + '&status=seen&urgency=urgent&specialty=cardiology&direction=asc';
    const expected = (await (await request(admin, '/referrals' + smallQuery)).json()).referrals.map(({ id }: { id: string }) => id);
    const small = await enqueue(smallQuery);
    assert.equal((await request(foreign, '/csv-exports/' + small)).status, 404);
    assert.equal((await request(promoted, '/csv-exports/' + small + '/file')).status, 404);
    assert.equal((await ready(small)).rowCount, 3);
    const file = await request(admin, '/csv-exports/' + small + '/file', 'GET', undefined, peer);
    assert.match(file.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(file.headers.get('content-disposition') ?? '', /attachment/);
    const csv = await file.text();
    assert.deepEqual([...csv.matchAll(/^"([a-f0-9-]{36})",/gm)].map((match) => match[1]), expected);
    assert.ok(csv.includes('"Text:  =1+1,""fixture""\nÉquipe"'));
    assert.ok(!csv.includes(cross));
    const empty = await enqueue(range + '&specialty=gastroenterology');
    assert.equal((await ready(empty)).rowCount, 0);
    const emptyCsv = await (await request(admin, '/csv-exports/' + empty + '/file')).text();
    assert.equal(emptyCsv.split('\r\n').length, 2);

    const digits = sql`(select 0 d union all select 1 union all select 2 union all select 3 union all select 4
      union all select 5 union all select 6 union all select 7 union all select 8 union all select 9)`;
    await sql`insert into referrals (id, organisation_id, status, urgency, specialty, received_at, updated_at)
      select concat('10000000-ffff-4000-8000-', lpad(a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000 + f.d*100000,12,'0')),
        ${brook}, 'received', 'routine', 'other', '2024-02-03 11:00:00', '2024-02-03 11:00:00'
      from ${digits} a cross join ${digits} b cross join ${digits} c cross join ${digits} d
      cross join ${digits} e cross join (select 0 d union all select 1) f`.execute(database);
    const identity: AuthenticatedUser = {
      userId: user.id, organisationId: brook, role: 'admin', sessionId: '', name: user.name,
      email: 'admin@brook.example.org', timezone: 'Europe/London',
    };
    const planQuery = parseReferralListQuery(new URLSearchParams(smallQuery));
    const csvPlan = await csvQuery(database, identity, planQuery).explain('json');
    const period = reportPeriod(identity.timezone, new Date(), planQuery.filters.receivedFrom, planQuery.filters.receivedTo);
    const reportPlan = await referralReportQuery(database, identity, planQuery.filters, period, new Date()).explain('json');
    const plans = [csvPlan, reportPlan].map((plan) => JSON.stringify(plan));
    assert.ok(plans.every((plan) => plan.includes('referrals_org_received_idx') || plan.includes('referrals_organisation_status_received_idx')));
    const selective = await sql<{ EXPLAIN: string }>`explain format=json select id from referrals
      where organisation_id = ${brook} and received_at >= '2026-03-01' and received_at < '2026-05-01'
      order by received_at, id`.execute(database);
    const actualPlan = JSON.parse(selective.rows[0].EXPLAIN).query_block.ordering_operation?.table
      ?? JSON.parse(selective.rows[0].EXPLAIN).query_block.table;
    assert.equal(actualPlan.key, 'referrals_org_received_idx');
    console.log('Verified report and CSV query plans, and indexed tenant/date range on a 200,000-referral fixture.');

    const large = await enqueue('?receivedFrom=2024-02-01T00:00:00Z&receivedTo=2024-03-01T00:00:00Z&direction=asc');
    assert.equal((await ready(large)).rowCount, 200_000);
    const partial = await request(admin, '/csv-exports/' + large + '/file');
    const reader = partial.body!.getReader();
    assert.ok((await reader.read()).value?.length);
    await reader.cancel();
    const full = await request(admin, '/csv-exports/' + large + '/file', 'GET', undefined, peer);
    let count = 0;
    let head = '';
    let tail = '';
    for await (const chunk of full.body as unknown as AsyncIterable<Uint8Array>) {
      for (const byte of chunk) if (byte === 10) count++;
      const text = Buffer.from(chunk).toString();
      head = (head + text).slice(0, 400);
      tail = (tail + text).slice(-400);
    }
    assert.equal(count, 200_001);
    assert.match(head, /10000000-ffff-4000-8000-000000000000/);
    assert.match(tail, /10000000-ffff-4000-8000-000000199999/);
    console.log('Downloaded all 200,000 CSV rows after canceling a separate authenticated download.');
  } finally {
    await database.destroy();
  }
});
