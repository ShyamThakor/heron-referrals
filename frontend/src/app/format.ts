import { Temporal } from '@js-temporal/polyfill';

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const calendarDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

function calendarDate({ day, month, year }: { day: number; month: number; year: number }) {
  return `${day} ${months[month - 1]} ${year}`;
}

export function formatDate(value: string | null | undefined) {
  if (!value || !calendarDatePattern.test(value)) return '—';
  try {
    return calendarDate(Temporal.PlainDate.from(value));
  } catch {
    return '—';
  }
}

export function formatMonth(value: string | null | undefined) {
  if (!value || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return '—';
  return `${months[Number(value.slice(5)) - 1]} ${value.slice(0, 4)}`;
}

export function instantParts(value: string | null | undefined, timezone?: string) {
  if (!value || !timestampPattern.test(value) || !timezone) return undefined;
  try {
    const local = Temporal.Instant.from(value).toZonedDateTimeISO(timezone);
    const hour = local.hour % 12 || 12;
    const minute = String(local.minute).padStart(2, '0');
    return { date: calendarDate(local), time: `${hour}:${minute} ${local.hour < 12 ? 'AM' : 'PM'}` };
  } catch {
    return undefined;
  }
}

export function formatInstant(value: string | null | undefined, timezone?: string) {
  const parts = instantParts(value, timezone);
  return parts ? `${parts.date}, ${parts.time}` : '—';
}

export function formatAuditDetails(details: Record<string, unknown>, timezone?: string) {
  return JSON.stringify(details, (_key, value: unknown) => {
    if (typeof value !== 'string') return value;
    if (calendarDatePattern.test(value)) return formatDate(value);
    if (timestampPattern.test(value)) return formatInstant(value, timezone);
    return value;
  }, 2);
}

export function label(value: string | null) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ') : 'Not recorded';
}

export const referralIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
