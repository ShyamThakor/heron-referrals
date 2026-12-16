import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const { HERON_E2E_BASE_URL, HERON_E2E_DEMO_PASSWORD, HERON_E2E_ARTIFACTS } = process.env;
assert.equal(process.env.HERON_E2E_DISPOSABLE, '1', 'Use the disposable Compose runner documented in the README.');
assert.ok(HERON_E2E_BASE_URL && HERON_E2E_DEMO_PASSWORD && HERON_E2E_ARTIFACTS,
  'Set the loopback URL of a disposable demo-seeded stack, demo password, and private artifact directory.');
const origin = new URL(HERON_E2E_BASE_URL);
assert.equal(origin.origin, 'http://127.0.0.1', 'Use the gateway in the disposable Compose runner network namespace.');
const base = origin.origin;
let browser;

before(async () => {
  await mkdir(HERON_E2E_ARTIFACTS, { recursive: true, mode: 0o700 });
  browser = await chromium.launch({ channel: 'chromium' });
  console.log('Chromium', browser.version());
});
after(async () => { await browser?.close(); });

const button = (page, name) => page.getByRole('button', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const goto = (page, path) => page.goto(base + '/#' + path);
const responseFor = (page, path, method) => page.waitForResponse((response) =>
  new URL(response.url()).pathname === '/api' + path && response.request().method() === method);
const demo = (role, clinic = 'brook') => role + '@' + clinic + '.example.org';

async function checkRequest(path, status, { token, method = 'GET', data, key } = {}) {
  const response = await fetch(base + '/api' + path, {
    method, headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(key ? { 'X-API-Key': key } : {}),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    }, body: data ? JSON.stringify(data) : undefined,
  });
  assert.equal(response.status, status, method + ' ' + path);
  return response;
}

async function signIn(page, email, expectedRole) {
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(HERON_E2E_DEMO_PASSWORD);
  const [response] = await Promise.all([responseFor(page, '/auth/login', 'POST'), button(page, 'Sign in').click()]);
  assert.equal(response.status(), 200);
  const session = await response.json();
  assert.equal(session.user.role, expectedRole);
  await button(page, 'Sign out').waitFor();
  return session.accessToken;
}

async function signOut(page, token) {
  const [response] = await Promise.all([responseFor(page, '/auth/logout', 'POST'), button(page, 'Sign out').click()]);
  assert.equal(response.status(), 200);
  await heading(page, 'Sign in').waitFor();
  await checkRequest('/referrals', 401, { token });
}

async function scenarios(name, run) {
  const contexts = [];
  const pages = [];
  const errors = [];
  async function page() {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
    contexts.push(context);
    await context.tracing.start({ screenshots: true, snapshots: true });
    const result = await context.newPage();
    result.setDefaultTimeout(12000);
    pages.push(result);
    result.on('pageerror', (error) => errors.push(error.name));
    return result;
  }
  try {
    await run(page);
    assert.deepEqual(errors, [], 'Unexpected application page errors');
  } catch (error) {
    await Promise.allSettled(pages.map((item, index) => item.screenshot({
      path: join(HERON_E2E_ARTIFACTS, name + '-failure-' + index + '.png'), timeout: 3000,
    })));
    throw error;
  } finally {
    await Promise.allSettled(contexts.map(async (context, index) => {
      try {
        await context.tracing.stop({ path: join(HERON_E2E_ARTIFACTS, name + '-' + index + '.zip') });
      } finally { await context.close(); }
    }));
  }
}

test('Coordinator upload through Clinician decision, booking and Seen across separate sessions', { timeout: 120000 }, () =>
  scenarios('cross-role', async (page) => {
    const coordinator = await page();
    const clinician = await page();
    const foreign = await page();
    const patientName = 'Synthetic Browser ' + randomUUID().slice(0, 8);
    const reference = 'E2E-' + randomUUID().slice(0, 8);
    await goto(coordinator, '/referrals');
    let coordinatorToken = await signIn(coordinator, demo('coordinator'), 'coordinator');
    await coordinator.getByRole('link', { name: 'New referral', exact: true }).click();
    await coordinator.locator('input[type=file]').setInputFiles(fileURLToPath(new URL('../../samples/sample-1.pdf', import.meta.url)));
    const [uploaded] = await Promise.all([
      responseFor(coordinator, '/referrals/upload', 'POST'), button(coordinator, 'Upload referral').click(),
    ]);
    assert.equal(uploaded.status(), 201);
    const { referral: { id } } = await uploaded.json();
    const path = '/referrals/' + id;
    await coordinator.getByText(/95% confidence/).first().waitFor();
    const review = coordinator.locator('form').filter({ has: heading(coordinator, 'Review extracted information') });
    await review.getByLabel('Patient name').fill(patientName);
    await review.getByLabel('Date of birth').fill('1971-09-05');
    await review.getByLabel('MRN').fill(reference);
    await review.getByLabel('Urgency').selectOption('routine');
    await review.getByLabel('Specialty').selectOption('cardiology');
    await button(coordinator, 'Save review').click();
    await coordinator.getByRole('status').filter({ hasText: /review saved/i }).waitFor();
    await button(coordinator, 'Create a new patient').click();
    await button(coordinator, 'Create and link patient').click();
    await coordinator.getByText('Patient confirmed.').waitFor();
    const detail = async (token) => (await checkRequest(path, 200, { token })).json();
    assert.equal((await detail(coordinatorToken)).patient.fullName, patientName);
    await button(coordinator, 'Submit referral').click();
    await button(coordinator, 'Submit for triage').click();
    await heading(coordinator, 'Referral sent to triage').waitFor();
    assert.equal((await detail(coordinatorToken)).referral.status, 'awaiting_triage');
    await goto(coordinator, '/referrals');
    await coordinator.getByRole('link', { name: patientName, exact: true }).waitFor();
    await coordinator.getByRole('link', { name: patientName, exact: true }).click();
    await coordinator.reload();
    await coordinator.getByText(patientName, { exact: true }).first().waitFor();
    await checkRequest(path + '/triage-notes', 403, { token: coordinatorToken });
    await checkRequest(path + '/triage', 403, { token: coordinatorToken, method: 'POST', data: { decision: 'accept' } });
    await signOut(coordinator, coordinatorToken);

    await goto(clinician, '/referrals');
    const clinicianToken = await signIn(clinician, demo('clinician1'), 'clinician');
    await clinician.getByRole('link', { name: patientName, exact: true }).click();
    const note = 'Synthetic cross-role clinical note ' + reference;
    await clinician.getByText('View private triage notes', { exact: true }).click();
    await clinician.getByLabel('New private triage note').fill(note);
    await button(clinician, 'Save note').click();
    await clinician.getByText(note, { exact: true }).waitFor();
    await clinician.reload();
    await clinician.getByText('View private triage notes', { exact: true }).click();
    await clinician.getByText(note, { exact: true }).waitFor();
    assert.ok((await (await checkRequest(path + '/triage-notes', 200, { token: clinicianToken })).json())
      .notes.some(({ noteText }) => noteText === note));
    await clinician.screenshot({ path: join(HERON_E2E_ARTIFACTS, 'persisted-clinical-note.png') });
    await button(clinician, 'Accept').click();
    await button(clinician, 'Confirm accept').click();
    await clinician.getByText('Triage decision saved.', { exact: true }).waitFor();
    assert.equal((await detail(clinicianToken)).referral.status, 'triaged');
    await goto(clinician, '/referrals');
    await clinician.getByRole('link', { name: patientName, exact: true }).waitFor();
    await button(clinician, 'Filters').click();
    await clinician.getByRole('dialog').getByRole('combobox', { name: /^Status/ }).selectOption('received');
    await button(clinician, 'Apply filters').click();
    await clinician.getByText('No referrals match these filters.', { exact: true }).waitFor();
    await goto(clinician, '/booking');
    await heading(clinician, 'Access restricted').waitFor();
    await checkRequest(path + '/book', 403, { token: clinicianToken, method: 'POST', data: {} });

    await goto(foreign, '/referrals/' + id);
    const foreignToken = await signIn(foreign, demo('admin', 'vale'), 'admin');
    await foreign.getByRole('alert').waitFor();
    await checkRequest(path, 404, { token: foreignToken });
    await signOut(foreign, foreignToken);

    await goto(coordinator, '/booking');
    coordinatorToken = await signIn(coordinator, demo('coordinator'), 'coordinator');
    await coordinator.getByLabel('Referral ID').fill('invalid');
    await button(coordinator, 'Find referral').click();
    await coordinator.getByText('Enter a valid referral ID.', { exact: true }).waitFor();
    await coordinator.getByLabel('Referral ID').fill(id);
    await button(coordinator, 'Find referral').click();
    await coordinator.waitForURL('**/#/booking/' + id);
    assert.equal((await detail(coordinatorToken)).referral.status, 'triaged');
    assert.equal(await coordinator.getByText(note, { exact: true }).count(), 0);
    await button(coordinator, 'Book appointment').click();
    const dialog = coordinator.getByRole('dialog');
    await button(dialog, 'Cancel').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await detail(coordinatorToken)).referral.appointmentAt, null);
    await button(coordinator, 'Book appointment').click();
    const time = new Date(Date.now() + 86_400_000).toISOString().slice(0, 19);
    await dialog.getByLabel('Appointment start').fill(time);
    await dialog.getByLabel('UTC offset').fill('invalid');
    await button(dialog, 'Book appointment').click();
    await dialog.getByRole('alert').waitFor();
    assert.equal((await detail(coordinatorToken)).referral.status, 'triaged');
    await dialog.getByLabel('UTC offset').fill('+00:00');
    const [booked] = await Promise.all([
      responseFor(coordinator, path + '/book', 'POST'), button(dialog, 'Book appointment').click(),
    ]);
    assert.equal(booked.status(), 200);
    await coordinator.reload();
    await button(coordinator, 'Rebook appointment').waitFor();
    assert.equal((await detail(coordinatorToken)).referral.appointmentAt, time + '.000Z');
    await coordinator.screenshot({ path: join(HERON_E2E_ARTIFACTS, 'persisted-booking.png') });

    await goto(clinician, path);
    await button(clinician, 'Mark Seen').click();
    assert.ok(await button(clinician, 'Confirm mark seen').isDisabled());
    await clinician.getByLabel('Appointment reference').fill(reference);
    await button(clinician, 'Confirm mark seen').click();
    await clinician.getByText('Attendance recorded.', { exact: true }).waitFor();
    const final = (await detail(coordinatorToken)).referral;
    assert.equal(final.status, 'seen');
    assert.equal(final.appointmentReference, reference);
    await signOut(clinician, clinicianToken);
    await signOut(coordinator, coordinatorToken);
  }));

test('Coordinator cursor navigation, filter validation, empty results and recovery from a failed list request',
  { timeout: 60000 }, () => scenarios('list-controls', async (page) => {
    const coordinator = await page();
    await goto(coordinator, '/referrals');
    await signIn(coordinator, demo('coordinator'), 'coordinator');
    await coordinator.getByRole('table').waitFor();
    const pager = coordinator.getByRole('navigation', { name: 'Referral pages' });
    await pager.getByLabel('Rows per page').selectOption('10');
    await pager.getByText(/Showing 1–10/).waitFor();
    const first = await coordinator.getByRole('row').nth(1).innerText();
    await button(pager, 'Next').click();
    await pager.getByText(/Showing 11–20/).waitFor();
    assert.notEqual(await coordinator.getByRole('row').nth(1).innerText(), first);
    await button(pager, 'Previous').click();
    await pager.getByText(/Showing 1–10/).waitFor();
    assert.equal(await coordinator.getByRole('row').nth(1).innerText(), first);
    await coordinator.getByLabel('Sort by').selectOption('updatedAt');
    const [sorted] = await Promise.all([
      coordinator.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === '/api/referrals' && url.searchParams.get('sort') === 'updatedAt'
          && url.searchParams.get('direction') === 'asc';
      }),
      coordinator.getByLabel('Direction').selectOption('asc'),
    ]);
    assert.equal(sorted.status(), 200);
    await button(coordinator, 'Filters').click();
    const dialog = coordinator.getByRole('dialog');
    await dialog.getByLabel('Clinician ID').fill('invalid');
    await button(dialog, 'Apply filters').click();
    await dialog.getByRole('alert').waitFor();
    await dialog.getByLabel('Clinician ID').clear();
    await dialog.getByLabel('Received from').fill('9998-01-01');
    await button(dialog, 'Apply filters').click();
    await coordinator.getByText('No referrals match these filters.', { exact: true }).waitFor();
    await button(coordinator, 'Filters').click();
    await button(dialog, 'Clear filters').click();
    await button(dialog, 'Close filters').click();
    await coordinator.getByRole('table').waitFor();

    let reject;
    const release = new Promise((resolve) => { reject = resolve; });
    await coordinator.route('**/api/referrals?*', async (route) => {
      await release;
      await route.fulfill({ status: 503, json: { error: 'Synthetic test interruption' } });
    }, { times: 1 });
    try {
      await coordinator.reload();
      await coordinator.getByText('Loading referrals…', { exact: true }).waitFor();
    } finally {
      reject();
    }
    await coordinator.getByRole('alert').filter({ hasText: 'The request could not be completed. Please try again.' }).waitFor();
    await coordinator.screenshot({ path: join(HERON_E2E_ARTIFACTS, 'list-retry-state.png') });
    await button(coordinator, 'Try again').click();
    await coordinator.getByRole('table').waitFor();
  }));

test('Admin partner key works within its tenant and loses access after UI revocation',
  { timeout: 60000 }, () => scenarios('partner-permissions', async (page) => {
    const admin = await page();
    const guest = await page();
    await goto(guest, '/integrations');
    await heading(guest, 'Sign in').waitFor();
    await checkRequest('/partner-api-keys', 401);
    await checkRequest('/v1/referrals', 401, { key: 'invalid-synthetic-key' });
    await goto(admin, '/integrations');
    const token = await signIn(admin, demo('admin', 'vale'), 'admin');
    const [created] = await Promise.all([responseFor(admin, '/partner-api-keys', 'POST'), button(admin, 'Create key').click()]);
    assert.equal(created.status(), 201);
    const { key } = await created.json();
    assert.equal(key.scope, 'read-only');
    assert.ok(await admin.getByLabel('New secret (shown once)').inputValue());
    await button(admin, 'Hide secret').click();
    const list = await (await checkRequest('/v1/referrals', 200, { key: key.secret })).json();
    assert.ok(list.items.length > 0);
    await checkRequest('/v1/referrals/' + list.items[0].id + '/seen', 403,
      { key: key.secret, method: 'POST', data: { appointmentReference: 'synthetic' } });
    const row = admin.getByRole('listitem').filter({ hasText: key.id });
    admin.once('dialog', (dialog) => dialog.dismiss());
    await button(row, 'Revoke').click();
    await checkRequest('/v1/referrals', 200, { key: key.secret });
    admin.once('dialog', (dialog) => dialog.accept());
    const [revoked] = await Promise.all([
      responseFor(admin, '/partner-api-keys/' + key.id, 'DELETE'), button(row, 'Revoke').click(),
    ]);
    assert.equal(revoked.status(), 204);
    await row.getByText(/Revoked/).waitFor();
    await checkRequest('/v1/referrals', 401, { key: key.secret });
    await signOut(admin, token);
  }));

test('Admin validates forms and reorders, activates, deactivates and removes a synthetic rule',
  { timeout: 60000 }, () => scenarios('admin-rules', async (page) => {
    const admin = await page();
    await goto(admin, '/triage-rules');
    const token = await signIn(admin, demo('admin', 'vale'), 'admin');
    const name = 'Synthetic E2E Rule ' + randomUUID().slice(0, 8);
    await button(admin, 'Add Rule').click();
    const dialog = admin.getByRole('dialog');
    await button(dialog, 'Save rule').click();
    assert.equal(await dialog.getByLabel('Rule name').evaluate((field) => field.validity.valueMissing), true);
    await dialog.getByLabel('Rule name').fill(name);
    await dialog.getByLabel('Enabled', { exact: true }).uncheck();
    const [created] = await Promise.all([responseFor(admin, '/triage-rules', 'POST'), button(dialog, 'Save rule').click()]);
    assert.equal(created.status(), 201);
    const { rule } = await created.json();
    const rules = async () => (await (await checkRequest('/triage-rules', 200, { token })).json()).rules;
    const position = (items) => items.findIndex(({ id }) => id === rule.id);
    const before = position(await rules());
    assert.ok(before > 0);
    const actions = () => button(admin, 'Actions for ' + name).click();
    await actions();
    await button(admin, 'Move ' + name + ' up').click();
    await admin.getByText('Rule order saved.', { exact: true }).waitFor();
    assert.equal(position(await rules()), before - 1);
    await actions();
    await button(admin, 'Activate').click();
    await admin.getByText('Rule enabled.', { exact: true }).waitFor();
    assert.equal((await rules()).find(({ id }) => id === rule.id).isEnabled, true);
    await actions();
    await button(admin, 'Deactivate').click();
    await admin.getByText('Rule disabled.', { exact: true }).waitFor();
    assert.equal((await rules()).find(({ id }) => id === rule.id).isEnabled, false);
    await actions();
    admin.once('dialog', (prompt) => prompt.accept());
    await button(admin, 'Delete').click();
    await admin.getByText('Rule deleted.', { exact: true }).waitFor();
    assert.equal(position(await rules()), -1);

    await goto(admin, '/integrations');
    await button(admin, 'Add webhook').click();
    await admin.getByLabel('HTTPS destination').fill('https://127.0.0.1/synthetic');
    await admin.getByLabel('referral.status_changed', { exact: true }).check();
    const [invalid] = await Promise.all([responseFor(admin, '/webhooks', 'POST'), button(admin, 'Save webhook').click()]);
    assert.equal(invalid.status(), 400);
    await button(admin, 'Cancel').click();
    assert.equal(await admin.getByLabel('HTTPS destination').count(), 0);
    await signOut(admin, token);
  }));

// Run this case only on the DNS-mapped fixture stack with its delivery worker stopped.
if (process.env.HERON_E2E_WEBHOOK_FIXTURE === '1') {
  test('Admin creates, edits, rotates and deactivates a synthetic webhook and inspects delivery history',
    { timeout: 60000 }, () => scenarios('webhook-management', async (page) => {
      const admin = await page();
      await goto(admin, '/integrations');
      const token = await signIn(admin, demo('admin', 'vale'), 'admin');
      const url = 'https://heron-receiver.test/browser-' + randomUUID();
      await button(admin, 'Add webhook').click();
      await admin.getByLabel('HTTPS destination').fill(url);
      await button(admin, 'Save webhook').click();
      await admin.getByRole('alert').filter({ hasText: 'Select at least one event.' }).waitFor();
      await admin.getByLabel('referral.status_changed', { exact: true }).check();
      const [created] = await Promise.all([responseFor(admin, '/webhooks', 'POST'), button(admin, 'Save webhook').click()]);
      assert.equal(created.status(), 201);
      const { webhook } = await created.json();
      const initialSecret = await admin.getByLabel('New secret (shown once)').inputValue();
      assert.ok(initialSecret.length > 0);
      await button(admin, 'Hide secret').click();
      const row = admin.getByRole('listitem').filter({ hasText: url });
      const details = async () => (await (await checkRequest('/webhooks', 200, { token })).json())
        .webhooks.find(({ id }) => id === webhook.id);
      await button(row, 'Edit webhook').click();
      await admin.getByLabel('referral.booked', { exact: true }).check();
      const [saved] = await Promise.all([
        responseFor(admin, '/webhooks/' + webhook.id, 'PATCH'), button(admin, 'Save webhook').click(),
      ]);
      assert.equal(saved.status(), 200);
      assert.ok((await details()).events.includes('referral.booked'));
      admin.once('dialog', (dialog) => dialog.accept());
      await button(row, 'Rotate secret').click();
      await admin.getByText(/New signing secret activates at/).waitFor();
      const replacement = await admin.getByLabel('New secret (shown once)').inputValue();
      assert.ok(replacement.length > 0 && replacement !== initialSecret, 'Expected a new synthetic signing secret');
      await button(admin, 'Hide secret').click();
      admin.once('dialog', (dialog) => dialog.accept());
      await button(row, 'Deactivate').click();
      await row.getByText(/^Inactive/).waitFor();
      assert.equal((await details()).active, false);
      await button(row, 'Activate').click();
      await row.getByText(/^Active/).waitFor();
      assert.equal((await details()).active, true);
      admin.once('dialog', (dialog) => dialog.accept());
      await button(row, 'Deactivate').click();
      await row.getByText(/^Inactive/).waitFor();
      assert.equal((await details()).active, false);
      await button(row, 'Delivery history').click();
      const [history] = await Promise.all([
        responseFor(admin, '/webhooks/' + webhook.id + '/deliveries', 'GET'), button(row, 'Refresh deliveries').click(),
      ]);
      assert.equal(history.status(), 200);
      assert.deepEqual((await history.json()).items, []);
      await signOut(admin, token);
    }));
}
