import { randomUUID } from 'node:crypto';
import type { UserRole } from '../db/types.js';
import { getRedisClient } from '../infrastructure/dependencies.js';

export interface SessionData {
  sessionId: string;
  userId: string;
  organisationId: string;
  role: UserRole;
  email: string;
  name: string;
  timezone: string;
  userRevision?: number;
  createdAt: string;
  expiresAt: string;
}

export interface CreateSessionInput {
  userId: string;
  organisationId: string;
  role: UserRole;
  email: string;
  name: string;
  timezone: string;
  userRevision?: number;
}

export interface SessionStore {
  create(input: CreateSessionInput, ttlSeconds: number): Promise<SessionData>;
  get(sessionId: string): Promise<SessionData | null>;
  revoke(sessionId: string): Promise<boolean>;
}

const SESSION_KEY_PREFIX = 'auth:session:';

export function sessionRedisKey(sessionId: string): string {
  return `${SESSION_KEY_PREFIX}${sessionId}`;
}

export class RedisSessionStore implements SessionStore {
  async create(
    input: CreateSessionInput,
    ttlSeconds: number,
  ): Promise<SessionData> {
    const client = getRedisClient();
    const sessionId = randomUUID();
    const now = Date.now();
    const session: SessionData = {
      sessionId,
      userId: input.userId,
      organisationId: input.organisationId,
      role: input.role,
      email: input.email,
      name: input.name,
      timezone: input.timezone,
      userRevision: input.userRevision,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
    };

    await client.set(sessionRedisKey(sessionId), JSON.stringify(session), {
      EX: ttlSeconds,
    });

    return session;
  }

  async get(sessionId: string): Promise<SessionData | null> {
    if (!sessionId) {
      return null;
    }
    const client = getRedisClient();
    const raw = await client.get(sessionRedisKey(sessionId));
    if (!raw) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw) as SessionData;
      if (new Date(parsed.expiresAt).getTime() <= Date.now()) {
        await this.revoke(sessionId);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async revoke(sessionId: string): Promise<boolean> {
    if (!sessionId) {
      return false;
    }
    const client = getRedisClient();
    const deletedCount = await client.del(sessionRedisKey(sessionId));
    return deletedCount > 0;
  }
}

export const redisSessionStore = new RedisSessionStore();
