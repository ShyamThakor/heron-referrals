import type { RequestHandler, Router } from 'express';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import type { Database } from '../db/types.js';
import type { NotificationEvents } from '../notifications/events.js';
import { AttendanceConflict, recordAttendance, validAppointmentReference } from './attendance.js';
import { sendReferralVersionConflict } from './version-conflict.js';

export function registerAttendanceRoute(
  router: Router, authenticate: RequestHandler, database: Kysely<Database>, audit: AuditService, events?: NotificationEvents,
) {
  router.post('/:id/seen', authenticate, requireRoles('clinician', 'admin'), async (req, res) => {
    const { appointmentReference, expectedVersion } = req.body ?? {};
    if (!validAppointmentReference(appointmentReference) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      res.status(400).json({ error: 'Provide a valid appointmentReference (1–255 characters) and expectedVersion.' });
      return;
    }
    try {
      const row = await recordAttendance(database, audit, events,
        { staff: getAuthenticatedUser(req), expectedVersion }, String(req.params.id), appointmentReference.trim());
      if (!row) {
        res.status(404).json({ error: 'Referral not found' });
        return;
      }
      res.json({ referral: { id: row.id, status: row.status, version: row.version,
        appointmentReference: row.appointment_reference, seenAt: row.seen_at } });
    } catch (error) {
      if (sendReferralVersionConflict(error, res)) return;
      if (!(error instanceof AttendanceConflict)) throw error;
      res.status(409).json({ error: error.message });
    }
  });
}
