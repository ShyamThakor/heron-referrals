import type { TriageEligibleGroup } from '../db/types.js';
import { sendReferralVersionConflict } from '../referrals/version-conflict.js';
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
        if (sendReferralVersionConflict(error, response)) return;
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
        response.set('Cache-Control', 'private, no-store').json(history);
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
          | { decision?: TriageDecisionType; submissionRound?: number; expectedVersion?: number; comment?: string | null }
          | undefined;
        if (!Number.isSafeInteger(body?.expectedVersion) || body!.expectedVersion! < 1) {
          throw new TriageError('expectedVersion must be a positive integer', 400);
        }
        const result = await deps.triageService.recordDecision(
          auth,
          String(request.params.id),
          {
            decision: body?.decision as TriageDecisionType,
            submissionRound: body?.submissionRound as number,
            comment: body?.comment,
            expectedVersion: body?.expectedVersion,
          },
        );
        response.status(200).json(result);
      } catch (error) {
        if (sendReferralVersionConflict(error, response)) return;
        if (error instanceof TriageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  router.get('/:id/reassignment-options', deps.authenticate, requireRoles('admin'), async (request, response, next) => {
    try {
      const options = await deps.triageService.getReassignmentOptions(getAuthenticatedUser(request), String(request.params.id));
      response.set('Cache-Control', 'private, no-store').json(options);
    } catch (error) {
      if (!(error instanceof TriageError)) return next(error);
      response.status(error.statusCode).json({ error: error.message });
    }
  });

  router.post(
    '/:id/reassign',
    deps.authenticate,
    requireRoles('admin'),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const body = request.body as { eligibleUserIds?: string[]; eligibleGroup?: TriageEligibleGroup } | undefined;
        const result = await deps.triageService.reassignTriage(
          auth,
          String(request.params.id),
          body?.eligibleUserIds ?? [],
          request.body,
          body?.eligibleGroup,
        );
        response.status(200).json(result);
      } catch (error) {
        if (sendReferralVersionConflict(error, response)) return;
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
        response.set('Cache-Control', 'private, no-store').json({ notes });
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
  router.patch('/:id/triage-notes/:noteId', deps.authenticate, requireRoles('clinician', 'admin'),
    async (request, response, next) => {
      try {
        const { noteText, expectedUpdatedAt } = request.body ?? {};
        if (typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt))) {
          throw new TriageError('expectedUpdatedAt must be the note timestamp from the latest read', 400);
        }
        const note = await deps.triageService.createTriageNote(getAuthenticatedUser(request), String(request.params.id),
          noteText, { id: String(request.params.noteId), expectedUpdatedAt });
        response.json({ note });
      } catch (error) {
        if (!(error instanceof TriageError)) return next(error);
        response.status(error.statusCode).json({ error: error.message });
      }
    });

}
