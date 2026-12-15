import { CsvExportService } from '../exports/service.js';
import { startCsvExportWorker } from '../exports/runtime.js';
import { NotificationEvents } from '../notifications/events.js';
import { startNotificationWorker } from '../notifications/runtime.js';
import { safeErrorContext, safeUuid } from '../infrastructure/safe-errors.js';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { auditService } from '../audit/instance.js';
import { database } from '../config/database.js';
import type { StorageConfig } from '../config/storage.js';
import { processReferralExtractionJob } from '../extraction/processor.js';
import { RECOVERY_INTERVAL_MS, recoverStalePendingDocuments } from '../extraction/recovery.js';
import {
  BullMqReferralExtractionQueue,
  EXTRACT_REFERRAL_PDF_JOB,
  REFERRAL_QUEUE_NAME,
  type ReferralExtractionJobData,
} from '../queue/referral-extraction.js';
import { S3StorageService } from '../storage/s3.js';

export async function startWorker(storageConfig: StorageConfig): Promise<void> {
  const storageService = new S3StorageService(storageConfig);
  await storageService.ensureBucketExists();
  const notifications = new NotificationEvents(true);
  const recoveryQueue = new BullMqReferralExtractionQueue();
  const connection = new Redis({
    host: process.env.REDIS_HOST ?? 'redis',
    port: Number(process.env.REDIS_PORT ?? 6379),
    connectTimeout: 5000,
    maxRetriesPerRequest: null,
    retryStrategy: (retries) => Math.min(retries * 200, 5000),
  });
  connection.on('error', (error) => {
    console.error('Worker Redis connection error:', safeErrorContext(error));
  });

  const worker = new Worker<ReferralExtractionJobData>(
    REFERRAL_QUEUE_NAME,
    async (job) => {
      if (job.name === EXTRACT_REFERRAL_PDF_JOB) {
        await processReferralExtractionJob(job.data, {
          db: database,
          storageService,
          auditService,
          notifications,
        });
        return;
      }
      throw new Error('Unsupported job');
    },
    { connection },
  );
  worker.on('error', (error) => {
    console.error('BullMQ worker error:', safeErrorContext(error));
  });
  worker.on('failed', (job, error) => {
    console.error('Extraction job failed', {
      documentId: safeUuid(job?.data?.documentId), attempt: job?.attemptsMade, ...safeErrorContext(error),
    });
  });
  await worker.waitUntilReady();
  const stopNotifications = await startNotificationWorker(connection);
  const stopExports = await startCsvExportWorker(connection, new CsvExportService(database, storageService));
  console.log('Worker mode ready; BullMQ is connected.');

  let recoveryInProgress: Promise<void> | undefined;
  const runRecovery = (): void => {
    if (recoveryInProgress) return;
    recoveryInProgress = recoverStalePendingDocuments(database, recoveryQueue, (documentId, error) => {
      console.error('Document recovery enqueue failed', { documentId, ...safeErrorContext(error) });
    }).catch((error: unknown) => {
      console.error('Document recovery sweep failed', safeErrorContext(error));
    }).finally(() => {
      recoveryInProgress = undefined;
    });
  };
  runRecovery();
  const recoveryTimer = setInterval(runRecovery, RECOVERY_INTERVAL_MS);

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    clearInterval(recoveryTimer);
    void Promise.all([worker.close(), stopNotifications(), stopExports()])
      .then(async () => {
        await recoveryInProgress;
        await Promise.all([recoveryQueue.close(), connection.quit(), database.destroy()]);
      })
      .catch((error: unknown) => {
        console.error('Failed to close BullMQ worker:', safeErrorContext(error));
        process.exitCode = 1;
      });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
