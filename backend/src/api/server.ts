import { registerAttendanceRoute } from '../referrals/attendance-routes.js';
import { CsvExportService } from '../exports/service.js';
import { createCsvExportRouter } from '../exports/routes.js';
import { ReportsService } from '../reports/service.js';
import { createReportsRouter } from '../reports/routes.js';
import { createUserAdminRouter } from '../users/admin.js';
import { createServer } from 'node:http';
import { startReferralSockets } from '../live/server.js';
import { NotificationEvents } from '../notifications/events.js';
import { createWebhookRouter } from '../notifications/webhook-routes.js';
import { WebhookSecrets } from '../notifications/webhook-signing.js';
import { ReferralListService } from '../referrals/list-service.js';
import { BookingService } from '../referrals/booking.js';
import { createOrganisationSettingsRouter } from '../organisations/settings-routes.js';
import { OrganisationSettingsService } from '../organisations/settings.js';
import express from 'express';
import { handleApiError } from './error-handler.js';
import { safeErrorContext } from '../infrastructure/safe-errors.js';
import { auditService } from '../audit/instance.js';
import { createAuditRouter } from '../audit/routes.js';
import { createAuthenticateMiddleware } from '../auth/middleware.js';
import {
  findUserByIdAndOrganisation,
  findLoginCandidatesByEmail,
} from '../auth/repository.js';
import { createAuthRouter } from '../auth/routes.js';
import { redisSessionStore } from '../auth/session.js';
import { loadAuthConfig } from '../config/auth.js';
import { database } from '../config/database.js';
import type { StorageConfig } from '../config/storage.js';
import { checkMysql, checkRedis, closeDependencies, connectRedis, getRedisClient } from '../infrastructure/dependencies.js';
import {
  KyselyPatientMatchingRepository,
  PatientMatchingService,
} from '../patients/matching.js';
import { BullMqReferralExtractionQueue } from '../queue/referral-extraction.js';
import { PartnerKeyService } from '../partner/keys.js';
import { createPartnerRateLimit } from '../partner/rate-limit.js';
import { PartnerReferrals } from '../partner/referrals.js';
import { createPartnerKeyRouter, createPartnerRouter } from '../partner/routes.js';
import { KyselyReferralUploadRepository } from '../referrals/repository.js';
import { ReferralReviewService } from '../referrals/review-service.js';
import { createReferralRouter } from '../referrals/routes.js';
import { ReferralUploadService } from '../referrals/upload-service.js';
import { S3StorageService } from '../storage/s3.js';
import { createTriageRuleRouter } from '../triage/rule-routes.js';
import { TriageRuleService } from '../triage/rule-service.js';
import {
  createTriageRouter,
  registerReferralTriageRoutes,
} from '../triage/triage-routes.js';
import { TriageService } from '../triage/triage-service.js';

export async function startApi(storageConfig: StorageConfig): Promise<void> {
  const authConfig = loadAuthConfig();
  const events = new NotificationEvents(true);
  const webhookSecrets = new WebhookSecrets(process.env.WEBHOOK_ENCRYPTION_KEY || authConfig.jwtSecret);
  const storageService = new S3StorageService(storageConfig);
  await connectRedis();
  await storageService.ensureBucketExists();

  const app = express();
  const authDependencies = {
    authConfig,
    sessionStore: redisSessionStore,
    findUserByIdAndOrganisation,
  };
  const authenticate = createAuthenticateMiddleware(authDependencies);
  const extractionQueue = new BullMqReferralExtractionQueue();
  const referralUploadService = new ReferralUploadService(
    new KyselyReferralUploadRepository(database, events),
    storageService,
    auditService,
    undefined,
    extractionQueue,
  );
  const partnerKeys = new PartnerKeyService(database, auditService);
  const redis = getRedisClient();
  app.use('/v1', createPartnerRouter({
    keys: partnerKeys,
    referrals: new PartnerReferrals(database, auditService, authConfig.jwtSecret, undefined, events),
    upload: referralUploadService,
    rateLimit: createPartnerRateLimit((script, options) => redis.eval(script, options)),
  }));
  app.use('/partner-api-keys', createPartnerKeyRouter(authenticate, partnerKeys));
  app.use('/webhooks', createWebhookRouter(authenticate, database, auditService, webhookSecrets));
  app.use(express.json({ limit: '1mb' }));
  app.use('/reports', createReportsRouter(authenticate, new ReportsService(database)));
  app.use('/csv-exports', createCsvExportRouter(authenticate, new CsvExportService(database, storageService, auditService)));
  app.use('/users', createUserAdminRouter(authenticate, database, auditService));
  app.get('/health/live', (_request, response) => {
    response.status(200).json({
      status: 'live',
      instance: process.env.HOSTNAME ?? 'unknown',
    });
  });

  app.get('/health/ready', async (_request, response) => {
    const [mysql, redis] = await Promise.allSettled([checkMysql(), checkRedis()]);
    const dependencies = {
      mysql: mysql.status === 'fulfilled' ? 'available' : 'unavailable',
      redis: redis.status === 'fulfilled' ? 'available' : 'unavailable',
    };
    const ready = mysql.status === 'fulfilled' && redis.status === 'fulfilled';

    if (!ready) {
      if (mysql.status === 'rejected') {
        console.error('MySQL readiness check failed:', safeErrorContext(mysql.reason));
      }
      if (redis.status === 'rejected') {
        console.error('Redis readiness check failed:', safeErrorContext(redis.reason));
      }
    }

    response.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      instance: process.env.HOSTNAME ?? 'unknown',
      dependencies,
    });
  });

  app.use(
    '/auth',
    createAuthRouter({
      authConfig,
      sessionStore: redisSessionStore,
      authenticate,
      findLoginCandidatesByEmail,
    }),
  );

  app.use(
    '/audit-logs',
    createAuditRouter({
      authenticate,
      auditService,
    }),
  );

  app.use('/organisation-settings', createOrganisationSettingsRouter(
    authenticate, new OrganisationSettingsService(database, auditService),
  ));

  const triageRuleService = new TriageRuleService(database, auditService);
  app.use(
    '/triage-rules',
    createTriageRuleRouter({
      authenticate,
      ruleService: triageRuleService,
    }),
  );

  const patientMatchingService = new PatientMatchingService(
    new KyselyPatientMatchingRepository(database),
  );
  const referralReviewService = new ReferralReviewService(
    database,
    patientMatchingService,
    auditService,
    events,
  );

  const referralRouter = createReferralRouter({
    authenticate,
    uploadService: referralUploadService,
    reviewService: referralReviewService,
    documentStorage: storageService,
    bookingService: new BookingService(database, auditService, undefined, events),
    listService: new ReferralListService(database, authConfig.jwtSecret),
  });
  const triageService = new TriageService(
    database,
    triageRuleService,
    auditService,
    events,
  );
  registerReferralTriageRoutes(referralRouter, {
    authenticate,
    triageService,
  });

  registerAttendanceRoute(referralRouter, authenticate, database, auditService, events);
  app.use('/referrals', referralRouter);
  app.use('/triage', createTriageRouter({ authenticate, triageService }));

  app.use(handleApiError);

  const port = Number(process.env.PORT ?? 3000);
  const server = createServer(app);
  const stopLive = await startReferralSockets(server, database, authDependencies);
  server.listen(port, '0.0.0.0', () => {
    console.log(`API listening on port ${port} (${process.env.HOSTNAME ?? 'unknown'})`);
  });

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void stopLive().then(() => Promise.all([extractionQueue.close(), closeDependencies()]))
      .catch((error: unknown) => {
        console.error('Failed to close API dependencies:', safeErrorContext(error));
        process.exitCode = 1;
      });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
