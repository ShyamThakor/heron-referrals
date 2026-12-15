import { incompleteHardeningMigrations } from './migration-recovery.js';
import { safeErrorContext } from '../infrastructure/safe-errors.js';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileMigrationProvider, Migrator } from 'kysely';
import { database } from '../config/database.js';

const migrationDirectory = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

async function createMigrator(): Promise<Migrator> {
  await mkdir(migrationDirectory, { recursive: true });

  return new Migrator({
    db: database,
    provider: new FileMigrationProvider({
      fs: await import('node:fs/promises'),
      path: await import('node:path'),
      migrationFolder: migrationDirectory,
    }),
  });
}

async function showStatus(migrator: Migrator): Promise<void> {
  const migrations = await migrator.getMigrations();
  if (migrations.length === 0) {
    console.log('No migration files found.');
    return;
  }

  for (const migration of migrations) {
    const status = migration.executedAt
      ? `applied (${migration.executedAt.toISOString()})`
      : 'pending';
    console.log(`${migration.name}: ${status}`);
  }
}

async function runMigrations(migrator: Migrator): Promise<void> {
  const incomplete = incompleteHardeningMigrations(
    await migrator.getMigrations(), await database.introspection.getTables(),
  );
  if (incomplete.length) {
    console.error('Migration stopped. Existing objects found for pending migrations:', incomplete);
    console.error('Follow the partial migration recovery procedure in the README.');
    throw new Error('Pending migration requires schema reconciliation');
  }
  const { error, results } = await migrator.migrateToLatest();

  for (const result of results ?? []) {
    if (result.status === 'Success') {
      console.log(`Applied migration: ${result.migrationName}`);
    } else if (result.status === 'Error') {
      console.error(`Migration failed: ${result.migrationName}`);
    } else {
      console.error(`Migration was not executed: ${result.migrationName}`);
    }
  }

  if (error) {
    console.error('Kysely migration error:', safeErrorContext(error));
    throw error;
  }
  if (results?.some((result) => result.status !== 'Success')) {
    throw new Error('One or more migrations did not complete successfully');
  }
  if (!results?.length) {
    console.log('No pending migrations.');
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'migrate';
  if (command !== 'migrate' && command !== 'status') {
    throw new Error(`Unknown migration command "${command}". Use "migrate" or "status".`);
  }

  try {
    const migrator = await createMigrator();
    if (command === 'status') {
      await showStatus(migrator);
    } else {
      await runMigrations(migrator);
    }
  } finally {
    await database.destroy();
  }
}

main().catch((error: unknown) => {
  console.error('Database migration command failed:', safeErrorContext(error));
  process.exitCode = 1;
});
