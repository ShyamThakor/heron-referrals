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
    ])
    .where('id', '=', userId)
    .where('organisation_id', '=', organisationId)
    .executeTakeFirst();

  return user ?? null;
}

export async function findUserByOrganisationAndEmail(
  organisationId: string,
  email: string,
): Promise<LoginUserRecord | null> {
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
      'password_hash',
    ])
    .where('organisation_id', '=', organisationId)
    .where('email', '=', email)
    .executeTakeFirst();

  return user ?? null;
}

export type { UserRole };
