import { safeErrorContext } from '../infrastructure/safe-errors.js';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export const REFERRAL_QUEUE_NAME = 'heron-referrals';
export const EXTRACT_REFERRAL_PDF_JOB = 'extract-referral-pdf';

export interface ReferralExtractionJobData {
  organisationId: string;
  referralId: string;
  documentId: string;
  storageKey: string;
}

export interface ReferralExtractionQueue {
  enqueue(data: ReferralExtractionJobData): Promise<void>;
  close(): Promise<void>;
}

export class BullMqReferralExtractionQueue implements ReferralExtractionQueue {
  private readonly connection: Redis;
  private readonly queue: Queue<ReferralExtractionJobData>;

  constructor() {
    this.connection = new Redis({
      host: process.env.REDIS_HOST ?? 'redis',
      port: Number(process.env.REDIS_PORT ?? 6379),
      connectTimeout: 5000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: 5000,
      retryStrategy: (retries) => Math.min(retries * 200, 5000),
    });
    this.connection.on('error', (error) => {
      console.error('BullMQ queue Redis connection error:', safeErrorContext(error));
    });

    this.queue = new Queue<ReferralExtractionJobData>(REFERRAL_QUEUE_NAME, {
      connection: this.connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
    this.queue.on('error', () => console.error('Extraction queue error'));
  }

  async enqueue(data: ReferralExtractionJobData): Promise<void> {
    if (this.connection.status !== 'ready') {
      throw new Error('Extraction queue unavailable');
    }

    const jobId = `extract-${data.documentId}`;
    const existing = await this.queue.getJob(jobId);
    const state = await existing?.getState();
    if (state === 'failed' || state === 'completed') {
      // Retained jobs from an earlier deployment need to be moved back to waiting.
      await existing!.retry(state);
      return;
    }
    await this.queue.add(EXTRACT_REFERRAL_PDF_JOB, data, { jobId });
  }

  async close(): Promise<void> {
    await this.queue.close();
    await this.connection.quit();
  }
}
