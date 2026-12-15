import { Router, type RequestHandler } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { OrganisationSettingsError, type OrganisationSettingsService } from './settings.js';

export function createOrganisationSettingsRouter(authenticate: RequestHandler, service: OrganisationSettingsService) {
  const router = Router();
  router.use(authenticate);

  router.get('/timezone', requireRoles('admin', 'coordinator', 'clinician'), async (req, res) => {
    const timezone = await service.getTimezone(getAuthenticatedUser(req).organisationId);
    res.set('Cache-Control', 'no-store');
    if (timezone === null) {
      res.status(503).json({ error: 'Organisation timezone is unavailable' });
      return;
    }
    res.json({ timezone });
  });

  router.use(requireRoles('admin'));

  router.get('/', async (req, res) => {
    res.json({ settings: await service.get(getAuthenticatedUser(req).organisationId) });
  });

  router.patch('/', async (req, res) => {
    try {
      const settings = await service.update(getAuthenticatedUser(req), req.body ?? {});
      res.json({ settings });
    } catch (error) {
      if (!(error instanceof OrganisationSettingsError)) throw error;
      res.status(error.statusCode).json({ error: error.message });
    }
  });

  return router;
}
