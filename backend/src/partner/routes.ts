import express, { Router, type ErrorRequestHandler, type RequestHandler } from 'express';
import multer, { MulterError } from 'multer';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { parseReferralInstant } from '../referrals/instant.js';
import { MAX_REFERRAL_PDF_BYTES, PdfValidationError } from '../referrals/pdf-validation.js';
import type { ReferralUploadService } from '../referrals/upload-service.js';
import { StorageError } from '../storage/s3.js';
import { PartnerInputError, readFields, readId, readListQuery, readReference } from './input.js';
import { PARTNER_KEY_HEADER, PARTNER_SCOPES, PartnerKeyError, type PartnerIdentity, type PartnerKeyService } from './keys.js';
import { partnerOpenApi } from './openapi.js';
import type { PartnerRateLimit } from './rate-limit.js';
import { PartnerReferralConflict, type PartnerReferrals } from './referrals.js';

const json = express.json({ limit: '8kb', strict: true });
const multipart = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_REFERRAL_PDF_BYTES + 1, files: 1, fields: 1, fieldSize: 1021, parts: 3 },
}).single('file');

const requireJson: RequestHandler = (req, res, next) => {
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'Expected application/json' });
    return;
  }
  next();
};

const readMultipart: RequestHandler = (req, res, next) => {
  if (!req.is('multipart/form-data')) {
    res.status(415).json({ error: 'Expected multipart/form-data' });
    return;
  }
  multipart(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof MulterError && ['LIMIT_FILE_SIZE', 'LIMIT_FIELD_VALUE'].includes(error.code)) {
      return res.status(413).json({ error: 'Upload exceeds the permitted size' });
    }
    res.status(400).json({ error: 'Invalid multipart upload' });
  });
};

const handlePartnerError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof PartnerInputError || error instanceof PartnerKeyError) {
    res.status(400).json({ error: error.message });
  } else if (error instanceof PdfValidationError) {
    res.status(error.statusCode).json({ error: error.message });
  } else if (error instanceof StorageError) {
    res.status(error.statusCode).json({ error: 'Referral storage unavailable' });
  } else if (error instanceof PartnerReferralConflict) {
    res.status(409).json({ error: error.message });
  } else if (error instanceof URIError) {
    res.status(400).json({ error: 'Invalid URL encoding' });
  } else if (error instanceof Error && 'status' in error && [400, 413, 415].includes(Number(error.status))) {
    const status = Number(error.status);
    res.status(status).json({ error: status === 413 ? 'Request body too large' : 'Invalid JSON request body' });
  } else {
    next(error);
  }
};

const missing: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'Resource not found' });
};

export function createPartnerKeyRouter(authenticate: RequestHandler, keys: PartnerKeyService) {
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(authenticate, requireRoles('admin'));
  router.get('/', async (req, res) => {
    readFields(req.query, []);
    res.json({ keys: await keys.list(getAuthenticatedUser(req)) });
  });
  router.post('/', requireJson, json, async (req, res) => {
    readFields(req.query, []);
    const fields = readFields(req.body, ['scope', 'expiresAt']);
    const scope = PARTNER_SCOPES.find((candidate) => candidate === fields.scope);
    if (!scope) throw new PartnerInputError('scope must be read-only or read-write');
    const expiresAt = parseReferralInstant(fields.expiresAt);
    if (fields.expiresAt !== undefined && !expiresAt) {
      throw new PartnerInputError('expiresAt must be an ISO timestamp with an explicit UTC offset');
    }
    const key = await keys.create(getAuthenticatedUser(req), scope, expiresAt ?? null);
    res.status(201).json({ key });
  });
  router.delete('/:id', async (req, res) => {
    readFields(req.query, []);
    if (req.get('transfer-encoding') || Number(req.get('content-length')) > 0) {
      throw new PartnerInputError('Request body is not supported');
    }
    if (await keys.revoke(getAuthenticatedUser(req), readId(req.params.id))) res.sendStatus(204);
    else res.status(404).json({ error: 'Resource not found' });
  });
  router.use(missing, handlePartnerError);
  return router;
}

interface PartnerRouteDependencies {
  keys: PartnerKeyService;
  referrals: PartnerReferrals;
  upload: ReferralUploadService;
  rateLimit: PartnerRateLimit;
}

export function createPartnerRouter({ keys, referrals, upload, rateLimit }: PartnerRouteDependencies) {
  const router = Router();
  router.get('/openapi.json', (_req, res) => { res.json(partnerOpenApi); });
  router.use('/referrals', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const actor = await keys.authenticate(req.get(PARTNER_KEY_HEADER));
    if (!actor) {
      res.status(401).json({ error: 'Invalid or missing API key' });
      return;
    }
    const retryAfter = await rateLimit(actor.partnerKeyId);
    if (retryAfter !== undefined) {
      res.status(429).set('Retry-After', String(retryAfter)).json({ error: 'API key rate limit exceeded' });
      return;
    }
    res.locals.partner = actor;
    next();
  });

  const write: RequestHandler = (_req, res, next) => {
    const actor: PartnerIdentity = res.locals.partner;
    if (actor.scope !== 'read-write') {
      res.status(403).json({ error: 'Insufficient permissions' });
      return;
    }
    next();
  };

  router.route('/referrals')
    .get(async (req, res) => {
      res.json(await referrals.list(res.locals.partner, readListQuery(req.query)));
    })
    .post(write, readMultipart, async (req, res) => {
      readFields(req.query, []);
      const fields = readFields(req.body, ['externalReference']);
      const externalReference = fields.externalReference === undefined
        ? undefined : readReference(fields.externalReference, 'externalReference');
      const result = await upload.uploadReferralPdf(res.locals.partner, req.file, undefined, externalReference);
      res.status(201).json({ referral: {
        id: result.referral.id, status: result.referral.status,
        receivedAt: result.referral.receivedAt, updatedAt: result.referral.updatedAt,
        externalReference: externalReference ?? null, urgency: null, specialty: null,
        appointmentAt: null, appointmentReference: null, seenAt: null,
      } });
    });

  router.get('/referrals/:id', async (req, res) => {
    readFields(req.query, []);
    const referral = await referrals.get(res.locals.partner, readId(req.params.id));
    if (referral) res.json({ referral });
    else res.status(404).json({ error: 'Resource not found' });
  });

  router.post('/referrals/:id/seen', write, requireJson, json, async (req, res) => {
    readFields(req.query, []);
    const id = readId(req.params.id);
    const { appointmentReference } = readFields(req.body, ['appointmentReference']);
    const referral = await referrals.markSeen(res.locals.partner, id, readReference(appointmentReference, 'appointmentReference'));
    if (referral) res.json({ referral });
    else res.status(404).json({ error: 'Resource not found' });
  });

  router.use(missing, handlePartnerError);
  return router;
}
