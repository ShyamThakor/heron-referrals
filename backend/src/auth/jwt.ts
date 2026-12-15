import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthConfig } from '../config/auth.js';
import type { UserRole } from '../db/types.js';

export interface AccessTokenClaims {
  sub: string;
  org: string;
  role: UserRole;
  sid: string;
  iss: string;
  iat: number;
  exp: number;
}

export interface SignAccessTokenInput {
  userId: string;
  organisationId: string;
  role: UserRole;
  sessionId: string;
}

const VALID_ROLES = new Set<UserRole>(['admin', 'coordinator', 'clinician']);

function base64UrlEncode(input: string | Buffer): string {
  return (typeof input === 'string' ? Buffer.from(input, 'utf8') : input).toString(
    'base64url',
  );
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

function signHmacSha256(data: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

export function signAccessToken(
  input: SignAccessTokenInput,
  config: AuthConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const claims: AccessTokenClaims = {
    sub: input.userId,
    org: input.organisationId,
    role: input.role,
    sid: input.sessionId,
    iss: config.jwtIssuer,
    iat: nowSeconds,
    exp: nowSeconds + config.sessionTtlSeconds,
  };
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const signature = base64UrlEncode(signHmacSha256(signingInput, config.jwtSecret));

  return `${signingInput}.${signature}`;
}

export class InvalidTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTokenError';
  }
}

export function verifyAccessToken(
  token: string,
  config: AuthConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): AccessTokenClaims {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new InvalidTokenError('Malformed JWT');
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new InvalidTokenError('Malformed JWT');
  }

  let header: { alg?: unknown; typ?: unknown };
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader)) as {
      alg?: unknown;
      typ?: unknown;
    };
  } catch {
    throw new InvalidTokenError('Invalid JWT header');
  }

  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    throw new InvalidTokenError('Unsupported JWT algorithm or type');
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSignature = signHmacSha256(signingInput, config.jwtSecret);
  const actualSignature = Buffer.from(encodedSignature, 'base64url');

  if (
    actualSignature.length !== expectedSignature.length ||
    !timingSafeEqual(actualSignature, expectedSignature)
  ) {
    throw new InvalidTokenError('Invalid JWT signature');
  }

  let claims: Partial<AccessTokenClaims>;
  try {
    claims = JSON.parse(base64UrlDecode(encodedPayload)) as Partial<AccessTokenClaims>;
  } catch {
    throw new InvalidTokenError('Invalid JWT payload');
  }

  if (
    typeof claims.sub !== 'string' ||
    !claims.sub ||
    typeof claims.org !== 'string' ||
    !claims.org ||
    typeof claims.sid !== 'string' ||
    !claims.sid ||
    typeof claims.role !== 'string' ||
    !VALID_ROLES.has(claims.role as UserRole) ||
    claims.iss !== config.jwtIssuer ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number'
  ) {
    throw new InvalidTokenError('Invalid JWT claims');
  }

  if (claims.exp <= nowSeconds) {
    throw new InvalidTokenError('JWT has expired');
  }

  return claims as AccessTokenClaims;
}
