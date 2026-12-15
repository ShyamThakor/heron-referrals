import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database } from '../db/types.js';
import type { NotificationEvents } from '../notifications/events.js';
import { canReadReferral } from './access.js';
import { ReferralVersionConflict } from './version-conflict.js';
import { canTransitionReferralStatus } from './workflow.js';

export function validAppointmentReference(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && [...value].length <= 255 && !/[\u0000-\u001f\u007f]/.test(value);
}

export class AttendanceConflict extends Error {
  constructor() {
    super('Only a booked referral can be marked seen');
  }
}

type AttendanceActor = { staff: AuthenticatedUser; expectedVersion: number }
  | { organisationId: string; partnerKeyId: string };

export async function recordAttendance(
  db: Kysely<Database>, audit: AuditService, notifications: NotificationEvents | undefined,
  actor: AttendanceActor, id: string, appointmentReference: string, now: () => Date = () => new Date(),
) {
  const organisationId = 'staff' in actor ? actor.staff.organisationId : actor.organisationId;
  return db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom('referrals').selectAll()
      .where('organisation_id', '=', organisationId).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!row) return;
    if ('staff' in actor) {
      if (!['clinician', 'admin'].includes(actor.staff.role) || !(await canReadReferral(trx, actor.staff, row))) return;
      if (row.version !== actor.expectedVersion) throw new ReferralVersionConflict(row.version);
    }
    if (!canTransitionReferralStatus(row.status, 'seen')) throw new AttendanceConflict();

    const at = now();
    const updated = {
      status: 'seen' as const, appointment_reference: appointmentReference,
      seen_at: at, updated_at: at, version: row.version + 1,
    };
    await trx.updateTable('referrals').set(updated)
      .where('organisation_id', '=', organisationId).where('id', '=', id).execute();
    await audit.record({
      organisationId, actorUserId: 'staff' in actor ? actor.staff.userId : null,
      action: 'referral.seen', entityType: 'referral', entityId: id, createdAt: at,
      details: {
        ...('partnerKeyId' in actor ? { partnerKeyId: actor.partnerKeyId } : {}),
        fromStatus: row.status, toStatus: updated.status,
      },
    }, trx);
    await notifications?.stateChanged(trx, {
      organisationId, referralId: id, version: updated.version, at, previous: row.status, status: updated.status,
    });
    return { ...row, ...updated };
  });
}
