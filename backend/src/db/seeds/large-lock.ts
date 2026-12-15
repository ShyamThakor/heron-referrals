import { sql, type Kysely } from 'kysely';
import type { Database } from '../types.js';
import { LARGE_NAMESPACE } from './large-data.js';
import { LargeSeedError } from './large-seed.js';

export async function withCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<unknown>, label: string): Promise<T> {
  let failed = false;
  try {
    return await work();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (!failed) throw error;
      console.error(`Also failed to ${label}.`);
    }
  }
}

export function withLargeSeedLock<T>(db: Kysely<Database>, work: (connection: Kysely<Database>) => Promise<T>) {
  return db.connection().execute(async (connection) => {
    const { rows: [lock] } = await sql<{ acquired: number | null }>`select get_lock(${LARGE_NAMESPACE}, 10) as acquired`.execute(connection);
    if (lock?.acquired !== 1) throw new LargeSeedError('Could not acquire the large-seed lock. Another invocation may still be running.');
    return withCleanup(() => work(connection), async () => {
      const { rows: [lock] } = await sql<{ released: number | null }>`select release_lock(${LARGE_NAMESPACE}) as released`.execute(connection);
      if (lock?.released !== 1) throw new LargeSeedError('Could not release the large-seed lock.');
    }, 'release the large-seed lock');
  });
}
