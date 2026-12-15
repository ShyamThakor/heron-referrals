import { database } from '../config/database.js';
import type { UserRole } from '../db/types.js';
import type { ActiveUserRecord } from './middleware.js';

export interface LoginUserRecord extends ActiveUserRecord {
  password_hash: string;
}

export async function findUserByIdAndOrganisation(
  userId: string,
  organisationId: string,
): Promise<ActiveUserRecord | null> {
  const user = await database
    .selectFrom('users')
    .select([
      'id',
      'organisation_id',
      'role',
      'email',
      'name',
      'timezone',
      'is_active',
      'session_revision',
    ])
    .where('id', '=', userId)
    .where('organisation_id', '=', organisationId)
    .executeTakeFirst();

  return user ?? null;
}

export function findLoginCandidatesByEmail(email: string, limit: number): Promise<LoginUserRecord[]> {
  return database
    .selectFrom('users')
    .select([
      'id',
      'organisation_id',
      'role',
      'email',
      'name',
      'timezone',
      'is_active',
      'session_revision',
      'password_hash',
    ])
    .where('email', '=', email)
    .limit(limit)
    .execute();
}

export type { UserRole };
