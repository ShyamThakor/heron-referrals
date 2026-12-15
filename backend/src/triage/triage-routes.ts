import { Router, type RequestHandler } from 'express';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import type { TriageDecisionType } from '../db/types.js';
import { TriageError, type TriageService } from './triage-service.js';

export function createTriageRouter(deps: {
  authenticate: RequestHandler;
  triageService: TriageService;
}): Router {
  const router = Router();

  router.get(
    '/waiting',
    deps.authenticate,
    requireRoles('clinician', 'admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const referrals = await deps.triageService.listWaitingForUser(auth);
        response.status(200).json({ referrals });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

export function registerReferralTriageRoutes(
  router: Router,
  deps: {
    authenticate: RequestHandler;
    triageService: TriageService;
  },
): void {
  router.post(
    '/:id/submit',
    deps.authenticate,
    requireRoles('coordinator', 'admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const result = await deps.triageService.submitForTriage(
          auth,
          String(request.params.id),
          request.body,
        );
        response.status(200).json(result);
      } catch (error) {
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  router.get(
    '/:id/submission-rounds',
    deps.authenticate,
    requireRoles('coordinator', 'clinician', 'admin'),
    async (request, response, next) => {
      try {
        const history = await deps.triageService.getSubmissionHistory(
          getAuthenticatedUser(request), String(request.params.id),
        );
        response.status(200).json(history);
      } catch (error) {
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  router.post(
    '/:id/triage',
    deps.authenticate,
    requireRoles('clinician', 'admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const body = request.body as
          | { decision?: TriageDecisionType; submissionRound?: number; comment?: string | null }
          | undefined;
        const result = await deps.triageService.recordDecision(
          auth,
          String(request.params.id),
          {
            decision: body?.decision as TriageDecisionType,
            submissionRound: body?.submissionRound as number,
            comment: body?.comment,
          },
        );
        response.status(200).json(result);
      } catch (error) {
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  router.post(
    '/:id/reassign',
    deps.authenticate,
    requireRoles('admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const body = request.body as { eligibleUserIds?: string[] } | undefined;
        const result = await deps.triageService.reassignTriage(
          auth,
          String(request.params.id),
          body?.eligibleUserIds ?? [],
          request.body,
        );
        response.status(200).json(result);
      } catch (error) {
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  router.get(
    '/:id/triage-notes',
    deps.authenticate,
    requireRoles('clinician', 'admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const notes = await deps.triageService.listTriageNotes(
          auth,
          String(request.params.id),
        );
        response.status(200).json({ notes });
      } catch (error) {
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  router.post(
    '/:id/triage-notes',
    deps.authenticate,
    requireRoles('clinician', 'admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const body = request.body as { noteText?: string } | undefined;
        const note = await deps.triageService.createTriageNote(
          auth,
          String(request.params.id),
          body?.noteText ?? '',
        );
        response.status(201).json({ note });
      } catch (error) {
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );
}
