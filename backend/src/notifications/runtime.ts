import { REFERRAL_CHANNEL } from '../live/protocol.js';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { loadAuthConfig } from '../config/auth.js';
import { database } from '../config/database.js';
import { safeErrorContext, safeUuid } from '../infrastructure/safe-errors.js';
import {
  deliverWebhook, discoverOverdue, NOTIFICATION_JOB, NOTIFICATION_QUEUE,
  processNotification, scheduleDeliveries, type DeliveryJob, type WebhookDelivery,
} from './delivery-worker.js';
import { createEmailDelivery } from './email.js';
import { NotificationEvents } from './events.js';
import { WebhookSecrets } from './webhook-signing.js';

export async function startNotificationWorker(connection: Redis, webhook: WebhookDelivery = deliverWebhook) {
  const email = createEmailDelivery();
  const auth = loadAuthConfig();
  const secrets = new WebhookSecrets(process.env.WEBHOOK_ENCRYPTION_KEY || auth.jwtSecret);
  const events = new NotificationEvents();
  const producer = new Redis({
    host: process.env.REDIS_HOST ?? 'redis',
    port: Number(process.env.REDIS_PORT ?? 6379),
    enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 5000,
  });
  producer.on('error', (error) => console.error('Notification queue connection error', safeErrorContext(error)));
  const queue = new Queue<DeliveryJob>(NOTIFICATION_QUEUE, { connection: producer });
  queue.on('error', (error) => console.error('Notification queue error', safeErrorContext(error)));
  const worker = new Worker<DeliveryJob>(NOTIFICATION_QUEUE, async (job) => {
    if (job.name !== NOTIFICATION_JOB || !safeUuid(job.data?.id) || !safeUuid(job.data?.organisationId)) {
      throw new Error('Invalid notification job');
    }
    await processNotification(job.data, {
      db: database, email, secrets, webhook,
      publishLive: async (update) => { await producer.publish(REFERRAL_CHANNEL, JSON.stringify(update)); },
    });
  }, { connection, concurrency: 4 });
  worker.on('error', (error) => console.error('Notification worker error', safeErrorContext(error)));
  worker.on('failed', (job, error) => {
    console.error('Notification job failed', { deliveryId: safeUuid(job?.data?.id), ...safeErrorContext(error) });
  });
  await worker.waitUntilReady();

  let sweep: Promise<void> | undefined;
  let nextOverdueSweep = 0;
  const tick = () => {
    if (sweep) return;
    const overdue = Date.now() >= nextOverdueSweep;
    if (overdue) nextOverdueSweep = Date.now() + 5000;
    sweep = Promise.allSettled([
      overdue ? discoverOverdue(database, events) : Promise.resolve(),
      scheduleDeliveries(database, async (job) => {
        await queue.add(NOTIFICATION_JOB, job, { removeOnComplete: true, removeOnFail: { count: 1000 } });
      }),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') console.error('Notification recovery failed', safeErrorContext(result.reason));
      }
    }).finally(() => { sweep = undefined; });
  };
  tick();
  const timer = setInterval(tick, 1000);
  return async () => {
    clearInterval(timer);
    await sweep;
    await Promise.all([worker.close(), queue.close()]);
    await producer.quit();
  };
}
