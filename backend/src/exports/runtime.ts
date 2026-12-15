import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { safeErrorContext, safeUuid } from '../infrastructure/safe-errors.js';
import type { CsvExportService } from './service.js';

const QUEUE = 'heron-csv-exports';

export async function startCsvExportWorker(connection: Redis, service: CsvExportService) {
  const producer = connection.duplicate({ enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 5000 });
  producer.on('error', (error) => console.error('CSV queue connection failed', safeErrorContext(error)));
  const queue = new Queue(QUEUE, { connection: producer });
  queue.on('error', (error) => console.error('CSV queue failed', safeErrorContext(error)));
  const worker = new Worker(QUEUE, async ({ data }) => {
    if (!safeUuid(data?.id) || !safeUuid(data?.organisationId)) throw new Error('Invalid CSV export job');
    await service.process(data);
  }, { connection, concurrency: 1 });
  worker.on('error', (error) => console.error('CSV worker failed', safeErrorContext(error)));
  worker.on('failed', (job, error) => console.error('CSV export failed', {
    id: safeUuid(job?.data?.id), ...safeErrorContext(error),
  }));
  await worker.waitUntilReady();
  let sweep: Promise<void> | undefined;
  let cleanup = 0;
  const run = () => {
    if (sweep) return;
    const purge = Date.now() >= cleanup;
    if (purge) cleanup = Date.now() + 60_000;
    sweep = Promise.allSettled([
      service.dispatch(async (job) => {
        await queue.add('export', job, { removeOnComplete: true, removeOnFail: { count: 100 } });
      }),
      purge ? service.purgeExpired() : Promise.resolve(),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') console.error('CSV export sweep failed', safeErrorContext(result.reason));
      }
    }).finally(() => { sweep = undefined; });
  };
  run();
  const timer = setInterval(run, 2000);
  return async () => {
    clearInterval(timer);
    await sweep;
    await Promise.all([worker.close(), queue.close()]);
    await producer.quit();
  };
}
