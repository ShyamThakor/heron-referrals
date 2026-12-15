import { sendReferralVersionConflict } from './version-conflict.js';
import type { RequestHandler, Router } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { BookingError, type BookingService } from './booking.js';

export function registerBookingRoutes(router: Router, authenticate: RequestHandler, service: BookingService) {
  const bookingRoles = [authenticate, requireRoles('coordinator', 'admin')];
  router.get('/overdue', ...bookingRoles, async (req, res) => {
    try {
      res.json(await service.listOverdue(getAuthenticatedUser(req).organisationId, req.query.cursor));
    } catch (error) {
      if (!(error instanceof BookingError)) throw error;
      res.status(error.statusCode).json({ error: error.message });
    }
  });
  router.post('/:id/book', ...bookingRoles, async (req, res) => {
    try {
      const referral = await service.book(getAuthenticatedUser(req), String(req.params.id), req.body ?? {});
      res.json({ referral });
    } catch (error) {
      if (sendReferralVersionConflict(error, res)) return;
      if (!(error instanceof BookingError)) throw error;
      res.status(error.statusCode).json({ error: error.message });
    }
  });
}
