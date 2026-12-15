import assert from 'node:assert/strict';
import { it } from 'node:test';
import { calculateBusinessDeadline, isDeadlineDuration, isOrganisationTimezone } from '../../src/referrals/business-hours.js';

const cases = [
  ['48 hours from Monday morning', '2026-01-05T09:00:00Z', 48, '2026-01-09T17:00:00Z'],
  ['Monday before opening', '2026-01-05T06:00:00Z', 2, '2026-01-05T10:00:00Z'],
  ['Monday after closing', '2026-01-05T19:00:00Z', 2, '2026-01-06T10:00:00Z'],
  ['Friday evening', '2026-01-09T19:00:00Z', 2, '2026-01-12T10:00:00Z'],
  ['Saturday', '2026-01-10T12:00:00Z', 2, '2026-01-12T10:00:00Z'],
  ['Sunday', '2026-01-11T12:00:00Z', 2, '2026-01-12T10:00:00Z'],
  ['exact opening and exact exhaustion at closing', '2026-01-05T08:00:00Z', 10, '2026-01-05T18:00:00Z'],
  ['exact closing', '2026-01-05T18:00:00Z', 1, '2026-01-06T09:00:00Z'],
  ['partial business hour with milliseconds', '2026-01-05T17:30:00.625Z', 1, '2026-01-06T08:30:00.625Z'],
] as const;

for (const [name, start, hours, expected] of cases) {
  it(name, () => assert.equal(calculateBusinessDeadline(new Date(start), 'UTC', hours).getTime(), Date.parse(expected)));
}

it('uses the organisation timezone including half-hour offsets', () => {
  const start = new Date('2026-01-05T02:00:00Z');
  assert.equal(calculateBusinessDeadline(start, 'Asia/Kolkata', 2).toISOString(), '2026-01-05T04:30:00.000Z');
  assert.equal(calculateBusinessDeadline(start, 'America/New_York', 2).toISOString(), '2026-01-05T15:00:00.000Z');
});

it('uses the Monday offset after spring and fall DST transitions', () => {
  for (const [start, end] of [
    ['2026-03-06T22:00:00Z', '2026-03-09T13:00:00Z'],
    ['2026-10-30T21:00:00Z', '2026-11-02T14:00:00Z'],
  ]) {
    assert.equal(calculateBusinessDeadline(new Date(start), 'America/New_York', 2).getTime(), Date.parse(end));
  }
});

it('rejects zero, negative, fractional, unbounded and nonnumeric settings', () => {
  for (const invalid of [0, -1, 1.5, 8761, Infinity, NaN]) {
    assert.equal(isDeadlineDuration(invalid), false);
    assert.throws(() => calculateBusinessDeadline(new Date(), 'UTC', invalid), RangeError);
  }
  assert.equal(isDeadlineDuration('48'), false);
  assert.equal(isOrganisationTimezone('+05:30'), false);
  assert.equal(isOrganisationTimezone('Unknown/Location'), false);
});
