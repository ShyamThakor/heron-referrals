import { performance } from 'node:perf_hooks';
import { withCleanup, withLargeSeedLock } from './large-lock.js';
import { LargeSeedError, parseLargeArguments, seedLarge } from './large-seed.js';

async function main() {
  const options = parseLargeArguments(process.argv.slice(2));
  const { database } = await import('../../config/database.js');
  const started = performance.now();
  let lastProgress = -Infinity;
  await withCleanup(async () => {
    const result = await withLargeSeedLock(database, (connection) => seedLarge(connection, options, (completed, total) => {
      const now = performance.now();
      if (completed === total || now - lastProgress >= 2_000) {
        console.log(`Large seed: ${completed}/${total} committed in ${((now - started) / 1000).toFixed(1)}s.`);
        lastProgress = now;
      }
    }));
    console.log(`Large seed complete for organisation ${result.organisationId}, reference ${result.asOf}.`);
  }, () => database.destroy(), 'close the database pool');
}

main().catch((error: unknown) => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  const message = error instanceof LargeSeedError ? error.message
    : typeof code === 'string' ? code : 'Check the database connection and applied migrations.';
  console.error(`Large seed failed. ${message}`);
  process.exitCode = 1;
});
