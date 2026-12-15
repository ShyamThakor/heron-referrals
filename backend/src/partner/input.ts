import { validAppointmentReference } from '../referrals/attendance.js';
import { parseReferralInstant } from '../referrals/instant.js';
import { referralStatuses } from '../referrals/workflow.js';

export const UUID_PATTERN = '^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$';
const uuid = new RegExp(UUID_PATTERN);

export class PartnerInputError extends Error {}

export function readId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new PartnerInputError('Invalid ID');
  return value.toLowerCase();
}

export function readFields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PartnerInputError('A request object is required');
  }
  if (Object.keys(value).some((field) => !allowed.includes(field))) {
    throw new PartnerInputError('Unsupported request field');
  }
  return value as Record<string, unknown>;
}

export function readReference(value: unknown, field: string): string {
  if (!validAppointmentReference(value)) {
    throw new PartnerInputError(`${field} must be a non-blank string of up to 255 characters without control characters`);
  }
  return value;
}

export function readListQuery(value: unknown) {
  const fields = readFields(value, ['state', 'changedSince', 'cursor', 'limit']);
  const state = referralStatuses.find((status) => status === fields.state);
  if (fields.state !== undefined && !state) throw new PartnerInputError('Invalid state');
  const changedSince = parseReferralInstant(fields.changedSince);
  if (fields.changedSince !== undefined && !changedSince) {
    throw new PartnerInputError('changedSince must be an ISO timestamp with an explicit UTC offset');
  }
  const limit = fields.limit ?? '25';
  if (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit)) {
    throw new PartnerInputError('limit must be an integer from 1 to 100');
  }
  const cursor = fields.cursor;
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]{82}\.[A-Za-z0-9_-]{43}$/.test(cursor))) {
    throw new PartnerInputError('Invalid cursor');
  }
  return { state, changedSince, limit: Number(limit), cursor };
}
