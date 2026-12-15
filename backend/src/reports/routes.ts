import { Router, type RequestHandler } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { parseReferralListQuery, ReferralListError } from '../referrals/list-query.js';
import type { ReportsService } from './service.js';

export function createReportsRouter(authenticate: RequestHandler, reports: Pick<ReportsService, 'referralSummary'>) {
  const router = Router();
  router.get('/referrals', authenticate, requireRoles('admin'), async (request, response) => {
    try {
      const params = new URL(request.originalUrl, 'http://heron.local').searchParams;
      for (const key of ['limit', 'cursor', 'sort', 'direction']) {
        if (params.has(key)) throw new ReferralListError('Reports accept referral filters only');
      }
      const result = await reports.referralSummary(getAuthenticatedUser(request), parseReferralListQuery(params).filters);
      response.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) {
      if (!(error instanceof ReferralListError)) throw error;
      response.status(400).json({ error: error.message });
    }
  });
  return router;
}
