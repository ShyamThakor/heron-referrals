import type { NextFunction, Request, Response } from 'express';
import type { AuthConfig } from '../config/auth.js';
import type { UserRole } from '../db/types.js';
import { InvalidTokenError, verifyAccessToken, type AccessTokenClaims } from './jwt.js';
import type { SessionStore } from './session.js';
import type { AuthenticatedUser } from './types.js';

export interface ActiveUserRecord {
  id: string;
  organisation_id: string;
  role: UserRole;
  email: string;
  name: string;
  timezone: string;
  is_active: boolean | number;
  session_revision?: number;
}

export interface AuthenticateDependencies {
  authConfig: AuthConfig;
  sessionStore: SessionStore;
  findUserByIdAndOrganisation: (
    userId: string,
    organisationId: string,
  ) => Promise<ActiveUserRecord | null>;
}

export class ForbiddenError extends Error {
  readonly statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class UnauthorizedError extends Error {
  readonly statusCode = 401;

  constructor(message: string) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export function extractBearerToken(authorizationHeader?: string): string | null {
  if (!authorizationHeader) {
    return null;
  }

  const [scheme, token, ...extra] = authorizationHeader.trim().split(/\s+/);
  if (extra.length > 0 || !scheme || !token || scheme.toLowerCase() !== 'bearer') {
    return null;
  }

  return token;
}

export function createAuthenticateMiddleware(
  dependencies: AuthenticateDependencies,
) {
  return async function authenticate(
    request: Request,
    response: Response,
    next: NextFunction,
  ): Promise<void> {
    const token = extractBearerToken(request.header('authorization'));
    if (!token) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }

    let claims;
    try {
      claims = verifyAccessToken(token, dependencies.authConfig);
    } catch (error) {
      if (error instanceof InvalidTokenError) {
        response.status(401).json({ error: 'Invalid or expired token' });
        return;
      }
      next(error);
      return;
    }

    try {
      request.auth = await resolveStaffIdentity(dependencies, claims);
      next();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        response.status(401).json({ error: error.message });
      } else {
        next(error);
      }
    }
  };
}

export async function resolveStaffIdentity(
  dependencies: AuthenticateDependencies,
  claims: Pick<AccessTokenClaims, 'sid' | 'sub' | 'org' | 'exp'>,
): Promise<AuthenticatedUser> {
  if (claims.exp <= Math.floor(Date.now() / 1000)) throw new UnauthorizedError('Invalid or expired token');
  const session = await dependencies.sessionStore.get(claims.sid);
  if (!session || session.userId !== claims.sub || session.organisationId !== claims.org) {
    throw new UnauthorizedError('Session is invalid or revoked');
  }
  const user = await dependencies.findUserByIdAndOrganisation(claims.sub, claims.org);
  if (!user || !Boolean(user.is_active)) {
    await dependencies.sessionStore.revoke(claims.sid);
    throw new UnauthorizedError('User account is inactive or unavailable');
  }
  if ((user.session_revision ?? 0) !== (session.userRevision ?? 0)) {
    await dependencies.sessionStore.revoke(claims.sid);
    throw new UnauthorizedError('Session is invalid or revoked');
  }
  return {
    userId: user.id, organisationId: user.organisation_id, role: user.role, email: user.email,
    name: user.name, timezone: user.timezone, sessionId: session.sessionId,
  };
}

export function requireRoles(...allowedRoles: UserRole[]) {
  const allowed = new Set<UserRole>(allowedRoles);
  return function authorizeRoles(
    request: Request,
    response: Response,
    next: NextFunction,
  ): void {
    if (!request.auth) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (!allowed.has(request.auth.role)) {
      response.status(403).json({ error: 'Insufficient permissions' });
      return;
    }

    next();
  };
}

export function requireOrganisationAccess(
  getTargetOrganisationId: (request: Request) => string | undefined,
) {
  return function enforceOrganisationAccess(
    request: Request,
    response: Response,
    next: NextFunction,
  ): void {
    if (!request.auth) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }

    const targetOrganisationId = getTargetOrganisationId(request);
    if (
      targetOrganisationId !== undefined &&
      targetOrganisationId !== request.auth.organisationId
    ) {
      response.status(403).json({ error: 'Cross-organisation access is forbidden' });
      return;
    }

    next();
  };
}

export function getAuthenticatedUser(request: Request): AuthenticatedUser {
  if (!request.auth) {
    throw new UnauthorizedError('Authentication required');
  }
  return request.auth;
}

export function assertSameOrganisation(
  auth: AuthenticatedUser,
  targetOrganisationId: string,
): void {
  if (auth.organisationId !== targetOrganisationId) {
    throw new ForbiddenError('Cross-organisation access is forbidden');
  }
}
