import { sendReferralVersionConflict } from './version-conflict.js';
import { registerReferralListRoute } from './list-routes.js';
import type { ReferralListService } from './list-service.js';
import { registerBookingRoutes } from './booking-routes.js';
import type { BookingService } from './booking.js';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import multer, { MulterError } from 'multer';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { StorageError, type StorageService } from '../storage/s3.js';
import { safeUuid } from '../infrastructure/safe-errors.js';
import {
  MAX_REFERRAL_PDF_BYTES,
  PdfValidationError,
  hasValidPdfSignature,
} from './pdf-validation.js';
import {
  ReferralReviewError,
  type UpdateReferralFieldsInput,
  type ConfirmReferralPatientInput,
  type ReferralReviewService,
} from './review-service.js';
import type { ReferralUploadService } from './upload-service.js';

export interface ReferralRouterDependencies {
  authenticate: RequestHandler;
  uploadService: ReferralUploadService;
  reviewService?: ReferralReviewService;
  documentStorage?: Pick<StorageService, 'getObject'>;
  bookingService?: BookingService;
  listService?: ReferralListService;
}

export function createReferralRouter(
  dependencies: ReferralRouterDependencies,
): Router {
  const router = Router();
  if (dependencies.listService) registerReferralListRoute(router, dependencies.authenticate, dependencies.listService);
  if (dependencies.bookingService) registerBookingRoutes(router, dependencies.authenticate, dependencies.bookingService);
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_REFERRAL_PDF_BYTES,
      files: 1,
    },
  });

  const handleMultipartUpload: RequestHandler = (
    request: Request,
    response: Response,
    next: NextFunction,
  ) => {
    upload.single('file')(request, response, (error: unknown) => {
      if (!error) {
        next();
        return;
      }

      if (error instanceof MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          response.status(413).json({
            error: 'Uploaded PDF file exceeds the 10 MB maximum size',
          });
          return;
        }
        response.status(400).json({ error: error.message });
        return;
      }

      next(error);
    });
  };

  router.post(
    '/upload',
    dependencies.authenticate,
    requireRoles('coordinator', 'admin'),
    handleMultipartUpload,
    async (request, response, next) => {
      try {
        const auth = getAuthenticatedUser(request);
        const result = await dependencies.uploadService.uploadReferralPdf(
          auth,
          request.file
            ? {
                originalname: request.file.originalname,
                mimetype: request.file.mimetype,
                size: request.file.size,
                buffer: request.file.buffer,
              }
            : undefined,
        );

        response.status(201).json(result);
      } catch (error) {
        if (error instanceof PdfValidationError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        if (error instanceof StorageError) {
          response.status(error.statusCode).json({ error: error.message });
          return;
        }
        next(error);
      }
    },
  );

  if (dependencies.reviewService) {
    const reviewService = dependencies.reviewService;

    const storage = dependencies.documentStorage;
    if (storage) {
      router.get('/:id/documents/:documentId/file', dependencies.authenticate,
        requireRoles('coordinator', 'admin', 'clinician'), async (request, response, next) => {
          response.set('Cache-Control', 'private, no-store');
          const referralId = safeUuid(request.params.id);
          const documentId = safeUuid(request.params.documentId);
          if (!referralId || !documentId) {
            response.status(404).json({ error: 'Referral letter not found' });
            return;
          }
          const abort = new AbortController();
          response.once('close', () => abort.abort());
          try {
            const key = await reviewService.getReferralDocument(getAuthenticatedUser(request), referralId, documentId);
            if (abort.signal.aborted) return;
            const pdf = await storage.getObject(key, abort.signal);
            if (abort.signal.aborted) return;
            if (pdf.length > MAX_REFERRAL_PDF_BYTES || !hasValidPdfSignature(pdf)) {
              throw new StorageError('Invalid referral letter');
            }
            response.attachment('referral.pdf').type('application/pdf')
              .set('X-Content-Type-Options', 'nosniff').send(pdf);
          } catch (error) {
            if (abort.signal.aborted) return;
            if (error instanceof ReferralReviewError) {
              response.status(error.statusCode).json({ error: error.message });
            } else if (error instanceof StorageError) {
              response.status(502).json({ error: 'The referral letter could not be loaded' });
            } else next(error);
          }
        });
    }

    router.get(
      '/:id',
      dependencies.authenticate,
      requireRoles('coordinator', 'admin', 'clinician'),
      async (request, response, next) => {
        try {
          const auth = getAuthenticatedUser(request);
          const id = String(request.params.id);
          const details = await reviewService.getReferralDetails(
            auth,
            id,
          );
          response.set('Cache-Control', 'private, no-store').json(details);
        } catch (error) {
          if (error instanceof ReferralReviewError) {
            response.status(error.statusCode).json({ error: error.message });
            return;
          }
          next(error);
        }
      },
    );

    router.post(
      '/:id/documents/:documentId/retry',
      dependencies.authenticate,
      requireRoles('coordinator', 'admin'),
      async (request, response, next) => {
        try {
          await reviewService.retryExtraction(
            getAuthenticatedUser(request),
            String(request.params.id),
            String(request.params.documentId),
          );
          response.status(202).json({ processingStatus: 'pending' });
        } catch (error) {
          if (error instanceof ReferralReviewError) {
            response.status(error.statusCode).json({ error: error.message });
            return;
          }
          next(error);
        }
      },
    );

    router.patch(
      '/:id',
      dependencies.authenticate,
      requireRoles('coordinator', 'admin'),
      async (request, response, next) => {
        try {
          const auth = getAuthenticatedUser(request);
          const id = String(request.params.id);
          const updated = await reviewService.updateReferralFields(
            auth,
            id,
            (request.body ?? {}) as UpdateReferralFieldsInput,
          );
          response.status(200).json(updated);
        } catch (error) {
          if (sendReferralVersionConflict(error, response)) return;
          if (error instanceof ReferralReviewError) {
            response.status(error.statusCode).json({ error: error.message });
            return;
          }
          next(error);
        }
      },
    );

    router.post(
      '/:id/patient',
      dependencies.authenticate,
      requireRoles('coordinator', 'admin'),
      async (request, response, next) => {
        try {
          const auth = getAuthenticatedUser(request);
          const id = String(request.params.id);
          const result = await reviewService.confirmPatient(
            auth,
            id,
            (request.body ?? {}) as ConfirmReferralPatientInput,
          );
          response.status(200).json(result);
        } catch (error) {
          if (sendReferralVersionConflict(error, response)) return;
          if (error instanceof ReferralReviewError) {
            response.status(error.statusCode).json({ error: error.message });
            return;
          }
          next(error);
        }
      },
    );
  }

  return router;
}
