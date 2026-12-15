import { Temporal } from '@js-temporal/polyfill';

export const DEFAULT_DEADLINE_HOURS = 48;
export const DEFAULT_ORGANISATION_TIMEZONE = 'UTC';
export const MAX_DEADLINE_HOURS = 8_760;

const OPEN = Temporal.PlainTime.from('08:00');
const CLOSE = Temporal.PlainTime.from('18:00');
const HOUR_MS = 3_600_000;

export function isDeadlineDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_DEADLINE_HOURS;
}

export function isOrganisationTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64 || !/^[a-zA-Z][a-zA-Z0-9_+/-]*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function calculateBusinessDeadline(receivedAt: Date, timeZone: string, hours: number): Date {
  if (!isDeadlineDuration(hours)) throw new RangeError('Invalid business-hour deadline duration');
  const start = receivedAt.getTime();
  let day = Temporal.Instant.fromEpochMilliseconds(start).toZonedDateTimeISO(timeZone).toPlainDate();
  let remaining = hours * HOUR_MS;

  while (true) {
    if (day.dayOfWeek <= 5) {
      const opening = day.toZonedDateTime({ timeZone, plainTime: OPEN }).epochMilliseconds;
      const closing = day.toZonedDateTime({ timeZone, plainTime: CLOSE }).epochMilliseconds;
      const cursor = Math.max(start, opening);
      const available = closing - cursor;
      if (available > 0) {
        if (remaining <= available) return new Date(cursor + remaining);
        remaining -= available;
      }
    }
    day = day.add({ days: 1 });
  }
}
