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
  findUserByOrganisationAndEmail,
} from '../auth/repository.js';
import { createAuthRouter } from '../auth/routes.js';
import { redisSessionStore } from '../auth/session.js';
import { loadAuthConfig } from '../config/auth.js';
import { database } from '../config/database.js';
import { loadStorageConfig } from '../config/storage.js';
import { checkMysql, checkRedis, closeDependencies, connectRedis } from '../infrastructure/dependencies.js';
import {
  KyselyPatientMatchingRepository,
  PatientMatchingService,
} from '../patients/matching.js';
import { BullMqReferralExtractionQueue } from '../queue/referral-extraction.js';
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

export async function startApi(): Promise<void> {
  const authConfig = loadAuthConfig();
  const storageConfig = loadStorageConfig();
  const storageService = new S3StorageService(storageConfig);
  await connectRedis();
  await storageService.ensureBucketExists();

  const app = express();
  app.use(express.json({ limit: '1mb' }));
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

  const authenticate = createAuthenticateMiddleware({
    authConfig,
    sessionStore: redisSessionStore,
    findUserByIdAndOrganisation,
  });

  app.use(
    '/auth',
    createAuthRouter({
      authConfig,
      sessionStore: redisSessionStore,
      authenticate,
      findUserByOrganisationAndEmail,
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

  const extractionQueue = new BullMqReferralExtractionQueue();
  const referralUploadService = new ReferralUploadService(
    new KyselyReferralUploadRepository(database),
    storageService,
    auditService,
    undefined,
    extractionQueue,
  );

  const patientMatchingService = new PatientMatchingService(
    new KyselyPatientMatchingRepository(database),
  );
  const referralReviewService = new ReferralReviewService(
    database,
    patientMatchingService,
    auditService,
  );

  const referralRouter = createReferralRouter({
    authenticate,
    uploadService: referralUploadService,
    reviewService: referralReviewService,
    bookingService: new BookingService(database, auditService),
  });
  const triageService = new TriageService(
    database,
    triageRuleService,
    auditService,
  );
  registerReferralTriageRoutes(referralRouter, {
    authenticate,
    triageService,
  });

  app.use('/referrals', referralRouter);
  app.use('/triage', createTriageRouter({ authenticate, triageService }));

  app.use(handleApiError);

  const port = Number(process.env.PORT ?? 3000);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`API listening on port ${port} (${process.env.HOSTNAME ?? 'unknown'})`);
  });

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    server.close((error) => {
      if (error) {
        console.error('Failed to close API server:', safeErrorContext(error));
        process.exitCode = 1;
      }
      void Promise.all([extractionQueue.close(), closeDependencies()]).catch((closeError: unknown) => {
        console.error('Failed to close API dependencies:', safeErrorContext(closeError));
        process.exitCode = 1;
      });
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
