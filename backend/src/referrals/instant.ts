import { Temporal } from '@js-temporal/polyfill';

export function parseReferralInstant(value: unknown): Date | undefined {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return;

  try {
    const date = new Date(Temporal.Instant.from(value).epochMilliseconds);
    const year = date.getUTCFullYear();
    if (year >= 1000 && year <= 9999) return date;
  } catch {
    // Invalid calendar date or offset.
  }
}
