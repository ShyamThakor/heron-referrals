import { Router, type RequestHandler } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { OrganisationSettingsError, type OrganisationSettingsService } from './settings.js';

export function createOrganisationSettingsRouter(authenticate: RequestHandler, service: OrganisationSettingsService) {
  const router = Router();
  router.use(authenticate, requireRoles('admin'));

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
