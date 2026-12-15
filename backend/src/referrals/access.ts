import { sql, type ExpressionBuilder, type Kysely, type SqlBool } from 'kysely';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, ReferralsTable, TriageEligibleGroup, UserRole } from '../db/types.js';

const WAITING_STATUS = 'awaiting_triage';
const NAMED_GROUP = 'named_users';
const GROUP_BY_ROLE = { clinician: 'all_clinicians', admin: 'all_admins' } as const;
type TriageRole = keyof typeof GROUP_BY_ROLE;

function isTriageRole(role: UserRole): role is TriageRole {
  return role === 'clinician' || role === 'admin';
}

export function hasOrganisationWideReferralAccess(role: UserRole): boolean {
  return role === 'coordinator' || role === 'admin';
}

export function isUserEligibleForTriage(
  userId: string,
  role: UserRole,
  eligibleGroup: TriageEligibleGroup | null,
  eligibleUserIds: unknown,
): boolean {
  if (!isTriageRole(role)) return false;
  if (eligibleGroup === GROUP_BY_ROLE[role]) return true;
  if (eligibleGroup !== NAMED_GROUP) return false;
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
  return referral.status === WAITING_STATUS
    && referral.submitted_by_user_id !== auth.userId
    && isUserEligibleForTriage(auth.userId, auth.role, referral.eligible_group, referral.eligible_user_ids_json);
}

export async function canReadReferral(
  db: Kysely<Database>,
  auth: AuthenticatedUser,
  referral: Parameters<typeof isWaitingForUser>[1] & Pick<ReferralsTable, 'id' | 'organisation_id'>,
): Promise<boolean> {
  if (referral.organisation_id !== auth.organisationId) return false;
  if (hasOrganisationWideReferralAccess(auth.role)) return true;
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

type ReferralExpression = ExpressionBuilder<Database, 'referrals'>;

// SQL form of isWaitingForUser. JSON_OVERLAPS tests direct array membership,
// including historical values stored as a JSON-encoded string.
export function waitingReferralPredicate(eb: ReferralExpression, userId: string, role: TriageRole) {
  const stored = eb.ref('referrals.eligible_user_ids_json');
  const eligibleIds = sql`case when json_type(${stored}) = 'STRING'
    then case when json_valid(json_unquote(${stored})) then json_unquote(${stored}) end
    else ${stored} end`;
  return eb.and([
    eb('referrals.status', '=', WAITING_STATUS),
    eb.or([
      eb('referrals.submitted_by_user_id', 'is', null),
      eb('referrals.submitted_by_user_id', '!=', userId),
    ]),
    eb.or([
      eb('referrals.eligible_group', '=', GROUP_BY_ROLE[role]),
      eb.and([
        eb('referrals.eligible_group', '=', NAMED_GROUP),
        sql<SqlBool>`(json_type(${eligibleIds}) = 'ARRAY' and json_overlaps(${eligibleIds}, json_array(${userId})))`,
      ]),
    ]),
  ]);
}

export function referralDecisionQuery(eb: ReferralExpression, userId: string) {
  return eb.selectFrom('triage_decisions').select('triage_decisions.id')
    .whereRef('triage_decisions.organisation_id', '=', 'referrals.organisation_id')
    .whereRef('triage_decisions.referral_id', '=', 'referrals.id')
    .where('triage_decisions.decided_by_user_id', '=', userId);
}
