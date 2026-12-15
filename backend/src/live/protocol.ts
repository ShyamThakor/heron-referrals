export const REFERRAL_CHANNEL = 'heron:live:referrals:v1';
export const PRESENCE_CHANNEL = 'heron:live:presence:v1';

export interface ReferralUpdate {
  eventId: string;
  referralId: string;
  version: number;
}

export interface InternalReferralUpdate extends ReferralUpdate {
  organisationId: string;
  clinicalOnly: boolean;
}
