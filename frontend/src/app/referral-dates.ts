import { Temporal } from '@js-temporal/polyfill';

function parseDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Enter a valid calendar date.');
  try {
    const day = Temporal.PlainDate.from(value);
    if (day.year >= 1000 && day.year <= 9999) return day;
  } catch {
    // Reject invalid calendar dates.
  }
  throw new Error('Enter a valid calendar date.');
}

export function isOrganisationTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function receivedDateBounds(from: string, through: string, zone?: string) {
  if (!from && !through) return {};
  if (!isOrganisationTimezone(zone)) throw new Error('Organisation timezone is unavailable.');
  const start = from ? parseDay(from) : undefined;
  const last = through ? parseDay(through) : undefined;
  if (start && last && Temporal.PlainDate.compare(start, last) > 0) {
    throw new Error('The through date must be on or after the from date.');
  }

  for (const day of [start, last]) {
    if (day && !day.toZonedDateTime(zone).toPlainDate().equals(day)) {
      throw new Error('One of the selected days does not exist in this timezone.');
    }
  }
  const boundary = (day: Temporal.PlainDate) => {
    const time = day.toZonedDateTime(zone).toInstant().toString({ fractionalSecondDigits: 3 });
    if (!/^[1-9]\d{3}-/.test(time)) throw new Error('This date is outside the supported range.');
    return time;
  };
  return {
    receivedFrom: start ? boundary(start) : undefined,
    receivedTo: last ? boundary(last.add({ days: 1 })) : undefined,
  };
}
