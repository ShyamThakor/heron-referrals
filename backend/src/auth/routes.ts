import { Router, type RequestHandler } from 'express';
import type { AuthConfig } from '../config/auth.js';
import { signAccessToken } from './jwt.js';
import type { LoginUserRecord } from './repository.js';
import {
  consumePasswordVerificationTiming,
  verifyPassword,
} from './password.js';
import type { SessionStore } from './session.js';

export interface AuthRouterDependencies {
  authConfig: AuthConfig;
  sessionStore: SessionStore;
  authenticate: RequestHandler;
  findLoginCandidatesByEmail: (email: string, limit: number) => Promise<LoginUserRecord[]>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const MAX_LOGIN_CANDIDATES = 4;

export function createAuthRouter(dependencies: AuthRouterDependencies): Router {
  const router = Router();

  router.post('/login', async (request, response, next) => {
    try {
      const body = request.body as Record<string, unknown> | undefined;
      const email = asNonEmptyString(body?.email)?.toLowerCase() ?? null;
      const password =
        typeof body?.password === 'string' && body.password.length > 0
          ? body.password
          : null;

      if (!email || !password) {
        response.status(400).json({
          error: 'Email and password are required',
        });
        return;
      }

      const candidates = await dependencies.findLoginCandidatesByEmail(email, MAX_LOGIN_CANDIDATES + 1);
      const matches: LoginUserRecord[] = [];
      // Fail closed on overflow. Never authenticate against a partial account list.
      // Dummy checks keep the number of scrypt operations independent of candidate count.
      for (let index = 0; index < MAX_LOGIN_CANDIDATES; index++) {
        const candidate = candidates.length <= MAX_LOGIN_CANDIDATES ? candidates[index] : undefined;
        if (!candidate) await consumePasswordVerificationTiming(password);
        else if (await verifyPassword(password, candidate.password_hash)) matches.push(candidate);
      }
      if (matches.length !== 1) {
        response.status(401).json({ error: 'Invalid credentials' });
        return;
      }

      const [user] = matches;
      if (!Boolean(user.is_active)) {
        response.status(403).json({ error: 'User account is inactive' });
        return;
      }

      const session = await dependencies.sessionStore.create(
        {
          userId: user.id,
          organisationId: user.organisation_id,
          role: user.role,
          email: user.email,
          name: user.name,
          timezone: user.timezone,
          ...(user.session_revision ? { userRevision: user.session_revision } : {}),
        },
        dependencies.authConfig.sessionTtlSeconds,
      );

      const accessToken = signAccessToken(
        {
          userId: user.id,
          organisationId: user.organisation_id,
          role: user.role,
          sessionId: session.sessionId,
        },
        dependencies.authConfig,
      );

      response.status(200).json({
        accessToken,
        tokenType: 'Bearer',
        expiresIn: dependencies.authConfig.sessionTtlSeconds,
        user: {
          id: user.id,
          organisationId: user.organisation_id,
          name: user.name,
          email: user.email,
          role: user.role,
          timezone: user.timezone,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/logout', dependencies.authenticate, async (request, response, next) => {
    try {
      if (!request.auth) {
        response.status(401).json({ error: 'Authentication required' });
        return;
      }
      await dependencies.sessionStore.revoke(request.auth.sessionId);
      response.status(200).json({ status: 'logged_out' });
    } catch (error) {
      next(error);
    }
  });

  router.get('/me', dependencies.authenticate, (request, response) => {
    if (!request.auth) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }

    response.status(200).json({
      user: {
        id: request.auth.userId,
        organisationId: request.auth.organisationId,
        name: request.auth.name,
        email: request.auth.email,
        role: request.auth.role,
        timezone: request.auth.timezone,
      },
    });
  });

  return router;
}
