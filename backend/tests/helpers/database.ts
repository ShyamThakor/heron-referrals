import type { Kysely } from 'kysely';
import type { Database } from '../../src/db/types.js';
import { AuditService } from '../../src/audit/service.js';
import type { AuthenticatedUser } from '../../src/auth/types.js';

type Row = Record<string, any>;
type Tables = Partial<Record<keyof Database, Row[]>>;
type Predicate = (row: Row) => boolean;
type QueryMode = 'select' | 'insert' | 'update' | 'delete';

function compare(key: string, operator: string, expected: any): Predicate {
  return (row) => {
    const value = row[key];
    switch (operator) {
      case '=':
        if (value instanceof Uint8Array && expected instanceof Uint8Array) return Buffer.from(value).equals(expected);
        return value instanceof Date && expected instanceof Date ? +value === +expected : value === expected;
      case '>=': return value != null && value >= expected;
      case 'is': return (value ?? null) === expected;
      case 'in': return expected.includes(value);
      case '<=': return value != null && value <= expected;
      case '>': return value != null && value > expected;
    case '<': return value != null && value < expected;
      default: throw new Error(`Unsupported test predicate: ${operator}`);
    }
  };
}

const expression = Object.assign(compare, {
  and: (predicates: Predicate[]): Predicate => (row) => predicates.every((predicate) => predicate(row)),
  or: (predicates: Predicate[]): Predicate => (row) => predicates.some((predicate) => predicate(row)),
});

const aggregates = {
  fn: {
    countAll: () => ({ as: (key: string) => (rows: Row[]) => ({ [key]: String(rows.length) }) }),
    max: (column: string) => ({ as: (key: string) => (rows: Row[]) => ({
      [key]: rows.length ? Math.max(...rows.map((row) => row[column])) : null,
    }) }),
  },
};

export class TestDatabase {
  readonly db: Kysely<Database>;
  readonly locks: string[] = [];
  private nextLock = Promise.resolve();

  constructor(
    private tables: Tables = {},
    private readonly beforeInsert?: (table: keyof Database, rows: Row[]) => void,
    private readonly afterSelect?: (table: keyof Database, count: number) => void,
    private readonly beforeDelete?: (table: keyof Database, rows: Row[]) => void | bigint,
  ) {
    this.db = this.executor() as unknown as Kysely<Database>;
  }

  rows(table: keyof Database): Row[] {
    return this.tables[table] ??= [];
  }

  private async transaction<T>(callback: (executor: object) => Promise<T>): Promise<T> {
    let working: Tables | undefined;
    let release: (() => void) | undefined;
    const lock = async (): Promise<Tables> => {
      if (working) return working;
      const previous = this.nextLock;
      this.nextLock = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      working = structuredClone(this.tables);
      return working;
    };
    try {
      const result = await callback(this.executor(lock, () => working));
      if (working) this.tables = working;
      return result;
    } finally {
      release?.();
    }
  }

  private executor(lock?: () => Promise<Tables>, working?: () => Tables | undefined) {
    const query = (table: keyof Database, mode: QueryMode) => {
      const predicates: Predicate[] = [];
      const order: [string, 'asc' | 'desc'][] = [];
      let limit = Infinity;
      let placement: Row = {};
      let inserts: Row[] | undefined;
      let selected: string[] | undefined;
      let aggregate: ((rows: Row[]) => Row) | undefined;
      let lockingRead = false;
      let upsert = false;
      const run = async (lockTables?: () => Promise<Tables>, staged?: () => Tables | undefined) => {
        let tables = staged?.() ?? this.tables;
        if (lockingRead || mode !== 'select') {
          if (!lockTables) throw new Error('Test write requires a lock');
          tables = await lockTables();
          if (lockingRead) this.locks.push(table);
        }

        const rows = tables[table] ??= [];
        if (mode === 'insert') {
          this.beforeInsert?.(table, inserts ?? [placement]);
          if (inserts) {
            if (table === 'notification_deliveries') {
              for (const item of inserts) {
                const duplicate = upsert && rows.some((row) => row.event_id === item.event_id
                  && (item.user_id ? row.user_id === item.user_id : row.webhook_id === item.webhook_id));
                if (!duplicate) rows.push({ status: 'pending', attempts: 0, ...structuredClone(item) });
              }
            } else {
              rows.push(...structuredClone(inserts));
            }
            return [];
          }
          if (upsert && table === 'patient_identity_guards' && rows.some((row) =>
            row.organisation_id === placement.organisation_id && row.identity_key === placement.identity_key,
          )) return [];
          const existingSettings = upsert && table === 'organisation_settings'
            ? rows.find((row) => row.organisation_id === placement.organisation_id) : undefined;
          if (existingSettings) {
            const { timezone, urgent_deadline_business_hours } = placement;
            Object.assign(existingSettings, { timezone, urgent_deadline_business_hours });
            return [];
          }
          const defaults = table === 'triage_rules' ? { deleted_at: null, created_at: new Date(), updated_at: new Date() }
            : table === 'notification_deliveries' ? { status: 'pending', attempts: 0 } : {};
          rows.push({ ...defaults, ...structuredClone(placement) });
          return [];
        }

        const matching = rows.filter((row) => predicates.every((predicate) => predicate(row)));
        if (mode === 'delete') {
          const affectedRows = this.beforeDelete?.(table, matching);
          const removed = new Set(matching);
          tables[table] = rows.filter((row) => !removed.has(row));
          return [{ numDeletedRows: affectedRows ?? BigInt(matching.length) }];
        }
        if (mode === 'update') {
          for (const row of matching) Object.assign(row, structuredClone(placement));
          return [{ numUpdatedRows: BigInt(matching.length) }];
        }

        const ordered = matching.sort((left, right) => {
          for (const [key, direction] of order) {
            if (left[key] < right[key]) return direction === 'asc' ? -1 : 1;
            if (left[key] > right[key]) return direction === 'asc' ? 1 : -1;
          }
          return 0;
        }).slice(0, limit);
        if (aggregate) return [aggregate(ordered)];
        this.afterSelect?.(table, ordered.length);
        return structuredClone(selected
          ? ordered.map((row) => Object.fromEntries(selected!.map((key) => [key, row[key]])))
          : ordered);
      };

      const execute = (): Promise<Row[]> => mode === 'select' || lock
        ? run(lock, working)
        : this.transaction<Row[]>((executor: any) => executor[mode === 'insert' ? 'insertInto' : mode === 'delete' ? 'deleteFrom' : 'updateTable'](table)
          .fromQuery(predicates, placement, upsert, inserts).execute());

      const chain = {
        fromQuery: (filters: Predicate[], values: Row, useUpsert: boolean, rows?: Row[]) => {
          predicates.push(...filters);
          placement = values;
          inserts = rows;
          upsert = useUpsert;
          return chain;
        },
        select: (columns: string | string[] | ((factory: typeof aggregates) => (rows: Row[]) => Row)) => {
          if (typeof columns === 'function') aggregate = columns(aggregates);
          else selected = Array.isArray(columns) ? columns : [columns];
          return chain;
        },
        selectAll: () => chain,
        where: (key: string | ((factory: typeof expression) => Predicate), operator: string, value: unknown) => {
          predicates.push(typeof key === 'string' ? compare(key, operator, value) : key(expression));
          return chain;
        },
        forUpdate: () => { lockingRead = true; return chain; },
        forShare: () => { lockingRead = true; return chain; },
        skipLocked: () => chain,
        limit: (count: number) => { limit = count; return chain; },
        orderBy: (key: string, direction: 'asc' | 'desc' = 'asc') => { order.push([key, direction]); return chain; },
        set: (values: Row) => { placement = values; return chain; },
        values: (values: Row | Row[]) => {
          if (Array.isArray(values)) inserts = values;
          else placement = values;
          return chain;
        },
        onDuplicateKeyUpdate: () => { upsert = true; return chain; },
        execute,
        executeTakeFirst: async () => (await execute())[0],
        executeTakeFirstOrThrow: async () => {
          const [result] = await execute();
          if (!result) throw new Error(`Missing test row in ${table}`);
          return result;
        },
      };
      return chain;
    };
    return {
      transaction: () => ({ execute: <T>(callback: (executor: object) => Promise<T>) => this.transaction(callback) }),
      selectFrom: (table: keyof Database) => query(table, 'select'),
      updateTable: (table: keyof Database) => query(table, 'update'),
      insertInto: (table: keyof Database) => query(table, 'insert'),
      deleteFrom: (table: keyof Database) => query(table, 'delete'),
    };
  }
}

export function auditFor(db: TestDatabase): AuditService {
  return new AuditService({
    actorExistsInOrganisation: async () => true,
    insert: async (entry, executor) => {
      await (executor ?? db.db).insertInto('audit_logs').values({
        id: entry.id, organisation_id: entry.organisationId, actor_user_id: entry.actorUserId,
        action: entry.action, entity_type: entry.entityType, entity_id: entry.entityId,
        details: JSON.stringify(entry.details), created_at: entry.createdAt,
      }).execute();
      return entry;
    },
    findByEntity: async () => ({ items: [], total: 0 }),
  });
}

export function user(userId: string, role: AuthenticatedUser['role'], organisationId = 'org-1'): AuthenticatedUser {
  return { userId, organisationId, role, name: 'Test user', email: 'test@example.org', sessionId: userId, timezone: 'UTC' };
}

export function referral(id: string, overrides: Row = {}): Row {
  return {
    id, organisation_id: 'org-1', version: 1, status: 'received', patient_id: 'patient-1',
    received_at: new Date('2026-01-05T09:00:00Z'), urgent_deadline_at: null, booked_at: null, appointment_at: null,
    urgency: 'routine', specialty: 'dermatology', urgency_confirmed: true, specialty_confirmed: true, referring_practice: 'Example Practice',
    submitted_by_user_id: null, submitted_at: null, submission_round: 0,
    required_acceptances: null, eligible_group: null, eligible_user_ids_json: null,
    deciding_rule_id: null, deciding_rule_name: null, priority: null,
    on_hold_comment: null, rejection_reason: null,
    letter_date: null, referring_doctor: null,
    ...overrides,
  };
}
