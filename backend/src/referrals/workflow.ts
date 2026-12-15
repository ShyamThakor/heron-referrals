import type { ReferralStatus } from '../db/types.js';

export class InvalidWorkflowTransitionError extends Error {
  readonly statusCode = 409;

  constructor(
    readonly from: ReferralStatus,
    readonly to: ReferralStatus,
  ) {
    super(`Invalid referral status transition from "${from}" to "${to}"`);
    this.name = 'InvalidWorkflowTransitionError';
  }
}

const ALLOWED_TRANSITIONS: Record<ReferralStatus, ReadonlySet<ReferralStatus>> = {
  received: new Set<ReferralStatus>(['awaiting_triage', 'rejected']),
  awaiting_triage: new Set<ReferralStatus>(['on_hold', 'rejected', 'triaged']),
  on_hold: new Set<ReferralStatus>(['awaiting_triage', 'rejected']),
  rejected: new Set<ReferralStatus>(),
  triaged: new Set<ReferralStatus>(['booked']),
  booked: new Set<ReferralStatus>(['booked', 'seen']),
  seen: new Set<ReferralStatus>(),
};

export const referralStatuses = Object.keys(ALLOWED_TRANSITIONS) as ReferralStatus[];

export function canTransitionReferralStatus(
  from: ReferralStatus,
  to: ReferralStatus,
): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function assertValidReferralTransition(
  from: ReferralStatus,
  to: ReferralStatus,
): void {
  if (!canTransitionReferralStatus(from, to)) {
    throw new InvalidWorkflowTransitionError(from, to);
  }
}
