import { sql, type Kysely } from 'kysely';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database } from '../db/types.js';
import type { ReferralListQuery } from '../referrals/list-query.js';
import { filteredReferrals } from '../referrals/list-service.js';

export const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
export const MAX_EXPORT_ROWS = 1_000_000;
export const CSV_HEADER = 'referral_id,received_at,updated_at,status,urgency,specialty,referring_practice,triaged_at,booked_at,appointment_at,seen_at,urgent_deadline_at\r\n';

export function csvCell(input: string | Date | null): string {
  if (input === null) return '""';
  const text = input instanceof Date ? input.toISOString() : input;
  // An explicit textual prefix survives spreadsheet save/reopen and leaves the database value untouched.
  const safe = /^[\s\p{Cf}]*[=+\-@＝＋－＠\t\r\n]/u.test(text) ? 'Text: ' + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function csvQuery(db: Kysely<Database>, auth: AuthenticatedUser, query: ReferralListQuery) {
  const sort = query.sort === 'updatedAt' ? 'updated_at' : 'received_at';
  return filteredReferrals(db, auth, query.filters)
    .select(['id', 'received_at', 'updated_at', 'status', 'urgency', 'specialty', 'referring_practice',
      'triaged_at', 'booked_at', 'appointment_at', 'seen_at', 'urgent_deadline_at'])
    .orderBy(sort, query.direction).orderBy('id', query.direction)
    .modifyFront(sql`/*+ MAX_EXECUTION_TIME(120000) */`)
    .limit(MAX_EXPORT_ROWS + 1);
}

export class CsvSizeError extends Error {}

export async function* csvLines(
  db: Kysely<Database>, auth: AuthenticatedUser, query: ReferralListQuery, metrics: { rows: number; bytes: number },
  signal: AbortSignal,
) {
  metrics.bytes = Buffer.byteLength(CSV_HEADER);
  yield CSV_HEADER;
  for await (const row of csvQuery(db, auth, query).stream()) {
    signal.throwIfAborted();
    const line = [row.id, row.received_at, row.updated_at, row.status, row.urgency, row.specialty, row.referring_practice,
      row.triaged_at, row.booked_at, row.appointment_at, row.seen_at, row.urgent_deadline_at].map(csvCell).join(',') + '\r\n';
    metrics.rows++;
    metrics.bytes += Buffer.byteLength(line);
    if (metrics.rows > MAX_EXPORT_ROWS || metrics.bytes > MAX_EXPORT_BYTES) throw new CsvSizeError('Export is too large');
    yield line;
  }
  signal.throwIfAborted();
}
