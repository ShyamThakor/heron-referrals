import type { Kysely, Transaction } from 'kysely';
import type { Database } from '../db/types.js';
import { sanitizeAuditDetails } from './sanitizer.js';
import type { AuditLogEntry } from './types.js';

export type DatabaseExecutor = Kysely<Database> | Transaction<Database>;

export interface EntityAuditQuery {
  organisationId: string;
  entityType: string;
  entityId: string;
  limit: number;
  offset: number;
}

export interface AuditRepository {
  actorExistsInOrganisation(
    actorUserId: string,
    organisationId: string,
    executor?: DatabaseExecutor,
  ): Promise<boolean>;
  insert(entry: AuditLogEntry, executor?: DatabaseExecutor): Promise<AuditLogEntry>;
  findByEntity(
    query: EntityAuditQuery,
    executor?: DatabaseExecutor,
  ): Promise<{ items: AuditLogEntry[]; total: number }>;
}

function parseDetails(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return sanitizeAuditDetails(
        typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {},
      );
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return sanitizeAuditDetails(raw as Record<string, unknown>);
  }
  return {};
}

export class KyselyAuditRepository implements AuditRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async actorExistsInOrganisation(
    actorUserId: string,
    organisationId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<boolean> {
    const user = await executor
      .selectFrom('users')
      .select('id')
      .where('id', '=', actorUserId)
      .where('organisation_id', '=', organisationId)
      .executeTakeFirst();

    return Boolean(user);
  }

  async insert(
    entry: AuditLogEntry,
    executor: DatabaseExecutor = this.db,
  ): Promise<AuditLogEntry> {
    await executor
      .insertInto('audit_logs')
      .values({
        id: entry.id,
        organisation_id: entry.organisationId,
        actor_user_id: entry.actorUserId,
        action: entry.action,
        entity_type: entry.entityType,
        entity_id: entry.entityId,
        details: JSON.stringify(entry.details),
        created_at: entry.createdAt,
      })
      .execute();

    return entry;
  }

  async findByEntity(
    query: EntityAuditQuery,
    executor: DatabaseExecutor = this.db,
  ): Promise<{ items: AuditLogEntry[]; total: number }> {
    const baseQuery = executor
      .selectFrom('audit_logs')
      .where('organisation_id', '=', query.organisationId)
      .where('entity_type', '=', query.entityType)
      .where('entity_id', '=', query.entityId);

    const [rows, countRow] = await Promise.all([
      baseQuery
        .select([
          'id',
          'organisation_id',
          'actor_user_id',
          'action',
          'entity_type',
          'entity_id',
          'details',
          'created_at',
        ])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(query.limit)
        .offset(query.offset)
        .execute(),
      baseQuery
        .select((eb) => eb.fn.countAll<number>().as('total'))
        .executeTakeFirst(),
    ]);

    const items: AuditLogEntry[] = rows.map((row) => ({
      id: row.id,
      organisationId: row.organisation_id,
      actorUserId: row.actor_user_id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      details: parseDetails(row.details),
      createdAt:
        row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    }));

    return {
      items,
      total: Number(countRow?.total ?? 0),
    };
  }
}
