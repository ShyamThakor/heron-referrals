import { Router, type RequestHandler } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import {
  TriageRuleError,
  type TriageRuleService,
  type UpsertTriageRuleInput,
} from './rule-service.js';

export interface TriageRuleRouterDependencies {
  authenticate: RequestHandler;
  ruleService: TriageRuleService;
}

export function createTriageRuleRouter(
  dependencies: TriageRuleRouterDependencies,
): Router {
  const router = Router();
  const adminOnly = [dependencies.authenticate, requireRoles('admin')];

  router.get('/', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      const rules = await dependencies.ruleService.listRules(auth.organisationId);
      response.status(200).json({ rules });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      const rule = await dependencies.ruleService.createRule(
        auth,
        (request.body ?? {}) as UpsertTriageRuleInput,
      );
      response.status(201).json({ rule });
    } catch (error) {
      if (error instanceof TriageRuleError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  router.post('/reorder', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      const body = request.body as { orderedIds?: string[] } | undefined;
      const rules = await dependencies.ruleService.reorderRules(
        auth,
        body?.orderedIds ?? [],
      );
      response.status(200).json({ rules });
    } catch (error) {
      if (error instanceof TriageRuleError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  router.post('/preview', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      const body = request.body as { referralId?: unknown } | undefined;
      if (typeof body?.referralId !== 'string' || !body.referralId.trim()) {
        response.status(400).json({ error: 'referralId is required' });
        return;
      }
      const evaluation = await dependencies.ruleService.previewForReferral(
        auth.organisationId,
        body.referralId.trim(),
      );
      response.status(200).json({ evaluation });
    } catch (error) {
      if (error instanceof TriageRuleError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  router.patch('/:id', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      const rule = await dependencies.ruleService.updateRule(
        auth,
        String(request.params.id),
        (request.body ?? {}) as UpsertTriageRuleInput,
      );
      response.status(200).json({ rule });
    } catch (error) {
      if (error instanceof TriageRuleError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  router.patch('/:id/enabled', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      const body = request.body as { isEnabled?: unknown } | undefined;
      if (typeof body?.isEnabled !== 'boolean') {
        response.status(400).json({ error: 'isEnabled boolean is required' });
        return;
      }
      const rule = await dependencies.ruleService.setRuleEnabled(
        auth,
        String(request.params.id),
        body.isEnabled,
      );
      response.status(200).json({ rule });
    } catch (error) {
      if (error instanceof TriageRuleError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  router.delete('/:id', ...adminOnly, async (request, response, next) => {
    try {
      const auth = getAuthenticatedUser(request);
      await dependencies.ruleService.deleteRule(auth, String(request.params.id));
      response.status(204).send();
    } catch (error) {
      if (error instanceof TriageRuleError) {
        response.status(error.statusCode).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  return router;
}
