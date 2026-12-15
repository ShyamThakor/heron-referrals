import { Temporal } from '@js-temporal/polyfill';
import { sql, type Kysely } from 'kysely';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, ReferralSpecialty } from '../db/types.js';
import { getOrganisationSettings } from '../organisations/settings.js';
import { ReferralListError, type ReferralListQuery } from '../referrals/list-query.js';
import { filteredReferrals } from '../referrals/list-service.js';

export function reportPeriod(zone: string, now: Date, start?: Date, end?: Date) {
  if (Boolean(start) !== Boolean(end)) throw new ReferralListError('Select both report date boundaries');
  const local = (date: Date) => Temporal.Instant.fromEpochMilliseconds(+date).toZonedDateTimeISO(zone).toPlainDate();
  const atStart = (day: Temporal.PlainDate) => new Date(day.toZonedDateTime(zone).epochMilliseconds);
  const today = local(now);
  const from = start ?? atStart(today.with({ day: 1 }).subtract({ months: 11 }));
  const to = end ?? atStart(today.add({ days: 1 }));
  if (from >= to) throw new ReferralListError('Invalid report date range');

  let month = local(from).with({ day: 1 });
  const last = local(new Date(+to - 1)).with({ day: 1 });
  const months: { month: string; end: Date }[] = [];
  while (Temporal.PlainDate.compare(month, last) <= 0) {
    if (months.length === 120) throw new ReferralListError('Select a range of at most 120 calendar months');
    const next = month.add({ months: 1 });
    months.push({ month: month.toPlainYearMonth().toString(), end: atStart(next) });
    month = next;
  }
  return { from, to, months };
}

export class ReportsService {
  constructor(private readonly db: Kysely<Database>, private readonly clock = () => new Date()) {}

  async referralSummary(auth: AuthenticatedUser, filters: ReferralListQuery['filters']) {
    const now = this.clock();
    const { timezone } = await getOrganisationSettings(this.db, auth.organisationId);
    const period = reportPeriod(timezone, now, filters.receivedFrom, filters.receivedTo);
    const rows = await referralReportQuery(this.db, auth, filters, period, now).execute();
    return summarizeReport(timezone, period, rows);
  }
}

export function referralReportQuery(
  db: Kysely<Database>, auth: AuthenticatedUser, filters: ReferralListQuery['filters'],
  period: ReturnType<typeof reportPeriod>, now: Date,
) {
  const buckets = period.months.slice(0, -1).map(({ month, end }) =>
    sql`when referrals.received_at < ${end} then ${month}`);
  const month = buckets.length
    ? sql<string>`case ${sql.join(buckets, sql` `)} else ${period.months.at(-1)!.month} end`
    : sql<string>`${period.months[0].month}`;

  const firstBookings = db.selectFrom('audit_logs')
    .select(['entity_id', (eb) => eb.fn.min('created_at').as('first_booked_at')])
    .where('organisation_id', '=', auth.organisationId).where('entity_type', '=', 'referral')
    .where('action', '=', 'referral.booked').groupBy('entity_id').as('first_bookings');
  const bookedAt = sql`coalesce(first_bookings.first_booked_at, referrals.booked_at)`;

  return filteredReferrals(db, auth, {
    ...filters, receivedFrom: period.from, receivedTo: period.to,
  }).leftJoin(firstBookings, (join) => join.onRef('first_bookings.entity_id', '=', 'referrals.id')).select([
    month.as('month'), 'referrals.specialty',
    sql<number>`count(*)`.as('received'),
    sql<number>`sum(case when urgency = 'urgent' then 1 else 0 end)`.as('urgent'),
    sql<number>`sum(case when urgency = 'urgent' and seen_at <= urgent_deadline_at then 1 else 0 end)`.as('on_time'),
    sql<number>`sum(case when urgency = 'urgent' and urgent_deadline_at is not null
      and (seen_at > urgent_deadline_at or (seen_at is null and status <> 'seen' and urgent_deadline_at < ${now}))
      then 1 else 0 end)`.as('missed'),
    sql<number>`sum(case when urgency = 'urgent' and (urgent_deadline_at is null or (status = 'seen' and seen_at is null))
      then 1 else 0 end)`.as('unknown_timing'),
    sql<number>`count(case when ${bookedAt} >= received_at then 1 end)`.as('booked'),
    sql<number | null>`sum(case when ${bookedAt} >= received_at
      then timestampdiff(microsecond, received_at, ${bookedAt}) end)`.as('booking_micros'),
  ]).groupBy(['month', 'referrals.specialty']).orderBy('month').orderBy('referrals.specialty');
}

interface AggregateRow {
  month: string;
  specialty: ReferralSpecialty | null;
  received: number;
  urgent: number;
  on_time: number;
  missed: number;
  unknown_timing: number;
  booked: number;
  booking_micros: number | null;
}

export function summarizeReport(timezone: string, period: ReturnType<typeof reportPeriod>, rows: AggregateRow[]) {
  const monthly = new Map(period.months.map(({ month }) => [month,
    { month, urgentOnTime: 0, urgentMissed: 0, urgentPending: 0, urgentUnknown: 0 }]));
  const specialty = new Map<ReferralSpecialty | null, { booked: number; bookingMicros: number }>();
  for (const row of rows) {
    const bucket = monthly.get(row.month)!;
    bucket.urgentOnTime += Number(row.on_time);
    bucket.urgentMissed += Number(row.missed);
    bucket.urgentUnknown += Number(row.unknown_timing);
    bucket.urgentPending += Number(row.urgent) - Number(row.on_time) - Number(row.missed) - Number(row.unknown_timing);
    const totals = specialty.get(row.specialty) ?? { booked: 0, bookingMicros: 0 };
    totals.booked += Number(row.booked);
    totals.bookingMicros += Number(row.booking_micros);
    specialty.set(row.specialty, totals);
  }
  return {
    timezone, receivedFrom: period.from, receivedTo: period.to, months: [...monthly.values()],
    volume: rows.map(({ month, specialty, received }) => ({ month, specialty, received: Number(received) })),
    booking: [...specialty].map(([specialty, { booked, bookingMicros }]) => ({
      specialty, booked, averageDays: booked ? bookingMicros / booked / 86_400_000_000 : null,
    })),
  };
}
