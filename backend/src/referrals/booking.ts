import { Temporal } from '@js-temporal/polyfill';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, ReferralStatus } from '../db/types.js';
import { getOrganisationSettings } from '../organisations/settings.js';
import { calculateBusinessDeadline } from './business-hours.js';
import { canTransitionReferralStatus } from './workflow.js';

const UNBOOKED_STATUSES: ReferralStatus[] = ['received', 'awaiting_triage', 'on_hold', 'triaged'];

export async function deadlineFromReceipt(db: Kysely<Database>, organisationId: string, receivedAt: Date) {
  const settings = await getOrganisationSettings(db, organisationId);
  return calculateBusinessDeadline(receivedAt, settings.timezone, settings.urgentDeadlineBusinessHours);
}

export function bookingDetails(
  row: { urgent_deadline_at: Date | null; booked_at: Date | null; appointment_at: Date | null; status: ReferralStatus },
  now = new Date(),
) {
  const deadline = row.urgent_deadline_at ?? null;
  const bookedAt = row.booked_at ?? null;
  const appointmentAt = row.appointment_at ?? null;
  return {
    urgentDeadlineAt: deadline,
    bookedAt,
    appointmentAt,
    bookedAfterDeadline: Boolean(deadline && bookedAt && bookedAt > deadline),
    appointmentAfterDeadline: Boolean(deadline && appointmentAt && appointmentAt > deadline),
    overdue: Boolean(deadline && !bookedAt && UNBOOKED_STATUSES.includes(row.status) && now > deadline),
  };
}

export class BookingError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409) {
    super(message);
  }
}

function parseAppointment(value: unknown): Date {
  if (typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    try {
      const date = new Date(Temporal.Instant.from(value).epochMilliseconds);
      const year = date.getUTCFullYear();
      if (year >= 1000 && year <= 9999) return date;
    } catch {
      // Invalid calendar date or offset.
    }
  }
  throw new BookingError('appointmentAt must be an ISO date and time with an explicit UTC offset', 400);
}

export class BookingService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async listOverdue(organisationId: string, cursor?: unknown) {
    const now = this.now();
    let query = this.db.selectFrom('referrals').select(['id', 'urgent_deadline_at', 'status', 'version'])
      .where('organisation_id', '=', organisationId).where('urgent_deadline_at', '<', now)
      .where('status', 'in', UNBOOKED_STATUSES).where('booked_at', 'is', null);
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(cursor)) {
        throw new BookingError('Invalid overdue cursor', 400);
      }
      const [instant, id, extra] = Buffer.from(cursor, 'base64url').toString().split('|');
      if (!id || !/^[a-f0-9-]{36}$/i.test(id) || extra !== undefined) {
        throw new BookingError('Invalid overdue cursor', 400);
      }
      const deadline = parseAppointment(instant);
      query = query.where((eb) => eb.or([
        eb('urgent_deadline_at', '>', deadline),
        eb.and([eb('urgent_deadline_at', '=', deadline), eb('id', '>', id)]),
      ]));
    }
    const rows = await query.orderBy('urgent_deadline_at').orderBy('id').limit(101).execute();
    const last = rows.length > 100 ? rows[99] : undefined;
    return {
      referrals: rows.slice(0, 100).map((row) => ({
        id: row.id, urgentDeadlineAt: row.urgent_deadline_at, status: row.status, version: row.version,
      })),
      nextCursor: last?.urgent_deadline_at
        ? Buffer.from(`${last.urgent_deadline_at.toISOString()}|${last.id}`).toString('base64url') : null,
    };
  }

  async book(auth: AuthenticatedUser, id: string, input: { expectedVersion?: unknown; appointmentAt?: unknown }) {
    const version = input.expectedVersion;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new BookingError('expectedVersion must be a positive integer', 400);
    }
    const appointmentAt = parseAppointment(input.appointmentAt);
    return this.db.transaction().execute(async (trx) => {
      const referral = await trx.selectFrom('referrals')
        .select(['status', 'version', 'urgent_deadline_at'])
        .where('organisation_id', '=', auth.organisationId).where('id', '=', id)
        .forUpdate().executeTakeFirst();
      if (!referral) throw new BookingError('Referral not found', 404);
      if (referral.version !== version) throw new BookingError('Referral was modified; reload and try again', 409);
      if (!canTransitionReferralStatus(referral.status, 'booked')) {
        throw new BookingError('Referral must be triaged or booked before scheduling an appointment', 409);
      }
      const now = this.now();
      const updated = {
        urgent_deadline_at: referral.urgent_deadline_at,
        status: 'booked' as const,
        booked_at: now,
        appointment_at: appointmentAt,
      };
      const details = bookingDetails(updated, now);
      await trx.updateTable('referrals').set({ ...updated, version: version + 1 })
        .where('organisation_id', '=', auth.organisationId).where('id', '=', id).execute();
      await this.audit.recordForUser(auth, {
        action: referral.status === 'booked' ? 'referral.rebooked' : 'referral.booked',
        entityType: 'referral', entityId: id, createdAt: now,
        details: {
          bookedAfterDeadline: details.bookedAfterDeadline, appointmentAfterDeadline: details.appointmentAfterDeadline,
        },
      }, trx);
      return { id, status: updated.status, version: version + 1, ...details };
    });
  }
}
