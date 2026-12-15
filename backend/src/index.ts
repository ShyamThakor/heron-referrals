import { requireCutoverMigrations } from './db/migration-recovery.js';
import { database } from './config/database.js';
import { safeErrorContext } from './infrastructure/safe-errors.js';
import { startApi } from './api/server.js';
import { startWorker } from './worker/worker.js';

const mode = process.env.APP_MODE ?? 'api';

try {
  if (mode === 'api' || mode === 'worker') {
    // Fail before serving traffic or consuming jobs if the cutover schema is missing.
    await requireCutoverMigrations(database);
  }
  if (mode === 'api') {
    await startApi();
  } else if (mode === 'worker') {
    await startWorker();
  } else {
    throw new Error(`Unsupported APP_MODE: ${mode}`);
  }
} catch (error) {
  console.error('Backend startup failed:', safeErrorContext(error));
  await database.destroy().catch(() => {});
  process.exitCode = 1;
}
