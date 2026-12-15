import type { RequestHandler, Router } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { parseReferralListQuery, ReferralListError } from './list-query.js';
import type { ReferralListService } from './list-service.js';

export function registerReferralListRoute(router: Router, authenticate: RequestHandler, service: ReferralListService) {
  router.get('/', authenticate, requireRoles('coordinator', 'admin', 'clinician'), async (request, response) => {
    try {
      // Parse all parameters directly so duplicate and bracketed names cannot be collapsed by Express.
      const start = request.originalUrl.indexOf('?');
      const query = parseReferralListQuery(new URLSearchParams(start < 0 ? '' : request.originalUrl.slice(start + 1)));
      response.set('Cache-Control', 'private, no-store').json(await service.list(getAuthenticatedUser(request), query));
    } catch (error) {
      if (!(error instanceof ReferralListError)) throw error;
      response.status(400).json({ error: error.message, code: error.code });
    }
  });
}
