import { DatabaseSync } from 'node:sqlite';
import { Kysely, MysqlDialect, type MysqlPoolConnection, type MysqlQueryResult } from 'kysely';
import type { Database } from '../../src/db/types.js';

// Execute the compiled MySQL query against in-memory tables. The JSON functions
// below adapt the few MySQL array operations that SQLite does not provide.
export function createListDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    create table referrals (
      id text primary key, organisation_id text, patient_id text, status text, submitted_by_user_id text,
      submission_round integer, eligible_group text, eligible_user_ids_json text, specialty text, urgency text,
      urgency_confirmed integer, received_at text, updated_at text, urgent_deadline_at text, booked_at text,
      appointment_at text, on_hold_comment text
    );
    create table patients (id text, organisation_id text, full_name text, primary key (organisation_id, id));
    create table triage_decisions (id text, organisation_id text, referral_id text, decided_by_user_id text,
      submission_round integer, comment text);
    create table users (id text, organisation_id text, role text, is_active integer);
  `);
  sqlite.function('json_type', (value) => {
    if (typeof value !== 'string') return null;
    const decoded: unknown = JSON.parse(value);
    return Array.isArray(decoded) ? 'ARRAY' : typeof decoded === 'string' ? 'STRING' : 'OTHER';
  });
  sqlite.function('json_unquote', (value) => typeof value === 'string' ? JSON.parse(value) as string : null);
  sqlite.function('json_overlaps', (left, right) => {
    if (typeof left !== 'string' || typeof right !== 'string') return null;
    const leftValues: unknown = JSON.parse(left);
    const rightValues: unknown[] = JSON.parse(right);
    return Number(Array.isArray(leftValues) && rightValues.some((value) => leftValues.includes(value)));
  });

  const queries: string[] = [];
  const dates = new Set(['received_at', 'updated_at', 'urgent_deadline_at', 'appointment_at', 'booked_at']);
  const connection = {
    query(statement: string, parameters: readonly unknown[], callback: (error: unknown, result: MysqlQueryResult) => void) {
      queries.push(statement);
      try {
        const rows = sqlite.prepare(statement).all(...parameters.map(
          (value) => {
            if (value instanceof Date) return value.toISOString();
            if (typeof value === 'boolean') return Number(value);
            return value as string | number | null;
          },
        )) as Record<string, unknown>[];
        for (const row of rows) {
          for (const column of Object.keys(row)) {
            const value = row[column];
            if (dates.has(column) && typeof value === 'string') {
              row[column] = new Date(value);
            }
          }
        }
        callback(null, rows);
      } catch (error) {
        callback(error, []);
      }
    },
    release() {},
  } as MysqlPoolConnection;

  const db = new Kysely<Database>({
    dialect: new MysqlDialect({ pool: {
      getConnection: (callback) => callback(null, connection),
      end: (callback) => { sqlite.close(); callback(null); },
    } }),
  });

  return { db, sqlite, queries };
}
