export function formatInstant(instant: string, timezone: string) {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(undefined, { ...options, timeZone: timezone });
  } catch {
    formatter = new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
  }
  return formatter.format(new Date(instant));
}

export function label(value: string | null) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ') : 'Not recorded';
}

export const referralIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
