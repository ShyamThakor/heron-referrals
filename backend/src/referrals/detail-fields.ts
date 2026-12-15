import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';

export async function referralStaffNames(db: Kysely<Database>, organisationId: string, ids: (string | null)[]) {
  const userIds = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!userIds.length) return new Map<string, string>();
  const users = await db.selectFrom('users').select(['id', 'name'])
    .where('organisation_id', '=', organisationId).where('id', 'in', userIds).execute();
  return new Map(users.map(({ id, name }) => [id, name]));
}

export function referralReviewerIds(value: unknown): string[] {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; }
    catch { return []; }
  }
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

export const referralHistoryActions = [
  'referral.uploaded', 'referral.triage_reassigned', 'referral.booked',
  'referral.rebooked', 'referral.seen',
] as const;

function historyAssignment(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const { group, reviewerNames } = value as Record<string, unknown>;
  if (group !== null && group !== 'named_users' && group !== 'all_clinicians' && group !== 'all_admins') return null;
  return {
    group,
    reviewerNames: Array.isArray(reviewerNames) ? reviewerNames.filter((name): name is string => typeof name === 'string') : [],
  };
}

export function referralAssignmentChange(value: unknown) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; }
    catch { return null; }
  }
  if (!value || typeof value !== 'object') return null;
  const { submissionRound, previousAssignment, newAssignment } = value as Record<string, unknown>;
  const previous = historyAssignment(previousAssignment);
  const next = historyAssignment(newAssignment);
  return previous && next && typeof submissionRound === 'number' ? { submissionRound, previous, next } : null;
}
