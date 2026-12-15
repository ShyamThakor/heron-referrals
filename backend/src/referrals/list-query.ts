import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/types.js';
import type { ReferralSpecialty, ReferralUrgency } from '../db/types.js';
import { parseReferralInstant } from './instant.js';
import { referralStatuses } from './workflow.js';

const SPECIALTIES = [
  'cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other',
] as const satisfies readonly ReferralSpecialty[];
const URGENCIES = ['routine', 'soon', 'urgent'] as const satisfies readonly ReferralUrgency[];
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const FILTER_PARAMS = ['status', 'specialty', 'urgency', 'clinicianId', 'clinicianScope', 'receivedFrom', 'receivedTo'];
const KNOWN_PARAMS = new Set([...FILTER_PARAMS, 'sort', 'direction', 'limit', 'cursor']);
const NONCE_BYTES = 12;
const AUTH_TAG_END = NONCE_BYTES + 16;
const POSITION_BYTES = 24 + 1 + 36; // ISO UTC timestamp, delimiter, UUID.

export class ReferralListError extends Error {
  constructor(message: string, readonly code?: 'INVALID_CURSOR') {
    super(message);
  }
}

function readEnum<const T extends string>(name: string, value: string | undefined, choices: readonly T[]): T | undefined {
  if (value === undefined) return;
  const match = choices.find((choice) => choice === value);
  if (match === undefined) throw new ReferralListError(`Invalid ${name}`);
  return match;
}

function readInstant(name: string, value: string | undefined) {
  if (value === undefined) return;
  const instant = parseReferralInstant(value);
  if (!instant) throw new ReferralListError(`${name} must be an ISO timestamp with an explicit UTC offset`);
  return instant;
}

export function parseReferralListQuery(params: URLSearchParams) {
  const values = new Map<string, string>();
  for (const [key, value] of params) {
    if (!KNOWN_PARAMS.has(key)) throw new ReferralListError('Unknown listing parameter');
    if (values.has(key)) throw new ReferralListError(`Repeated ${key} parameter`);
    values.set(key, value);
  }
  const filter = (name: string) => values.get(name)?.trim() || undefined;
  const clinicianId = filter('clinicianId')?.toLowerCase();
  if (clinicianId && !UUID.test(clinicianId)) throw new ReferralListError('Invalid clinicianId');
  const scope = readEnum('clinicianScope', filter('clinicianScope'), ['current', 'participated']);
  if (scope && !clinicianId) throw new ReferralListError('clinicianScope requires clinicianId');
  const receivedFrom = readInstant('receivedFrom', filter('receivedFrom'));
  const receivedTo = readInstant('receivedTo', filter('receivedTo'));
  if (receivedFrom && receivedTo && receivedFrom >= receivedTo) {
    throw new ReferralListError('receivedFrom must be earlier than receivedTo');
  }
  const rawLimit = values.get('limit') ?? '25';
  if (!/^(?:[1-9]\d?|100)$/.test(rawLimit)) throw new ReferralListError('limit must be an integer from 1 to 100');
  return {
    filters: {
      status: readEnum('status', filter('status'), referralStatuses),
      specialty: readEnum('specialty', filter('specialty'), SPECIALTIES),
      urgency: readEnum('urgency', filter('urgency'), URGENCIES),
      clinicianId,
      clinicianScope: clinicianId ? scope ?? 'current' as const : undefined,
      receivedFrom,
      receivedTo,
    },
    sort: readEnum('sort', values.get('sort'), ['receivedAt', 'updatedAt']) ?? 'receivedAt',
    direction: readEnum('direction', values.get('direction'), ['asc', 'desc']) ?? 'desc',
    limit: Number(rawLimit),
    cursor: values.get('cursor'),
  };
}

export type ReferralListQuery = ReturnType<typeof parseReferralListQuery>;
type Position = { timestamp: Date; id: string };

function cursorContext(auth: AuthenticatedUser, query: ReferralListQuery): Buffer {
  return Buffer.from(JSON.stringify([auth.userId, auth.organisationId, query.filters, query.sort, query.direction]));
}

export class ReferralListCursor {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = createHmac('sha256', secret).update('heron/referral-list/cursor/v1').digest();
  }

  encode(position: Position, auth: AuthenticatedUser, query: ReferralListQuery): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(cursorContext(auth, query));
    const encrypted = Buffer.concat([cipher.update(`${position.timestamp.toISOString()}|${position.id}`), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  decode(value: string, auth: AuthenticatedUser, query: ReferralListQuery): Position {
    try {
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(value)) throw new Error();
      const bytes = Buffer.from(value, 'base64url');
      if (bytes.length !== AUTH_TAG_END + POSITION_BYTES || bytes.toString('base64url') !== value) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, NONCE_BYTES));
      decipher.setAAD(cursorContext(auth, query));
      decipher.setAuthTag(bytes.subarray(NONCE_BYTES, AUTH_TAG_END));
      const decoded = Buffer.concat([decipher.update(bytes.subarray(AUTH_TAG_END)), decipher.final()]).toString('utf8');
      const [instant, id, extra] = decoded.split('|');
      const timestamp = parseReferralInstant(instant);
      if (!timestamp || timestamp.toISOString() !== instant || !UUID.test(id) || extra !== undefined) throw new Error();
      return { timestamp, id };
    } catch {
      throw new ReferralListError('Invalid cursor. Start from the first page.', 'INVALID_CURSOR');
    }
  }
}
