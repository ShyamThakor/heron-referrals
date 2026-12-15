import type { Response } from 'express';

export class ReferralVersionConflict extends Error {
  readonly statusCode = 409;

  constructor(readonly currentVersion: number) {
    super('Referral was modified. Reload the referral and review the latest changes.');
  }
}

export function sendReferralVersionConflict(error: unknown, response: Response): boolean {
  if (!(error instanceof ReferralVersionConflict)) return false;
  response.status(409).json({ error: error.message, code: 'REFERRAL_VERSION_CONFLICT', currentVersion: error.currentVersion });
  return true;
}
