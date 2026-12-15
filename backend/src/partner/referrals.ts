import type { NotificationEvents } from '../notifications/events.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Kysely, Selectable } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { Database, ReferralsTable } from '../db/types.js';
import { recordAttendance } from '../referrals/attendance.js';
export { AttendanceConflict as PartnerReferralConflict } from '../referrals/attendance.js';
import { PartnerInputError, readId, type readListQuery } from './input.js';
import type { PartnerIdentity } from './keys.js';

const columns = [
  'id', 'status', 'specialty', 'urgency', 'external_reference', 'received_at', 'updated_at',
  'appointment_at', 'appointment_reference', 'seen_at',
] as const;

type Row = Pick<Selectable<ReferralsTable>, typeof columns[number]>;
type ListQuery = ReturnType<typeof readListQuery>;

function publicReferral(row: Row) {
  return {
    id: row.id,
    status: row.status,
    specialty: row.specialty,
    urgency: row.urgency,
    externalReference: row.external_reference,
    receivedAt: row.received_at,
    updatedAt: row.updated_at,
    appointmentAt: row.appointment_at,
    appointmentReference: row.appointment_reference,
    seenAt: row.seen_at,
  };
}

export class PartnerReferrals {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly cursorSecret: string,
    private readonly now = () => new Date(),
    private readonly notifications?: NotificationEvents,
  ) {}

  private sign(payload: string, actor: PartnerIdentity, query: ListQuery) {
    return createHmac('sha256', this.cursorSecret)
      .update(JSON.stringify(['heron/partner/referrals/v1', actor.organisationId, actor.partnerKeyId,
        query.state, query.changedSince, payload])).digest('base64url');
  }

  async list(actor: PartnerIdentity, query: ListQuery) {
    let rowsQuery = this.db.selectFrom('referrals').select(columns)
      .where('organisation_id', '=', actor.organisationId);
    if (query.state) rowsQuery = rowsQuery.where('status', '=', query.state);
    if (query.changedSince) rowsQuery = rowsQuery.where('updated_at', '>=', query.changedSince);
    if (query.cursor) {
      const [payload, signature] = query.cursor.split('.');
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(this.sign(payload, actor, query)))) {
        throw new PartnerInputError('Invalid cursor');
      }
      const [timestamp, rawId] = Buffer.from(payload, 'base64url').toString('utf8').split('|');
      const updated = new Date(timestamp);
      const id = readId(rawId);
      rowsQuery = rowsQuery.where((eb) => eb.or([
        eb('updated_at', '>', updated),
        eb.and([eb('updated_at', '=', updated), eb('id', '>', id)]),
      ]));
    }
    const rows = await rowsQuery.orderBy('updated_at').orderBy('id').limit(query.limit + 1).execute();
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    let nextCursor: string | null = null;
    if (last && rows.length > query.limit) {
      const payload = Buffer.from(last.updated_at.toISOString() + '|' + last.id).toString('base64url');
      nextCursor = payload + '.' + this.sign(payload, actor, query);
    }
    return { items: page.map(publicReferral), nextCursor };
  }

  async get(actor: PartnerIdentity, id: string) {
    const row = await this.db.selectFrom('referrals').select(columns)
      .where('organisation_id', '=', actor.organisationId).where('id', '=', id).executeTakeFirst();
    if (row) return publicReferral(row);
  }

  async markSeen(actor: PartnerIdentity, id: string, appointmentReference: string) {
    const row = await recordAttendance(this.db, this.audit, this.notifications, actor, id, appointmentReference, this.now);
    if (row) return publicReferral(row);
  }
}
