import { randomUUID } from 'node:crypto';
import { ForbiddenError } from '../auth/middleware.js';
import type { AuthenticatedUser } from '../auth/types.js';
import {
  type AuditRepository,
  type DatabaseExecutor,
} from './repository.js';
import { sanitizeAuditDetails } from './sanitizer.js';
import type {
  AuditLogEntry,
  GetEntityAuditHistoryInput,
  PaginatedAuditHistory,
  RecordAuditEventInput,
  RecordUserAuditEventInput,
} from './types.js';

export const DEFAULT_AUDIT_PAGE = 1;
export const DEFAULT_AUDIT_PAGE_SIZE = 25;
export const MAX_AUDIT_PAGE_SIZE = 100;

export class AuditValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'AuditValidationError';
  }
}

function requireNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new AuditValidationError(`${fieldName} is required`);
  }
  return trimmed;
}

export class AuditService {
  constructor(private readonly repository: AuditRepository) {}

  async record(
    input: RecordAuditEventInput,
    executor?: DatabaseExecutor,
  ): Promise<AuditLogEntry> {
    const organisationId = requireNonEmptyString(
      input.organisationId,
      'organisationId',
    );
    const action = requireNonEmptyString(input.action, 'action');
    const entityType = requireNonEmptyString(input.entityType, 'entityType');
    const entityId = requireNonEmptyString(input.entityId, 'entityId');
    const actorUserId =
      input.actorUserId === undefined || input.actorUserId === null
        ? null
        : requireNonEmptyString(input.actorUserId, 'actorUserId');

    if (actorUserId !== null) {
      const sameOrganisation = await this.repository.actorExistsInOrganisation(
        actorUserId,
        organisationId,
        executor,
      );
      if (!sameOrganisation) {
        throw new ForbiddenError(
          'Audit actor must belong to the same organisation',
        );
      }
    }

    const entry: AuditLogEntry = {
      id: randomUUID(),
      organisationId,
      actorUserId,
      action,
      entityType,
      entityId,
      details: sanitizeAuditDetails(input.details),
      createdAt: input.createdAt ?? new Date(),
    };

    return this.repository.insert(entry, executor);
  }

  async recordForUser(
    actor: AuthenticatedUser,
    input: RecordUserAuditEventInput,
    executor?: DatabaseExecutor,
  ): Promise<AuditLogEntry> {
    if (
      input.organisationId !== undefined &&
      input.organisationId !== actor.organisationId
    ) {
      throw new ForbiddenError('Cross-organisation audit write is forbidden');
    }

    return this.record(
      {
        organisationId: actor.organisationId,
        actorUserId: actor.userId,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        details: input.details,
        createdAt: input.createdAt,
      },
      executor,
    );
  }

  async getEntityHistory(
    input: GetEntityAuditHistoryInput,
    executor?: DatabaseExecutor,
  ): Promise<PaginatedAuditHistory> {
    const organisationId = requireNonEmptyString(
      input.organisationId,
      'organisationId',
    );
    const entityType = requireNonEmptyString(input.entityType, 'entityType');
    const entityId = requireNonEmptyString(input.entityId, 'entityId');

    const page = input.page ?? DEFAULT_AUDIT_PAGE;
    const pageSize = input.pageSize ?? DEFAULT_AUDIT_PAGE_SIZE;

    if (!Number.isInteger(page) || page < 1) {
      throw new AuditValidationError('page must be a positive integer');
    }
    if (
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > MAX_AUDIT_PAGE_SIZE
    ) {
      throw new AuditValidationError(
        `pageSize must be an integer between 1 and ${MAX_AUDIT_PAGE_SIZE}`,
      );
    }

    const offset = (page - 1) * pageSize;
    const { items, total } = await this.repository.findByEntity(
      {
        organisationId,
        entityType,
        entityId,
        limit: pageSize,
        offset,
      },
      executor,
    );

    return {
      items,
      total,
      page,
      pageSize,
    };
  }
}
