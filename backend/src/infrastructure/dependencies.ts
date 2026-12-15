import { safeErrorContext } from './safe-errors.js';
import { sql } from 'kysely';
import { createClient } from 'redis';
import { database } from '../config/database.js';

const redis = createClient({
  url: `redis://${process.env.REDIS_HOST ?? 'redis'}:${process.env.REDIS_PORT ?? 6379}`,
  disableOfflineQueue: true,
  socket: {
    connectTimeout: 5000,
    reconnectStrategy: (retries) => Math.min(retries * 200, 5000),
  },
});

redis.on('error', (error) => {
  console.error('Redis client error:', safeErrorContext(error));
});

export async function connectRedis(): Promise<void> {
  if (!redis.isOpen) {
    await redis.connect();
  }
}

export function getRedisClient() {
  return redis;
}

export async function checkMysql(): Promise<void> {
  await sql`select 1`.execute(database);
}

export async function checkRedis(): Promise<void> {
  await redis.ping();
}

export async function closeDependencies(): Promise<void> {
  const operations: Promise<unknown>[] = [database.destroy()];
  if (redis.isOpen) {
    operations.push(redis.quit());
  }
  await Promise.all(operations);
}
