import { Router, type RequestHandler } from 'express';
import {
  ForbiddenError,
  getAuthenticatedUser,
  requireOrganisationAccess,
  requireRoles,
} from '../auth/middleware.js';
import { AuditService, AuditValidationError } from './service.js';

export interface AuditRouterDependencies {
  authenticate: RequestHandler;
  auditService: AuditService;
}

function parseOptionalPositiveInt(
  raw: unknown,
  fieldName: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new AuditValidationError(`${fieldName} must be a positive integer`);
  }
  return Number(raw.trim());
}

export function createAuditRouter(dependencies: AuditRouterDependencies): Router {
  const router = Router();

  router.get(
    '/',
    dependencies.authenticate,
    requireRoles('admin'),
    requireOrganisationAccess((request) =>
      typeof request.query.organisationId === 'string'
        ? request.query.organisationId
        : undefined,
    ),
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const entityType =
          typeof request.query.entityType === 'string'
            ? request.query.entityType
            : '';
        const entityId =
          typeof request.query.entityId === 'string'
            ? request.query.entityId
            : '';

        const page = parseOptionalPositiveInt(request.query.page, 'page');
        const pageSize = parseOptionalPositiveInt(
          request.query.pageSize,
          'pageSize',
        );

        const history = await dependencies.auditService.getEntityHistory({
          organisationId: auth.organisationId,
          entityType,
          entityId,
          page,
          pageSize,
        });

        response.status(200).json(history);
      } catch (error) {
        if (error instanceof AuditValidationError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        if (error instanceof ForbiddenError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  return router;
}
