import { instantParts } from '../app/format';

export function Timestamp({ value, timezone }: { value?: string | null; timezone?: string }) {
  const parts = instantParts(value, timezone);
  if (!parts) return <>—</>;

  return <time className="table-timestamp" dateTime={value ?? undefined}>
    {parts.date}<span className="table-timestamp-time">{' '}{parts.time}</span>
  </time>;
}
