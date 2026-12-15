import type { Kysely } from 'kysely';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, ReferralsTable, TriageEligibleGroup, UserRole } from '../db/types.js';

export function isUserEligibleForTriage(
  userId: string,
  role: UserRole,
  eligibleGroup: TriageEligibleGroup | null,
  eligibleUserIds: unknown,
): boolean {
  if (eligibleGroup === 'all_clinicians') return role === 'clinician';
  if (eligibleGroup === 'all_admins') return role === 'admin';
  if (eligibleGroup !== 'named_users' || (role !== 'clinician' && role !== 'admin')) return false;
  if (typeof eligibleUserIds === 'string') {
    try {
      eligibleUserIds = JSON.parse(eligibleUserIds) as unknown;
    } catch {
      return false;
    }
  }
  return Array.isArray(eligibleUserIds) && eligibleUserIds.includes(userId);
}

export function isWaitingForUser(
  auth: AuthenticatedUser,
  referral: {
    status: string;
    submitted_by_user_id: string | null;
    eligible_group: TriageEligibleGroup | null;
    eligible_user_ids_json: unknown;
  },
): boolean {
  return referral.status === 'awaiting_triage'
    && referral.submitted_by_user_id !== auth.userId
    && isUserEligibleForTriage(auth.userId, auth.role, referral.eligible_group, referral.eligible_user_ids_json);
}

export async function canReadReferral(
  db: Kysely<Database>,
  auth: AuthenticatedUser,
  referral: Parameters<typeof isWaitingForUser>[1] & Pick<ReferralsTable, 'id' | 'organisation_id'>,
): Promise<boolean> {
  if (referral.organisation_id !== auth.organisationId) return false;
  if (auth.role === 'admin' || auth.role === 'coordinator') return true;
  if (auth.role !== 'clinician') return false;
  if (isWaitingForUser(auth, referral)) return true;

  const decision = await db.selectFrom('triage_decisions')
    .select('id')
    .where('organisation_id', '=', auth.organisationId)
    .where('referral_id', '=', referral.id)
    .where('decided_by_user_id', '=', auth.userId)
    .executeTakeFirst();
  return Boolean(decision);
}
