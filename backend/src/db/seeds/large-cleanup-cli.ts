import { parseCleanupArguments, runCleanupTransaction } from './large-cleanup.js';
import { withCleanup, withLargeSeedLock } from './large-lock.js';
import { LargeSeedError } from './large-seed.js';

async function main() {
  const confirm = parseCleanupArguments(process.argv.slice(2));
  const { database } = await import('../../config/database.js');
  const counts = await withCleanup(() => withLargeSeedLock(database, (connection) => runCleanupTransaction(connection, confirm)),
    () => database.destroy(), 'close the database pool');
  console.log(confirm ? 'Deleted benchmark records:' : 'Dry run. Benchmark records that would be deleted:');
  for (const [entity, count] of Object.entries(counts)) console.log(`${entity}: ${count}`);
}

main().catch((error: unknown) => {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  const message = error instanceof LargeSeedError ? error.message
    : typeof code === 'string' ? code : 'Check the database connection and applied migrations.';
  console.error(`Large-seed cleanup failed. ${message}`);
  process.exitCode = 1;
});
