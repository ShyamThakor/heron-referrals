import { pipeline } from 'node:stream/promises';
import { Router, type RequestHandler } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { safeUuid } from '../infrastructure/safe-errors.js';
import { ReferralListError } from '../referrals/list-query.js';
import { ExportCapacityError, type CsvExportService } from './service.js';

export function createCsvExportRouter(authenticate: RequestHandler, service: CsvExportService) {
  const router = Router();
  router.use(authenticate, requireRoles('admin'), (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.param('id', (_req, res, next, id: unknown) => {
    if (!safeUuid(id)) res.status(400).json({ error: 'Invalid export ID' });
    else next();
  });

  router.get('/', async (req, res) => {
    res.json({ exports: await service.list(getAuthenticatedUser(req)) });
  });
  router.post('/', async (req, res) => {
    try {
      const params = new URL(req.originalUrl, 'http://heron.local').searchParams;
      const job = await service.request(getAuthenticatedUser(req), params);
      res.status(202).json({ export: job });
    } catch (error) {
      if (!(error instanceof ReferralListError || error instanceof ExportCapacityError)) throw error;
      res.status(error instanceof ExportCapacityError ? 429 : 400).json({ error: error.message });
    }
  });
  router.get('/:id', async (req, res) => {
    const job = await service.status(getAuthenticatedUser(req), req.params.id!.toLowerCase());
    if (!job) res.status(404).json({ error: 'Export not found' });
    else res.json({ export: job });
  });
  router.get('/:id/file', async (req, res) => {
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const file = await service.open(getAuthenticatedUser(req), req.params.id!.toLowerCase(), abort.signal);
      if (!file) {
        res.status(404).json({ error: 'Export is unavailable' });
        return;
      }
      res.attachment('heron-referrals.csv').type('text/csv; charset=utf-8').set('X-Content-Type-Options', 'nosniff');
      if (file.length !== null) res.set('Content-Length', String(file.length));
      await pipeline(file.body, res, { signal: abort.signal });
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    }
  });
  return router;
}
