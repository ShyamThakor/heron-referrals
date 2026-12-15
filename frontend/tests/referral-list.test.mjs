import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Window } from 'happy-dom';
import { createServer } from 'vite';
import { act, createElement } from 'react';

let vite;
let App;
let ReferralListPage;
let receivedDateBounds;
let createApi;

before(async () => {
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: 'automatic' },
  });
  ({ App } = await vite.ssrLoadModule('/src/app/App.tsx'));
  ({ ReferralListPage } = await vite.ssrLoadModule('/src/pages/ReferralListPage.tsx'));
  ({ receivedDateBounds } = await vite.ssrLoadModule('/src/app/referral-dates.ts'));
  ({ createApi } = await vite.ssrLoadModule('/src/app/api.ts'));
});

after(async () => { await vite?.close(); });

function deferred() {
  return Promise.withResolvers();
}

const emptyPage = { referrals: [], nextCursor: null };

async function mountElement(t, element) {
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  const originalFormData = globalThis.FormData;
  globalThis.FormData = window.FormData;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    await window.close();
    delete globalThis.window;
    delete globalThis.document;
    globalThis.FormData = originalFormData;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  await act(async () => root.render(element));
  const button = (name) => [...host.querySelectorAll('button')].find((element) =>
    element.textContent === name || element.getAttribute('aria-label') === name);
  return {
    host,
    window,
    button,
    render: (next) => act(async () => root.render(next)),
    click: (name) => act(async () => button(name).click()),
    change: (name, value) => act(async () => {
      const label = [...host.querySelectorAll('label')].find((element) => element.firstChild.textContent === name);
      const field = [...host.querySelectorAll('select, input')].find((element) => element.getAttribute('aria-label') === name)
        ?? label?.querySelector('select, input');
      if (field.tagName === 'SELECT') {
        field.value = value;
        field.dispatchEvent(new window.Event('change', { bubbles: true }));
      } else {
        const { set } = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        set.call(field, value);
        field.dispatchEvent(new window.Event('input', { bubbles: true }));
      }
    }),
  };
}

function mount(t, api, role = 'coordinator') {
  return mountElement(t, createElement(ReferralListPage, { api, role }));
}

test('display dates preserve calendar dates and convert timestamps using the organisation timezone', async () => {
  const { formatDate, formatMonth, formatInstant, formatAuditDetails } = await vite.ssrLoadModule('/src/app/format.ts');
  assert.equal(formatDate('2026-12-15'), '15 Dec 2026');
  assert.equal(formatDate('2026-02-30'), '—');
  assert.equal(formatDate(null), '—');
  assert.equal(formatMonth('2026-12'), 'Dec 2026');
  assert.equal(formatInstant('2026-12-15T00:30:00Z', 'America/New_York'), '14 Dec 2026, 7:30 PM');
  assert.equal(formatInstant('2026-12-15T23:00:00Z', 'Asia/Kolkata'), '16 Dec 2026, 4:30 AM');
  assert.equal(formatInstant('2026-12-15T10:30:00+05:30', 'Asia/Kolkata'), '15 Dec 2026, 10:30 AM');
  assert.equal(formatInstant('2026-03-08T06:59:00Z', 'America/New_York'), '8 Mar 2026, 1:59 AM');
  assert.equal(formatInstant('2026-03-08T07:00:00Z', 'America/New_York'), '8 Mar 2026, 3:00 AM');
  assert.equal(formatInstant('2026-12-15T00:30:00Z'), '—');
  assert.equal(formatInstant('2026-12-15T00:30:00Z', 'Invalid/Zone'), '—');
  assert.equal(formatInstant('2026-12-15T00:30:00', 'Europe/London'), '—');
  assert.equal(formatInstant('2026-12-15', 'America/New_York'), '—');
  const details = { expiresAt: '2026-12-15T00:30:00Z', birthDate: '2026-12-15', retries: 2 };
  assert.deepEqual(JSON.parse(formatAuditDetails(details, 'America/New_York')), {
    expiresAt: '14 Dec 2026, 7:30 PM', birthDate: '15 Dec 2026', retries: 2,
  });
  assert.equal(details.expiresAt, '2026-12-15T00:30:00Z');
});

test('calendar date bounds account for spring and autumn DST and reject invalid zones', () => {
  assert.deepEqual(receivedDateBounds('2026-03-08', '2026-03-08', 'America/New_York'), {
    receivedFrom: '2026-03-08T05:00:00.000Z', receivedTo: '2026-03-09T04:00:00.000Z',
  });
  assert.deepEqual(receivedDateBounds('2026-11-01', '2026-11-01', 'America/New_York'), {
    receivedFrom: '2026-11-01T04:00:00.000Z', receivedTo: '2026-11-02T05:00:00.000Z',
  });
  for (const timezone of [undefined, '', 'Invalid/Zone', '+01:00']) {
    assert.throws(() => receivedDateBounds('2026-03-08', '', timezone), /timezone is unavailable/);
  }
});

test('timezone loading, failure and retry gate date filters while the list remains available', async (t) => {
  const initial = deferred();
  const { getOrganisationTimezone } = createApi('session', () => {});
  const timezoneRequests = [];
  const filters = [];
  const view = await mount(t, {
    getOrganisationTimezone: (signal) => initial.promise.then(() => getOrganisationTimezone(signal)),
    listReferrals: async (filter) => { filters.push(filter); return emptyPage; },
  }, 'clinician');
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, '/api/organisation-settings/timezone');
    assert.equal(options.headers.get('Authorization'), 'Bearer session');
    timezoneRequests.push(path);
    if (timezoneRequests.length === 1) return Response.json({}, { status: 503 });
    return Response.json({ timezone: timezoneRequests.length === 2 ? 'Invalid/Zone' : 'Asia/Kolkata' });
  });
  const dates = [...view.host.querySelectorAll('input[type=date]')];
  assert.match(view.host.textContent, /Loading organisation timezone/);
  assert.equal(view.host.querySelectorAll('input').length, 2);
  assert.ok(dates.every((field) => field.disabled));
  await view.click('Apply filters');
  await act(async () => { initial.resolve(); });
  assert.match(view.host.textContent, /Retry to enable date filters/);
  assert.ok(dates.every((field) => field.disabled));
  await view.click('Apply filters');
  assert.ok(filters.every((filter) => !filter.receivedFrom && !filter.receivedTo));
  await view.click('Try again');
  assert.match(view.host.textContent, /Retry to enable date filters/);
  assert.ok(dates.every((field) => field.disabled));
  await view.click('Try again');
  assert.ok(dates.every((field) => !field.disabled));
  assert.match(view.host.textContent, /Received dates use Asia\/Kolkata/);
  await view.change('Received from', '2026-03-08');
  await view.click('Apply filters');
  assert.equal(filters.at(-1).receivedFrom, '2026-03-07T18:30:00.000Z');
});

test('draft filters apply and clear explicitly, and filters and sort reset cursor pagination', async (t) => {
  const calls = [];
  const view = await mount(t, {
    getOrganisationTimezone: async () => 'Europe/London',
    listReferrals: async (filters, sort, cursor) => {
      calls.push({ filters, sort, cursor });
      return cursor ? emptyPage : { ...emptyPage, nextCursor: 'next' };
    },
  });
  assert.match(view.host.textContent, /No referrals yet/);
  await view.click('Next');
  assert.match(view.host.textContent, /No referrals on this page/);
  assert.equal(calls.at(-1).cursor, 'next');
  await view.change('Status', 'booked');
  assert.match(view.host.textContent, /Unapplied changes/);
  assert.equal(calls.length, 2);
  await view.click('Apply filters');
  assert.equal(calls.at(-1).filters.status, 'booked');
  assert.equal(calls.at(-1).cursor, null);
  assert.match(view.host.textContent, /No referrals match these filters/);
  await view.click('Next');
  await view.change('Sort by', 'updatedAt');
  assert.equal(calls.at(-1).sort.sort, 'updatedAt');
  assert.equal(calls.at(-1).cursor, null);
  assert.equal(calls.at(-1).filters.status, 'booked');
  await view.change('Status', 'seen');
  await view.click('Clear filters');
  assert.deepEqual(calls.at(-1).filters, {});
  assert.equal(view.host.querySelector('select').value, '');
  assert.doesNotMatch(view.host.textContent, /Unapplied changes/);
});

test('the filter drawer preserves all seven draft fields across dismissal and restores the applied selection', async (t) => {
  const calls = [];
  const view = await mount(t, {
    getOrganisationTimezone: async () => 'Europe/London',
    listReferrals: async (filters) => {
      calls.push(filters);
      return emptyPage;
    },
  });
  const drawer = view.host.querySelector('dialog');
  assert.equal(drawer.open, false);
  await view.click('Filters');
  assert.equal(drawer.open, true);
  await view.change('Status', 'booked');
  await view.change('Specialty', 'cardiology');
  await view.change('Urgency', 'urgent');
  await view.change('Clinician ID', sampleId);
  await view.change('Clinician scope', 'participated');
  await view.change('Received from', '2026-03-08');
  await view.change('Received through', '2026-03-09');
  await act(async () => drawer.querySelector('[aria-label="Close filters"]').click());
  assert.equal(drawer.open, false);
  assert.equal(calls.length, 1);
  await view.click('Filters');
  await view.click('Apply filters');
  assert.equal(drawer.open, false);
  assert.deepEqual(calls.at(-1), {
    status: 'booked',
    specialty: 'cardiology',
    urgency: 'urgent',
    clinicianId: sampleId,
    clinicianScope: 'participated',
    receivedFrom: '2026-03-08T00:00:00.000Z',
    receivedTo: '2026-03-10T00:00:00.000Z',
  });
  await view.click('Filters');
  assert.deepEqual([...drawer.querySelectorAll('input, select')].map(field => field.value), [
    'booked', 'cardiology', 'urgent', sampleId, 'participated', '2026-03-08', '2026-03-09',
  ]);
  await view.click('Clear filters');
  assert.equal(drawer.open, true);
  assert.deepEqual(calls.at(-1), {});
  assert.deepEqual([...drawer.querySelectorAll('input, select')].map(field => field.value), [
    '', '', '', '', 'current', '', '',
  ]);
});

test('superseded requests are aborted and late results cannot replace rows with optional fields', async (t) => {
  const requests = [];
  const view = await mount(t, {
    getOrganisationTimezone: async () => 'Europe/London',
    listReferrals: (_filters, _sort, _cursor, signal) => {
      const pending = deferred();
      requests.push({ ...pending, signal });
      return pending.promise;
    },
  });
  await view.change('Direction', 'asc');
  assert.equal(requests[0].signal.aborted, true);
  await act(async () => requests[1].resolve({
    nextCursor: null,
    referrals: [{
      id: 'referral', status: 'received', patient: null, specialty: null, urgency: null,
      urgencyConfirmed: false, receivedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      urgentDeadlineAt: null, bookedAt: null, appointmentAt: null, overdue: false,
    }],
  }));
  await act(async () => requests[0].resolve(emptyPage));
  const cells = [...view.host.querySelectorAll('tbody td')].map((cell) => cell.textContent);
  assert.match(view.host.querySelector('tbody').textContent, /Unlinked patient/);
  assert.deepEqual(cells.slice(1, 3), ['Not recorded', 'Not recorded']);
  assert.deepEqual(cells.slice(-2), ['—', '—']);
  assert.doesNotMatch(view.host.textContent, /No referrals yet/);
});

test('a skipped local date is rejected and an inclusive range ends at the next existing midnight', () => {
  assert.throws(() => receivedDateBounds('2011-12-30', '', 'Pacific/Apia'), /does not exist/);
  assert.deepEqual(receivedDateBounds('2011-12-29', '2011-12-29', 'Pacific/Apia'), {
    receivedFrom: '2011-12-29T10:00:00.000Z', receivedTo: '2011-12-30T10:00:00.000Z',
  });
});

test('Previous restores cursor history and a failed later page can retry or return to page one', async (t) => {
  const cursors = [];
  let fail = true;
  const view = await mount(t, {
    getOrganisationTimezone: async () => 'Europe/London',
    listReferrals: async (_filters, _sort, cursor) => {
      cursors.push(cursor);
      if (cursor === 'third' && fail) throw new Error('Request failed');
      return { ...emptyPage, nextCursor: cursor === null ? 'second' : cursor === 'second' ? 'third' : null };
    },
  });
  await view.click('Next');
  await view.click('Next');
  assert.match(view.host.querySelector('[role=alert]').textContent, /Could not reach/);
  assert.ok(view.button('Next').disabled);
  fail = false;
  await view.click('Try again');
  assert.equal(view.host.querySelector('[role=alert]'), null);
  await view.click('Previous');
  assert.match(view.host.textContent, /Page 2/);
  assert.deepEqual(cursors, [null, 'second', 'third', 'third', 'second']);
  await view.click('Next');
  await view.click('Back to first page');
  assert.equal(cursors.at(-1), null);
  assert.ok(view.button('Previous').disabled);
});

function pageWith(name, nextCursor = null) {
  return Response.json({
    nextCursor,
    referrals: [{
      id: name, status: 'received', patient: { fullName: name }, specialty: null, urgency: null,
      urgencyConfirmed: false, receivedAt: '2026-03-08T05:00:00Z', updatedAt: '2026-03-08T05:00:00Z',
      urgentDeadlineAt: null, bookedAt: null, appointmentAt: null, overdue: false,
    }],
  });
}

test('replacing a session on the mounted referrals route resets timezone, filters, rows, and cursor history', async (t) => {
  const signIns = [deferred(), deferred()];
  let loginCount = 0;
  const oldPage = deferred();
  const newTimezone = deferred();
  const newPage = deferred();
  const requests = [];
  t.mock.method(globalThis, 'fetch', (path, options) => {
    if (path === '/api/auth/login') {
      assert.deepEqual(JSON.parse(options.body), { email: 'staff@example.test', password: 'test-password' });
      return signIns[loginCount++].promise;
    }
    const url = new URL(path, 'https://test.local');
    const token = options.headers.get('Authorization');
    requests.push({ url, token, signal: options.signal });
    if (url.pathname === '/api/organisation-settings/timezone') {
      return token === 'Bearer A' ? Promise.resolve(Response.json({ timezone: 'America/New_York' })) : newTimezone.promise;
    }
    assert.equal(url.pathname, '/api/referrals');
    if (token === 'Bearer B') return newPage.promise;
    if (url.searchParams.has('cursor')) return oldPage.promise;
    return Promise.resolve(pageWith('Patient A', 'cursor-A'));
  });

  const view = await mountElement(t, createElement(App));
  const signInForm = view.host.querySelector('form');
  // Deliver a second sign-in completion while the first session is already displaying referrals.
  await act(async () => {
    assert.equal(signInForm.querySelector('[name=organisationId]'), null);
    signInForm.querySelector('[name=email]').value = 'staff@example.test';
    signInForm.querySelector('[name=password]').value = 'test-password';
    for (const _ of signIns) signInForm.dispatchEvent(new view.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(loginCount, 2);
  const session = (token) => Response.json({
    accessToken: token, user: { name: `Coordinator ${token}`, role: 'coordinator', timezone: 'UTC' },
  });
  await act(async () => signIns[0].resolve(session('A')));
  const route = view.host.querySelector('main');
  assert.match(route.textContent, /Patient A/);
  assert.match(route.querySelector('caption').textContent, /Dates and times in America\/New_York/);
  await view.change('Received from', '2026-03-08');
  await view.change('Received through', '2026-03-08');
  await view.click('Apply filters');
  const dateQuery = requests.at(-1).url.searchParams;
  assert.equal(dateQuery.get('receivedFrom'), '2026-03-08T05:00:00.000Z');
  assert.equal(dateQuery.get('receivedTo'), '2026-03-09T04:00:00.000Z');
  await view.click('Next');
  const pendingA = requests.at(-1);
  assert.equal(pendingA.url.searchParams.get('cursor'), 'cursor-A');
  assert.match(route.textContent, /Page 2/);
  await view.change('Status', 'booked');
  assert.match(route.textContent, /Unapplied changes/);

  await act(async () => signIns[1].resolve(session('B')));
  assert.equal(view.host.querySelector('main'), route);
  assert.equal(pendingA.signal.aborted, true);
  assert.doesNotMatch(route.textContent, /Patient A|America\/New_York|Unapplied changes|Page 2/);
  assert.match(route.textContent, /Loading organisation timezone/);
  assert.match(route.textContent, /Page 1/);
  assert.ok(view.button('Previous').disabled);
  assert.equal(route.querySelector('select').value, '');
  for (const field of route.querySelectorAll('input[type=date]')) {
    assert.equal(field.value, '');
    assert.ok(field.disabled);
  }
  const requestsB = requests.filter(({ token }) => token === 'Bearer B');
  assert.deepEqual(requestsB.map(({ url }) => url.pathname).sort(), ['/api/organisation-settings/timezone', '/api/referrals']);
  const listB = requestsB.find(({ url }) => url.pathname === '/api/referrals');
  assert.deepEqual(Object.fromEntries(listB.url.searchParams), { sort: 'receivedAt', direction: 'desc', limit: '10' });

  await act(async () => {
    newTimezone.resolve(Response.json({ timezone: 'Asia/Kolkata' }));
    newPage.resolve(pageWith('Patient B'));
  });
  await act(async () => oldPage.resolve(pageWith('Late patient A')));
  assert.match(route.textContent, /Patient B/);
  assert.match(route.textContent, /Received dates use Asia\/Kolkata/);
  assert.doesNotMatch(route.textContent, /Late patient A/);

  await view.change('Received from', '2026-03-08');
  await view.click('Apply filters');
  assert.equal(requests.at(-1).token, 'Bearer B');
  assert.equal(requests.at(-1).url.searchParams.get('receivedFrom'), '2026-03-07T18:30:00.000Z');
  assert.equal(requests.at(-1).url.searchParams.has('cursor'), false);
});

test('a late 401 from an aborted list request does not report session expiry', async (t) => {
  const response = deferred();
  t.mock.method(globalThis, 'fetch', () => response.promise);
  const onExpired = t.mock.fn();
  const controller = new AbortController();
  const api = createApi('A', onExpired);
  const result = api.listReferrals({}, { sort: 'receivedAt', direction: 'desc' }, null, controller.signal);
  controller.abort();
  response.resolve(Response.json({}, { status: 401 }));
  await assert.rejects(result, { status: 401 });
  assert.equal(onExpired.mock.callCount(), 0);
});

function fakeSocket() {
  const handlers = new Map();
  const sent = [];
  const socket = {
    connected: false,
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return socket;
    },
    removeAllListeners() { handlers.clear(); return socket; },
    connect() { return socket; },
    disconnect() { socket.connected = false; return socket; },
    emit(event, value) { sent.push([event, value]); return socket; },
    receive(event, value) {
      if (event === 'connect') socket.connected = true;
      if (event === 'disconnect') socket.connected = false;
      for (const handler of handlers.get(event) ?? []) handler(value);
    },
    handlers, sent,
  };
  return socket;
}

const sampleId = '60000000-0000-4000-8000-000000000001';
const eventId = (n) => '80000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tickLive = () => new Promise((resolve) => setTimeout(resolve, 180));

test('live referral list refreshes, suppresses duplicate and older events, and restores its watch on reconnect', async (t) => {
  const { ReferralLiveProvider } = await vite.ssrLoadModule('/src/app/live.tsx');
  const socket = fakeSocket();
  let count = 0;
  const api = {
    getOrganisationTimezone: async () => 'UTC',
    listReferrals: async () => ({
      referrals: [{ id: sampleId, status: ++count > 2 ? 'booked' : 'triaged', patient: { fullName: 'Synthetic Patient' },
        specialty: null, urgency: null, receivedAt: '2026-12-15T11:00:00Z', updatedAt: '2026-12-15T11:00:00Z' }],
      nextCursor: null,
    }),
  };
  const { host } = await mountElement(t, createElement(ReferralLiveProvider, {
    token: 'test-token', expire() {}, connect: () => socket,
  }, createElement(ReferralListPage, { api, role: 'clinician' })));
  t.after(() => assert.equal(socket.handlers.size, 0));
  assert.equal(count, 1);
  await act(async () => { socket.receive('connect'); await tickLive(); });
  assert.equal(count, 2);
  assert.ok(socket.sent.some(([event, value]) => event === 'referrals.watch-page' && value.includes(sampleId)));
  const latest = { referralId: sampleId, eventId: eventId(1), version: 2 };
  await act(async () => { socket.receive('referral.updated', latest); await tickLive(); });
  assert.equal(count, 3);
  assert.match(host.textContent, /Booked/);
  await act(async () => {
    socket.receive('referral.updated', latest);
    socket.receive('referral.updated', { ...latest, version: 1, eventId: eventId(2) });
    await tickLive();
  });
  assert.equal(count, 3);
  assert.equal(socket.handlers.get('referral.updated').length, 1);
  await act(async () => { socket.receive('disconnect', 'transport close'); socket.receive('connect'); await tickLive(); });
  assert.equal(count, 4);
});

test('booking retains unsaved input on a conflict and only uses the new version after explicit review', async (t) => {
  const { BookingPage } = await vite.ssrLoadModule('/src/pages/BookingPage.tsx');
  const { ReferralLiveProvider } = await vite.ssrLoadModule('/src/app/live.tsx');
  const { ApiError } = await vite.ssrLoadModule('/src/app/api.ts');
  const socket = fakeSocket();
  let version = 1;
  const submitted = [];
  const api = {
    getReferral: async () => ({
      referral: {
        id: sampleId, version, status: version >= 4 ? 'seen' : version > 1 ? 'booked' : 'triaged', receivedAt: '2026-12-15T09:00:00Z',
        appointmentAt: version > 1 ? '2026-12-19T13:00:00.000Z' : null,
      },
      patient: { fullName: 'Synthetic Patient' },
    }),
    book: async (_id, data) => {
      submitted.push(data);
      if (submitted.length === 1) {
        version = 2;
        throw new ApiError(409, 'Referral was modified', 2);
      }
      version = 3;
      return { version, status: 'booked', appointmentAt: data.appointmentAt };
    },
  };
  const { host, window, change, click, button } = await mountElement(t, createElement(ReferralLiveProvider, {
    token: 'test-token', expire() {}, connect: () => socket,
  }, createElement(BookingPage, { api, id: sampleId, timezone: 'UTC' })));
  await act(async () => {
    socket.receive('connect');
    socket.receive('referral.viewers', { referralId: sampleId, viewers: [{ userId: 'viewer', name: 'Other Reviewer' }] });
    await tickLive();
  });
  assert.match(host.textContent, /Also viewing: Other Reviewer/);
  assert.equal(host.querySelector('dialog'), null);
  await click('Book appointment');
  const dialog = host.querySelector('dialog');
  const submit = dialog.querySelector('button[type=submit]');
  assert.equal(dialog.open, true);
  await change('Appointment start', '2026-12-20T15:00');
  await act(async () => submit.click());
  assert.deepEqual(submitted, [{ appointmentAt: '2026-12-20T15:00+00:00', expectedVersion: 1 }]);
  assert.match(host.textContent, /Your draft is still here/);
  assert.match(host.textContent, /Dec 19|19 Dec/);
  assert.equal(host.querySelector('input[type="datetime-local"]').value, '2026-12-20T15:00');
  assert.equal(dialog.open, true);
  assert.equal(submit.disabled, true);
  await click('Keep draft and use latest version');
  assert.equal(submitted.length, 1);
  assert.equal(submit.disabled, false);
  await act(async () => submit.click());
  assert.deepEqual(submitted[1], { appointmentAt: '2026-12-20T15:00+00:00', expectedVersion: 2 });
  assert.match(host.textContent, /Appointment rebooked/);
  assert.equal(host.querySelector('dialog'), null);
  version = 4;
  await act(async () => {
    socket.receive('referral.updated', { referralId: sampleId, eventId: eventId(3), version });
    await tickLive();
  });
  assert.match(host.textContent, /StatusSeen/);
  assert.equal(button('Rebook appointment'), undefined);
  await act(async () => { socket.receive('disconnect', 'transport close'); });
  assert.doesNotMatch(host.textContent, /Also viewing/);
  await act(async () => { window.dispatchEvent(new window.Event('focus')); await tickLive(); });
});

test('booking dashboard counts returned referrals, uses existing status filters and preserves exact ID lookup', async (t) => {
  const { BookingPage } = await vite.ssrLoadModule('/src/pages/BookingPage.tsx');
  const referrals = [
    { id: sampleId, status: 'triaged', specialty: 'cardiology', urgency: 'urgent', urgencyConfirmed: true, receivedAt: '2026-12-15T09:00:00Z' },
    { id: 'booked-referral', status: 'booked', specialty: 'dermatology', receivedAt: '2026-12-16T09:00:00Z', appointmentAt: '2026-12-20T13:00:00Z' },
    { id: 'held-referral', status: 'on_hold', receivedAt: '2026-12-17T09:00:00Z' },
  ];
  const requests = [];
  const api = {
    getOrganisationTimezone: async () => 'Europe/London',
    listReferrals: async (filters) => {
      requests.push(filters);
      return { referrals: referrals.filter((item) => !filters.status || filters.status === item.status), nextCursor: null };
    },
  };
  const view = await mountElement(t, createElement(BookingPage, { api, timezone: 'UTC' }));
  assert.match(view.host.textContent, /On this page/);
  assert.deepEqual([...view.host.querySelectorAll('.booking-summary-counts dd')].map((stat) => stat.textContent), ['1', '1', '1']);
  assert.equal(view.host.querySelectorAll('.booking-table tbody tr').length, 3);
  assert.equal(view.host.querySelector('.booking-table a.button').getAttribute('href'), `#/booking/${sampleId}?appointment=open`);
  assert.equal(view.host.querySelector('time[datetime="2026-12-20T13:00:00Z"]').closest('tr').querySelector('a.button').textContent, 'View booking');
  await view.click('Ready to Book');
  assert.equal(requests.at(-1).status, 'triaged');
  assert.equal(view.button('Ready to Book').getAttribute('aria-pressed'), 'true');
  assert.equal(view.host.querySelectorAll('.booking-table tbody tr').length, 1);
  await view.click('Filters');
  await view.change('Specialty', 'dermatology');
  await view.click('Apply filters');
  await view.click('Booked');
  assert.deepEqual({ status: requests.at(-1).status, specialty: requests.at(-1).specialty }, { status: 'booked', specialty: 'dermatology' });
  assert.equal(view.host.querySelectorAll('.booking-table tbody tr').length, 1);
  await view.change('Referral ID', 'invalid');
  await view.click('Find referral');
  assert.match(view.host.textContent, /Enter a valid referral ID/);
  await view.change('Referral ID', sampleId);
  await view.click('Find referral');
  assert.equal(view.window.location.hash, `#/booking/${sampleId}`);
});

test('report tabs preserve dates and show one report from the shared response, including loading, empty and error states', async (t) => {
  const { ReportsPage } = await vite.ssrLoadModule('/src/pages/ReportsPage.tsx');
  const first = deferred();
  const requests = [];
  const summary = {
    timezone: 'Europe/London', receivedFrom: '2026-03-01T00:00:00Z', receivedTo: '2026-04-01T00:00:00Z',
    months: [{ month: '2026-03', urgentOnTime: 2, urgentMissed: 1, urgentPending: 0, urgentUnknown: 0 }],
    volume: [], booking: [],
  };
  const api = {
    getOrganisationTimezone: async () => 'Europe/London',
    getReport: async (filters) => {
      requests.push(filters);
      if (requests.length === 1) return first.promise;
      if (requests.length === 3) throw new Error('disconnected');
      return {
        ...summary,
        volume: [{ month: '2026-03', specialty: 'cardiology', received: 3 }],
        booking: [{ specialty: 'cardiology', booked: 2, averageDays: 2.5 }],
      };
    },
  };
  const { host, click, change, window } = await mountElement(t, createElement(ReportsPage, { api }));
  const activePanel = () => host.querySelector('[role=tabpanel]:not([hidden])');
  const visibleReport = (title) => {
    assert.equal(host.querySelectorAll('[role=tab]').length, 3);
    assert.equal(host.querySelectorAll('[role=tabpanel]:not([hidden])').length, 1);
    assert.equal(activePanel().querySelector('h2').textContent, title);
    assert.equal(host.querySelector('[aria-selected=true]').getAttribute('aria-controls'), activePanel().id);
  };
  visibleReport('Urgent referrals by received month');
  assert.match(host.textContent, /Loading referral reports/);
  await act(async () => first.resolve(summary));
  assert.match(host.textContent, /No referrals received/);
  await click('Average booking time');
  visibleReport('Time from receipt to first booking');
  assert.match(activePanel().textContent, /No data for this report/);
  assert.equal(host.querySelectorAll('table').length, 0);
  assert.equal(requests.length, 1);
  assert.equal(host.querySelectorAll('input[type=date]').length, 0);
  await click('Apply Dates');
  const submitDates = () => act(async () => host.querySelector('dialog button[type=submit]').click());
  assert.equal(host.querySelector('dialog').open, true);
  await submitDates();
  assert.match(host.textContent, /Choose both dates/);
  await change('Start date', '2026-03-28');
  await change('End date', '2026-03-27');
  await submitDates();
  assert.ok(host.querySelector('dialog [role=alert]'));
  assert.equal(requests.length, 1);
  await change('End date', '2026-03-29');
  await submitDates();
  assert.equal(host.querySelector('dialog'), null);
  assert.match(host.querySelector('.report-date-range').textContent, /28 Mar 2026 to 29 Mar 2026/);
  assert.deepEqual(requests.at(-1), {
    receivedFrom: '2026-03-28T00:00:00.000Z', receivedTo: '2026-03-29T23:00:00.000Z',
  });
  assert.match(activePanel().textContent, /2\.50/);
  assert.equal(host.querySelectorAll('table').length, 1);
  await click('Referral volume by specialty');
  visibleReport('Referrals received by specialty');
  assert.deepEqual([...activePanel().querySelectorAll('tbody :is(th,td)')].map(cell => cell.textContent), ['Mar 2026', 'Cardiology', '3']);
  assert.equal(host.querySelectorAll('table').length, 1);
  const volumeTab = host.querySelector('[aria-selected=true]');
  await act(async () => volumeTab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
  visibleReport('Urgent referrals by received month');
  assert.match(activePanel().textContent, /Seen on time/);
  assert.equal(window.document.activeElement, host.querySelector('[aria-selected=true]'));
  await click('Apply Dates');
  const dates = () => [...host.querySelectorAll('dialog input')].map(field => field.value);
  assert.deepEqual(dates(), ['2026-03-28', '2026-03-29']);
  await change('Start date', '2026-03-15');
  await click('Cancel');
  assert.equal(host.querySelector('dialog'), null);
  await click('Apply Dates');
  assert.deepEqual(dates(), ['2026-03-28', '2026-03-29']);
  await change('End date', '2026-03-31');
  await act(async () => host.querySelector('dialog').dispatchEvent(new window.Event('cancel', { cancelable: true })));
  assert.equal(host.querySelector('dialog'), null);
  await click('Apply Dates');
  assert.deepEqual(dates(), ['2026-03-28', '2026-03-29']);
  await click('Cancel');
  assert.equal(requests.length, 2);
  await click('Reset dates');
  assert.deepEqual(requests.at(-1), {});
  assert.equal(host.querySelector('.report-date-range'), null);
  assert.match(activePanel().textContent, /Could not reach/);
  await click('Average booking time');
  assert.match(activePanel().textContent, /Could not reach/);
  assert.equal(requests.length, 3);
  await click('Try again');
  assert.equal(requests.length, 4);
  visibleReport('Time from receipt to first booking');
  assert.match(activePanel().textContent, /2\.50/);
});

test('large referral queues request only the selected cursor page and reset on size, filter and sort changes', async (t) => {
  const queries = [];
  t.mock.method(globalThis, 'fetch', async (path) => {
    const url = new URL(path, 'http://test.local');
    if (url.pathname === '/api/organisation-settings/timezone') return Response.json({ timezone: 'UTC' });
    assert.equal(url.pathname, '/api/referrals');
    const query = Object.fromEntries(url.searchParams);
    queries.push(query);
    const limit = Number(query.limit);
    assert.ok([10, 25, 50].includes(limit));
    const start = query.cursor ? Number(query.cursor.slice(7)) : 0;
    const total = query.status ? 53 : 200_000;
    const end = Math.min(start + limit, total);
    return Response.json({
      referrals: Array.from({ length: end - start }, (_, index) => ({
        id: `item-${start + index + 1}`, status: 'received', receivedAt: '2026-12-01T00:00:00Z',
      })),
      nextCursor: end < total ? `cursor-${end}` : null,
    });
  });
  const view = await mount(t, createApi('test-only', () => {}));
  const rows = () => view.host.querySelectorAll('tbody tr').length;
  assert.equal(rows(), 10);
  assert.equal(view.button('Previous').disabled, true);
  await view.click('Next');
  assert.equal(queries.at(-1).cursor, 'cursor-10');
  await view.change('Rows per page', '25');
  assert.equal(queries.at(-1).cursor, undefined);
  assert.equal(rows(), 25);
  await view.change('Rows per page', '50');
  assert.equal(rows(), 50);
  await view.click('Next');
  await view.click('Filters');
  await view.change('Status', 'booked');
  await view.click('Apply filters');
  assert.equal(queries.at(-1).cursor, undefined);
  assert.equal(queries.at(-1).status, 'booked');
  await view.click('Next');
  assert.equal(rows(), 3);
  assert.match(view.host.textContent, /Showing 51–53 results/);
  assert.equal(view.button('Next').disabled, true);
  await view.click('Previous');
  assert.equal(rows(), 50);
  await view.click('Next');
  await view.change('Sort by', 'updatedAt');
  assert.equal(queries.at(-1).cursor, undefined);
  assert.equal(queries.at(-1).sort, 'updatedAt');
  assert.doesNotMatch(view.host.textContent, /200,000|of 53 records/);
});

test('fixed-size staff and overdue cursor batches are sliced locally and fetched only at their boundary', async (t) => {
  const { UsersPage } = await vite.ssrLoadModule('/src/pages/UsersPage.tsx');
  const { OverduePage } = await vite.ssrLoadModule('/src/pages/OverduePage.tsx');
  for (const [name, Page, method, collection] of [
    ['staff', UsersPage, 'listUsers', 'users'], ['overdue', OverduePage, 'getOverdue', 'referrals'],
  ]) {
    await t.test(name, async (subtest) => {
      const cursors = [];
      const list = async (cursor) => {
        cursors.push(cursor ?? null);
        return {
          [collection]: Array.from({ length: cursor ? 12 : 100 }, (_, index) => ({
            id: 'row-' + index, name: 'Staff ' + index, email: 'staff@example.test', role: 'clinician',
            status: 'received', urgentDeadlineAt: '2026-12-01T00:00:00Z',
          })),
          nextCursor: cursor ? null : 'next-batch',
        };
      };
      const api = { [method]: method === 'listUsers' ? (_signal, cursor) => list(cursor) : list };
      const view = await mountElement(subtest, createElement(Page, { api, timezone: 'UTC', actorId: 'actor' }));
      const rows = () => view.host.querySelectorAll('.data-table tbody tr').length;
      assert.equal(rows(), 10);
      await view.change('Rows per page', '25');
      assert.equal(rows(), 25);
      await view.change('Rows per page', '50');
      await view.click('Next');
      assert.equal(rows(), 50);
      assert.deepEqual(cursors, [null]);
      await view.click('Next');
      assert.equal(rows(), 12);
      assert.match(view.host.textContent, /Showing 101–112 results/);
      assert.equal(view.button('Next').disabled, true);
      await view.click('Previous');
      assert.equal(rows(), 50);
      assert.match(view.host.textContent, /Showing 51–100 results/);
      await view.click('Next');
      await view.change('Rows per page', '10');
      assert.equal(rows(), 10);
      assert.equal(view.button('Previous').disabled, true);
      assert.deepEqual(cursors, [null, 'next-batch', null, 'next-batch', null]);
    });
  }
});

test('CSV export uses applied filters and sort and is visible only to Admins', async (t) => {
  const exports = [];
  const api = {
    getOrganisationTimezone: async () => 'UTC',
    listReferrals: async () => emptyPage,
    requestExport: async (filters, sort) => { exports.push({ filters, sort }); },
  };
  const view = await mount(t, api, 'admin');
  await view.change('Status', 'booked');
  assert.equal(view.button('Export CSV').disabled, true);
  await view.click('Apply filters');
  await view.click('Export CSV');
  assert.equal(exports[0].filters.status, 'booked');
  assert.deepEqual(exports[0].sort, { sort: 'receivedAt', direction: 'desc' });
  assert.equal(view.window.location.hash, '#/csv-exports');
});

test('staff user form validates timezone and handles server errors before displaying success', async (t) => {
  const { UsersPage } = await vite.ssrLoadModule('/src/pages/UsersPage.tsx');
  const target = { id: sampleId, name: 'Test Clinician', role: 'clinician', email: 'test@example.test', active: true, timezone: 'UTC' };
  let users = [];
  let attempts = 0;
  const pendingCreate = deferred();
  let listings = 0;
  const api = {
    listUsers: async () => {
      listings++;
      return { users, nextCursor: null };
    },
    createUser: async (fields) => {
      attempts++;
      if (attempts === 1) throw new Error('disconnected');
      await pendingCreate.promise;
      users = [{ ...target, ...fields }];
    },
    updateUser: async (_id, fields) => { users = [{ ...target, ...fields }]; },
  };
  const view = await mountElement(t, createElement(UsersPage, { api, actorId: 'actor' }));
  assert.match(view.host.textContent, /No users/);
  assert.equal(view.host.querySelector('dialog'), null);
  await view.click('Add user');
  assert.equal(view.host.querySelector('dialog').open, true);
  await view.click('Cancel');
  assert.equal(view.host.querySelector('dialog'), null);
  await view.click('Add user');
  const dialog = view.host.querySelector('dialog');
  const submit = dialog.querySelector('button[type=submit]');
  await view.change('Name', 'Test Clinician');
  await view.change('Email', target.email);
  await view.change('Timezone', 'Invalid/Timezone');
  await view.change('Initial password', 'test-fixture-password');
  await act(async () => submit.click());
  assert.match(view.host.textContent, /Enter an IANA timezone/);
  assert.equal(attempts, 0);
  await view.change('Timezone', 'UTC');
  await act(async () => submit.click());
  assert.match(view.host.textContent, /Could not reach/);
  assert.equal(dialog.open, true);
  await act(async () => {
    submit.click();
    dialog.querySelector('form').dispatchEvent(new view.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(attempts, 2);
  assert.equal(submit.disabled, true);
  const escape = new view.window.Event('cancel', { cancelable: true });
  await act(async () => dialog.dispatchEvent(escape));
  assert.equal(escape.defaultPrevented, true);
  assert.equal(dialog.open, true);
  assert.equal(listings, 1);
  await act(async () => pendingCreate.resolve());
  assert.equal(view.host.querySelector('dialog'), null);
  assert.equal(listings, 2);
  assert.match(view.host.textContent, /User created/);
  assert.equal(view.host.querySelectorAll('.data-table tbody tr').length, 1);
  await view.click('Edit');
  await view.change('Role', 'coordinator');
  await view.click('Save changes');
  assert.match(view.host.textContent, /Coordinator/);
});

test('editing staff uses the shared modal, discards cancelled edits, and sends only changed fields', async (t) => {
  const { UsersPage } = await vite.ssrLoadModule('/src/pages/UsersPage.tsx');
  const actor = { id: 'actor', name: 'Current admin', email: 'admin@example.test', timezone: 'UTC', role: 'admin', active: true };
  const target = { id: sampleId, name: 'Selected clinician', email: 'clinician@example.test', timezone: 'Europe/London', role: 'clinician', active: true };
  const gate = deferred();
  const writes = [];
  let users = [actor, target];
  let listings = 0;
  const view = await mountElement(t, createElement(UsersPage, { actorId: actor.id, api: {
    listUsers: async () => {
      listings++;
      return { users, nextCursor: null };
    },
    updateUser: async (id, fields) => {
      writes.push({ id, fields });
      if (writes.length === 1) throw new Error('disconnected');
      await gate.promise;
      users = users.map(user => user.id === id ? { ...user, ...fields } : user);
    },
  } }));
  const edit = (name) => act(async () => view.host.querySelector(`[aria-label="Edit ${name}"]`).click());
  await edit(actor.name);
  assert.ok(view.host.querySelector('dialog select').disabled);
  assert.ok(view.host.querySelector('dialog input[type=checkbox]').disabled);
  await view.click('Cancel');
  await edit(target.name);
  const selection = () => [...view.host.querySelectorAll('dialog :is(input,select)')].map(field =>
    field.type === 'checkbox' ? field.checked : field.value);
  assert.deepEqual(selection(), [target.name, target.email, target.timezone, target.role, true]);
  await view.change('Name', 'Discard this edit');
  await view.click('Cancel');
  assert.deepEqual(writes, []);
  await edit(target.name);
  assert.deepEqual(selection(), [target.name, target.email, target.timezone, target.role, true]);
  await view.change('Name', 'Updated clinician');
  await view.click('Save changes');
  const dialog = view.host.querySelector('dialog');
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, /Could not reach/);
  assert.equal(selection()[0], 'Updated clinician');
  await act(async () => {
    view.button('Save changes').click();
    dialog.querySelector('form').dispatchEvent(new view.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  const patch = { id: target.id, fields: { name: 'Updated clinician' } };
  assert.deepEqual(writes, [patch, patch]);
  assert.equal(listings, 1);
  assert.equal(view.button('Saving…').disabled, true);
  await act(async () => gate.resolve());
  assert.equal(view.host.querySelector('dialog'), null);
  assert.equal(listings, 2);
  assert.match(view.host.textContent, /User updated/);
  assert.equal(view.host.querySelectorAll('.data-table tbody tr').length, 2);
  assert.ok(view.host.querySelector('[aria-label="Edit Updated clinician"]'));
});

test('triage rule editor creates an automatic rejection rule and can disable it', async (t) => {
  const { TriageRulesPage } = await vite.ssrLoadModule('/src/pages/TriageRulesPage.tsx');
  let rules = [];
  let submitted;
  const api = {
    listRules: async () => ({ rules }),
    saveRule: async (_id, fields) => { submitted = fields; rules = [{ ...fields, id: sampleId, sortOrder: 1 }]; },
    enableRule: async (_id, enabled) => { rules = [{ ...rules[0], isEnabled: enabled }]; },
  };
  const view = await mountElement(t, createElement(TriageRulesPage, { api }));
  await view.click('Add Rule');
  assert.equal(view.host.querySelector('dialog').open, true);
  await view.change('Rule name', 'Out-of-area fixture');
  await view.change('Outcome', 'auto_reject');
  const reason = [...view.host.querySelectorAll('label')].find((item) => item.firstChild.textContent === 'Rejection reason').querySelector('textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(view.window.HTMLTextAreaElement.prototype, 'value').set.call(reason, 'Review outside area');
    reason.dispatchEvent(new view.window.Event('input', { bubbles: true }));
  });
  await view.click('Save rule');
  assert.match(view.host.textContent, /Add at least one condition/);
  await view.click('Add condition');
  await view.change('Value', 'urgent');
  await view.click('Save rule');
  assert.equal(submitted.outcomeType, 'auto_reject');
  assert.deepEqual(submitted.conditions, [{ field: 'urgency', operator: 'equals', value: 'urgent' }]);
  assert.equal(submitted.eligibleGroup, null);
  assert.equal(view.host.querySelector('dialog'), null);
  await act(async () => view.host.querySelector('[aria-label="Actions for Out-of-area fixture"]').click());
  await view.click('Deactivate');
  assert.match(view.host.textContent, /Rule disabled/);
});

test('triage dashboard filters existing rule data, shares reviewer names, and preserves rule actions and order', async (t) => {
  const { TriageRulesPage } = await vite.ssrLoadModule('/src/pages/TriageRulesPage.tsx');
  const reviewer = { id: 'reviewer', name: 'Named Clinician', email: 'reviewer@example.test', role: 'clinician', active: true };
  const fields = {
    description: null, conditionLogic: 'and', outcomeType: 'require_acceptances', requiredAcceptances: 1,
    priority: 'high', rejectionReason: null,
  };
  let rules = [
    { ...fields, id: 'named', name: 'Cardiology clinic', sortOrder: 10, isEnabled: true,
      eligibleGroup: 'named_users', eligibleUserIds: [reviewer.id],
      conditions: [{ field: 'specialty', operator: 'equals', value: 'cardiology' }] },
    { ...fields, id: 'admins', name: 'Admin referral review', sortOrder: 20, isEnabled: false,
      eligibleGroup: 'all_admins', eligibleUserIds: null, conditions: [] },
  ];
  let lists = 0;
  let reviewerLoads = 0;
  const reorder = [];
  const updates = [];
  const deletes = [];
  const view = await mountElement(t, createElement(TriageRulesPage, { api: {
    listRules: async () => { lists++; return { rules }; },
    listUsers: async () => { reviewerLoads++; return { users: [reviewer], nextCursor: null }; },
    saveRule: async (id, update) => {
      updates.push({ id, update });
      rules = rules.map(rule => rule.id === id ? { ...rule, ...update } : rule);
    },
    reorderRules: async (ids) => { reorder.push(ids); },
    enableRule: async (id, enabled) => {
      rules = rules.map(rule => rule.id === id ? { ...rule, isEnabled: enabled } : rule);
    },
    deleteRule: async (id) => { deletes.push(id); rules = rules.filter(rule => rule.id !== id); },
  }}));
  const cards = () => [...view.host.querySelectorAll('.triage-rule-card')].map(card => card.textContent);
  const counts = () => [...view.host.querySelectorAll('.triage-stats dd')].map(stat => stat.textContent);
  assert.deepEqual(counts(), ['2', '1', '1']);
  assert.equal(view.host.querySelector('.triage-action-menu'), null);
  assert.equal(view.host.querySelectorAll('.triage-card-summary').length, 2);
  assert.match(cards()[0], /Order 10.*Specialty equals Cardiology.*Named Clinician/);
  assert.match(cards()[1], /Order 20.*Matches all referrals.*All Admins/);
  await view.change('Search rules', '  CARDIOLOGY ');
  assert.equal(cards().length, 1);
  await view.change('Status', 'inactive');
  assert.equal(cards().length, 0);
  assert.match(view.host.textContent, /No rules match these filters/);
  await view.change('Search rules', '');
  assert.match(cards()[0], /Admin referral review/);
  assert.equal(lists, 1);
  const action = (name) => act(async () => view.host.querySelector(`[aria-label="${name}"]`).click());
  await action('Actions for Admin referral review');
  assert.equal(view.host.querySelector('[aria-label="Actions for Admin referral review"]').getAttribute('aria-expanded'), 'true');
  const moveUp = view.host.querySelector('[aria-label="Move Admin referral review up"]');
  await act(async () => {
    moveUp.focus();
    moveUp.dispatchEvent(new view.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  assert.equal(view.host.querySelector('.triage-action-menu'), null);
  assert.equal(view.window.document.activeElement.getAttribute('aria-label'), 'Actions for Admin referral review');
  await action('Actions for Admin referral review');
  await action('Move Admin referral review up');
  assert.deepEqual(reorder, [['admins', 'named']]);
  await action('Actions for Admin referral review');
  await view.click('Activate');
  assert.deepEqual(counts(), ['2', '2', '0']);
  await view.change('Status', 'all');
  await action('Actions for Cardiology clinic');
  await action('Edit Cardiology clinic');
  assert.equal(view.host.querySelector('dialog').open, true);
  assert.equal(view.host.querySelector('dialog input').value, 'Cardiology clinic');
  assert.equal(view.host.querySelector('dialog select[multiple]').value, reviewer.id);
  assert.equal(reviewerLoads, 1);
  await view.change('Rule name', 'Updated cardiology clinic');
  await view.click('Save rule');
  assert.deepEqual(updates.map(({ id, update }) => [id, update.name, update.conditions, update.eligibleUserIds]), [
    ['named', 'Updated cardiology clinic', [{ field: 'specialty', operator: 'equals', value: 'cardiology' }], [reviewer.id]],
  ]);
  assert.match(cards()[0], /Updated cardiology clinic/);
  let confirmDelete = false;
  view.window.confirm = () => confirmDelete;
  await action('Actions for Updated cardiology clinic');
  await view.click('Delete');
  assert.deepEqual(deletes, []);
  confirmDelete = true;
  await action('Actions for Updated cardiology clinic');
  await view.click('Delete');
  assert.deepEqual(deletes, ['named']);
  assert.deepEqual(counts(), ['1', '1', '0']);
});

test('Admin navigation exposes reporting and staff routes while direct coordinator navigation is denied', async (t) => {
  const calls = [];
  let role = 'admin';
  t.mock.method(globalThis, 'fetch', async (path) => {
    calls.push(path);
    if (path === '/api/auth/login') return Response.json({
      accessToken: role, user: { id: sampleId, organisationId: sampleId, role, name: 'Fixture', timezone: 'UTC' },
    });
    if (path === '/api/auth/logout') return Response.json({ status: 'logged_out' });
    if (path === '/api/users') return Response.json({ users: [], nextCursor: null });
    if (path === '/api/organisation-settings/timezone') return Response.json({ timezone: 'UTC' });
    if (path.startsWith('/api/referrals')) return Response.json(emptyPage);
    throw new Error('Unexpected request ' + path);
  });
  const view = await mountElement(t, createElement(App));
  async function signIn() {
    const form = view.host.querySelector('form');
    await act(async () => {
      form.querySelector('[name=email]').value = 'staff@example.test';
      form.querySelector('[name=password]').value = 'test-password';
      form.dispatchEvent(new view.window.Event('submit', { bubbles: true, cancelable: true }));
    });
  }
  async function navigate(path) {
    await act(async () => {
      view.window.location.hash = path;
      view.window.dispatchEvent(new view.window.Event('hashchange'));
    });
  }
  await signIn();
  assert.ok(view.host.querySelector('nav a[href="#/reports"]'));
  assert.ok(view.host.querySelector('nav a[href="#/users"]'));
  await navigate('/users');
  assert.match(view.host.textContent, /No users/);
  await view.click('Sign out');
  assert.equal(view.window.sessionStorage.length, 0);
  await view.render(createElement(App, { key: 'after-logout' }));
  assert.ok(view.host.querySelector('[name=email]'));
  role = 'coordinator';
  await signIn();
  assert.match(view.host.textContent, /Access restricted/);
  assert.equal(view.host.querySelector('nav a[href="#/reports"]'), null);
  await navigate('/reports');
  assert.match(view.host.textContent, /Access restricted/);
  assert.equal(calls.filter((path) => path === '/api/users').length, 1);
  assert.ok(!calls.some((path) => path.startsWith('/api/reports')));
});

test('a new app instance validates the stored credential before restoring the protected route and server role', async (t) => {
  const token = 'test-session-token';
  const user = { id: sampleId, organisationId: sampleId, role: 'admin', name: 'Fixture', timezone: 'UTC' };
  const check = deferred();
  let staffRequests = 0;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === '/api/auth/login') return Response.json({ accessToken: token, user });
    assert.equal(options.headers.get('Authorization'), 'Bearer ' + token);
    if (path === '/api/auth/me') return check.promise;
    if (path === '/api/users') {
      staffRequests++;
      return Response.json({ users: [], nextCursor: null });
    }
    throw new Error('Unexpected request ' + path);
  });
  const view = await mountElement(t, createElement(App, { key: 'initial' }));
  await act(async () => {
    view.window.location.hash = '/users';
    view.window.dispatchEvent(new view.window.Event('hashchange'));
    const form = view.host.querySelector('form');
    form.querySelector('[name=email]').value = 'staff@example.test';
    form.querySelector('[name=password]').value = 'test-password';
    form.dispatchEvent(new view.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.match(view.host.textContent, /Staff users/);
  assert.equal(staffRequests, 1);
  assert.equal(view.window.sessionStorage.length, 1);
  assert.equal(view.window.sessionStorage.getItem(view.window.sessionStorage.key(0)), token);

  await view.render(createElement(App, { key: 'reloaded' }));
  assert.match(view.host.textContent, /Checking your session/);
  assert.equal(view.host.querySelector('[name=email]'), null);
  assert.equal(staffRequests, 1);

  await act(async () => check.resolve(Response.json({ user: { ...user, role: 'coordinator' } })));
  assert.match(view.host.textContent, /Access restricted/);
  assert.equal(view.window.location.hash, '#/users');
  assert.equal(staffRequests, 1);
});

test('session restoration retains the credential on temporary failures, then clears it on expiry or revocation', async (t) => {
  const key = 'heron-referrals.access-token';
  const failures = [
    () => { throw new TypeError('Network unavailable'); },
    () => new Response(null, { status: 503 }),
    () => Response.json({ error: 'Invalid or expired token' }, { status: 401 }),
    () => Response.json({ error: 'Session is invalid or revoked' }, { status: 401 }),
  ];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, '/api/auth/me');
    assert.equal(options.headers.get('Authorization'), 'Bearer test-session-token');
    return failures.shift()();
  });
  const view = await mountElement(t, createElement(App, { key: 'initial' }));
  view.window.sessionStorage.setItem(key, 'test-session-token');
  await view.render(createElement(App, { key: 'reloaded' }));
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.match(view.host.textContent, /Could not check your session/);
    assert.equal(view.host.querySelector('[name=email]'), null);
    assert.equal(view.window.sessionStorage.getItem(key), 'test-session-token');
    await view.click('Try again');
  }
  assert.match(view.host.textContent, /Your session ended/);
  assert.equal(view.window.sessionStorage.getItem(key), null);
  view.window.sessionStorage.setItem(key, 'test-session-token');
  await view.render(createElement(App, { key: 'revoked' }));
  assert.match(view.host.textContent, /Your session ended/);
  assert.equal(view.window.sessionStorage.getItem(key), null);
  assert.equal(failures.length, 0);
});

test('ready export uses the authenticated download action and shows recoverable errors', async (t) => {
  const { ExportsPage } = await vite.ssrLoadModule('/src/pages/ExportsPage.tsx');
  let requests = 0;
  const api = {
    listExports: async () => ({ exports: [{
      id: sampleId, status: 'ready', rowCount: 42, createdAt: '2026-12-15T11:00:00Z', expiresAt: '2026-12-16T11:00:00Z',
    }] }),
    downloadExport: async (id, signal) => {
      assert.equal(id, sampleId);
      assert.equal(signal.aborted, false);
      requests++;
      if (requests === 1) throw new Error('network failure');
      return new Blob(['referral_id\r\n'], { type: 'text/csv' });
    },
  };
  const view = await mountElement(t, createElement(ExportsPage, { api, timezone: 'UTC' }));
  const link = t.mock.method(view.window.HTMLAnchorElement.prototype, 'click', function () {
    assert.equal(this.download, 'heron-referrals.csv');
  });
  assert.equal(view.host.querySelector('.data-table tbody tr')?.cells[2].textContent, '42');
  assert.match(view.host.querySelector('.data-table tbody tr')?.cells[3].textContent, /16 Dec 2026/);
  await view.click('Download CSV');
  assert.match(view.host.textContent, /Could not reach/);
  await view.click('Download CSV');
  assert.equal(link.mock.callCount(), 1);
});

test('referral detail sections show extracted fields and stored rule with role-specific notes control', async (t) => {
  const { ReferralDetailSections } = await vite.ssrLoadModule('/src/components/ReferralDetailSections.tsx');
  const details = {
    referral: { id: sampleId, receivedAt: '2026-12-15T00:30:00Z', decidingRuleName: 'Archived rule', reviewerNames: ['Alex Reviewer'] },
    document: { id: 'letter', originalFilename: 'letter.pdf', processingStatus: 'completed' },
    extraction: { patientName: 'Extracted Patient', patientNameConfidence: 0.95, patientDob: '1990-12-15' },
    workflowEvents: [],
  };
  const api = {};
  const render = (values, canReadNotes) => createElement(ReferralDetailSections, {
    api, details: values, timezone: 'Europe/London', canReadNotes,
  });
  const view = await mountElement(t, render(details, false));
  assert.match(view.host.textContent, /Extracted Patient.*95% confidence/);
  assert.match(view.host.textContent, /15 Dec 1990/);
  assert.match(view.host.textContent, /Archived rule.*Alex Reviewer/);
  assert.doesNotMatch(view.host.textContent, /View private triage notes/);
  await view.render(render({
    ...details, extraction: null, document: { ...details.document, processingStatus: 'failed' },
  }, true));
  assert.match(view.host.textContent, /Failed/);
  assert.doesNotMatch(view.host.textContent, /95% confidence/);
  assert.match(view.host.textContent, /View private triage notes/);
});

test('clinical actions require a current eligible referral and block a repeat while a decision saves', async (t) => {
  const { ClinicalActions } = await vite.ssrLoadModule('/src/components/ClinicalActions.tsx');
  const pending = deferred();
  const calls = [];
  const api = { recordTriageDecision: (...args) => { calls.push(args); return pending.promise; } };
  let refreshes = 0;
  const refresh = () => { refreshes++; };
  const current = { id: sampleId, version: 4, submissionRound: 2, canDecide: true };
  const render = (referral) => createElement(ClinicalActions, { referral, api, refresh });
  const view = await mountElement(t, render({ ...current, canDecide: false }));
  assert.equal(view.button('Accept'), undefined);
  await view.render(render(current));
  await view.click('Reject');
  assert.equal(view.button('Confirm reject').disabled, true);
  await view.click('Cancel');
  await view.click('Accept');
  await view.render(render({ ...current, version: 5 }));
  assert.equal(view.button('Confirm accept').disabled, true);
  await view.click('Cancel');
  await view.click('Accept');
  await view.click('Confirm accept');
  assert.equal(view.button('Saving…').disabled, true);
  assert.deepEqual(calls.map((args) => args.slice(0, 5)), [[sampleId, 'accept', 2, 5, '']]);
  await act(async () => pending.resolve());
  assert.equal(refreshes, 1);
  assert.match(view.host.textContent, /Triage decision saved/);
  assert.equal(view.button('Accept'), undefined);
});

test('Admin reassignment uses current candidate options and blocks saving after a referral update', async (t) => {
  const { ReferralReassignment } = await vite.ssrLoadModule('/src/components/ReferralReassignment.tsx');
  const requests = [];
  const api = {
    getReassignmentOptions: async () => ({
      candidates: [{ id: 'reviewer', name: 'New reviewer', email: 'reviewer@example.test', role: 'clinician' }],
      remainingVotes: 1, version: 4, submissionRound: 2,
    }),
    reassignReferral: async (...args) => { requests.push(args); },
  };
  let refreshes = 0;
  const refresh = () => { refreshes++; };
  const current = { id: sampleId, canReassign: true, reviewerGroup: 'named_users', reviewerNames: ['Current reviewer'],
    version: 4, submissionRound: 2 };
  const render = (referral) => createElement(ReferralReassignment, { api, referral, refresh });
  const view = await mountElement(t, render({ ...current, canReassign: false }));
  assert.equal(view.button('Reassign reviewers'), undefined);
  await view.render(render(current));
  await view.click('Reassign reviewers');
  assert.match(view.host.textContent, /Current assignment · Current reviewer/);
  assert.equal(view.button('Save assignment').disabled, true);
  await act(async () => view.host.querySelector('input[type=checkbox]').click());
  assert.equal(view.button('Save assignment').disabled, false);
  await view.render(render({ ...current, version: 5 }));
  assert.equal(view.button('Save assignment').disabled, true);
  await view.click('Cancel');
  await view.render(render(current));
  await view.click('Reassign reviewers');
  await view.change('Reviewer group', 'all_clinicians');
  await view.click('Save assignment');
  assert.deepEqual(requests.map(([id, body]) => [id, body]), [[sampleId, {
    expectedVersion: 4, expectedSubmissionRound: 2, eligibleGroup: 'all_clinicians', eligibleUserIds: [],
  }]]);
  assert.equal(refreshes, 1);
  assert.match(view.host.textContent, /Reviewers reassigned/);
});

test('a live hold reopens intake after submission without navigating away', async (t) => {
  const { ReferralIntakePage } = await vite.ssrLoadModule('/src/pages/ReferralIntakePage.tsx');
  const { ReferralLiveProvider } = await vite.ssrLoadModule('/src/app/live.tsx');
  const socket = fakeSocket();
  let referral = {
    id: sampleId, status: 'received', submissionRound: 0, version: 4,
    urgency: 'routine', specialty: 'cardiology', urgencyConfirmed: true, specialtyConfirmed: true,
    reviewerNames: [],
  };
  const api = {
    getReferral: async () => ({ referral, patient: { fullName: 'Fixture Patient' }, document: null, extraction: null }),
    getSubmissionHistory: async () => ({ rounds: [] }),
    submitReferral: async () => {
      referral = { ...referral, status: 'awaiting_triage', version: 5, submissionRound: 1 };
      return { status: 'awaiting_triage', submissionRound: 1, evaluation: { matchedRuleName: 'Fixture rule' } };
    },
  };
  const { host, click, button } = await mountElement(t, createElement(ReferralLiveProvider, {
    token: 'test-token', expire() {}, connect: () => socket,
  }, createElement(ReferralIntakePage, { api, id: sampleId })));
  await click('Submit referral');
  await click('Submit for triage');
  assert.match(host.textContent, /Referral sent to triage/);
  referral = { ...referral, status: 'on_hold', version: 6, onHoldComment: 'More information needed' };
  await act(async () => {
    socket.receive('referral.updated', { referralId: sampleId, version: 6, eventId: eventId(12) });
    await tickLive();
  });
  assert.doesNotMatch(host.textContent, /Referral sent to triage/);
  assert.match(host.textContent, /More information needed/);
  assert.equal(button('Resubmit referral').disabled, false);
});
