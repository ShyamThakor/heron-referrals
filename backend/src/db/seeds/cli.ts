import { sql } from 'kysely';
import { DEMO_NAMESPACE } from './demo-data.js';
import { DemoSeedConflict, parseDemoArguments, seedDemo, SeedArgumentError } from './demo-seed.js';

async function withCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<unknown>, label: string): Promise<T> {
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

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'demo') throw new DemoSeedConflict('Usage: db:seed:demo [--as-of <ISO timestamp>]');
  const asOf = parseDemoArguments(args);
  const { database } = await import('../../config/database.js');
  await withCleanup(async () => {
    const result = await database.connection().execute(async (connection) => {
      // MySQL advisory locks belong to a connection, so acquire, seed, and release on this connection.
      const { rows: [lock] } = await sql<{ acquired: number | null }>`select get_lock(${DEMO_NAMESPACE}, 10) as acquired`.execute(connection);
      if (lock?.acquired !== 1) throw new DemoSeedConflict('Could not acquire the demo seed lock.');
      return withCleanup(() => seedDemo(connection, asOf),
        () => sql`select release_lock(${DEMO_NAMESPACE})`.execute(connection), 'release the demo seed lock');
    });
    console.log(`Demo seed ${result.created ? 'created' : 'already applied'} for ${asOf.toISOString()}.`);
    for (const { organisation, users } of result.tenants) {
      console.log(`${organisation.name} (${organisation.id}): ${users.map(({ email }) => email).join(', ')}`);
    }
  }, () => database.destroy(), 'close the database pool');
}

main().catch((error: unknown) => {
  // Driver error messages can include inserted data. Report the code alone.
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  const message = error instanceof DemoSeedConflict || error instanceof SeedArgumentError
    ? error.message : typeof code === 'string' ? code : 'Check the database connection and applied migrations.';
  console.error(`Demo seed failed. ${message}`);
  process.exitCode = 1;
});
