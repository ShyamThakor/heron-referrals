import { referralStatuses } from '../referrals/workflow.js';
import { MAX_REFERRAL_PDF_BYTES } from '../referrals/pdf-validation.js';
import { UUID_PATTERN } from './input.js';
import { PARTNER_KEY_HEADER } from './keys.js';
import { PARTNER_REQUEST_LIMIT, PARTNER_WINDOW_SECONDS } from './rate-limit.js';

const string = { type: 'string' };
const timestamp = { ...string, format: 'date-time' };
const uuid = { ...string, format: 'uuid', pattern: UUID_PATTERN };
const state = { ...string, enum: referralStatuses };
const reference = { ...string, minLength: 1, maxLength: 255, pattern: '^(?!\\s*$)[^\\x00-\\x1F\\x7F]+$' };
const nullable = <T extends object>(schema: T) => ({ ...schema, nullable: true });
const schemaRef = (name: string) => ({ $ref: '#/components/schemas/' + name });
const object = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, required, properties });

const sample = {
  id: 'a0dce6d4-ff33-430e-bdfe-2a12fe499943', status: 'received',
  specialty: null, urgency: null, externalReference: 'letter-428',
  receivedAt: '2026-01-05T09:00:00.000Z', updatedAt: '2026-01-05T09:00:00.000Z',
  appointmentAt: null, appointmentReference: null, seenAt: null,
};
const attendance = {
  ...sample, status: 'seen', updatedAt: '2026-01-08T14:01:00.000Z',
  appointmentAt: '2026-01-08T14:00:00.000Z', appointmentReference: 'appointment-28',
  seenAt: '2026-01-08T14:01:00.000Z',
};

function response(description: string, schema: object, example: object) {
  return { description, content: { 'application/json': { schema, example } } };
}

function error(description: string, message: string) {
  return response(description, schemaRef('Error'), { error: message });
}

const common = {
  400: error('Invalid path, query or body', 'Unsupported request field'),
  401: error('Missing, malformed, invalid, expired or revoked API key', 'Invalid or missing API key'),
  429: {
    ...error('API key request limit reached', 'API key rate limit exceeded'),
    headers: { 'Retry-After': { description: 'Seconds before the rate window resets', schema: { type: 'integer', minimum: 1 } } },
  },
  500: error('Internal failure', 'Internal server error'),
};

const writeErrors = {
  403: error('The API key lacks read-write access', 'Insufficient permissions'),
  413: error('Request exceeds the body or file size limit', 'Request body too large'),
  415: error('Unsupported request or file media type', 'Unsupported media type'),
};

const missing = error('A referral with this ID is unavailable to the authenticated organisation', 'Resource not found');
const id = { name: 'id', in: 'path', required: true, schema: uuid, example: sample.id };
const query = (name: string, schema: object, description: string, example?: unknown) =>
  ({ name, in: 'query', schema, description, example });

const read = {
  'x-required-scopes': ['read-only', 'read-write'],
  description: 'Required permission is read-only or read-write.',
};
const write = {
  'x-required-scopes': ['read-write'],
  description: 'Required permission is read-write.',
};

export const partnerOpenApi = {
  openapi: '3.0.3',
  info: {
    title: 'Heron Referrals Partner API',
    version: '1.0.0',
    description: `Organisation-scoped referral exchange for partner systems. Send your key in the ${PARTNER_KEY_HEADER} header. Each key can make ${PARTNER_REQUEST_LIMIT} authenticated requests per ${PARTNER_WINDOW_SECONDS}-second window across all replicas. The window starts on its first request. Use HTTPS in production.`,
  },
  servers: [{ url: './', description: 'Versioned partner API base relative to this document' }],
  security: [{ PartnerApiKey: [] }],
  paths: {
    '/referrals': {
      get: {
        ...read, operationId: 'listReferrals', summary: 'List referrals',
        description: read.description + ' Ordered by updatedAt ascending and then by ID ascending. Repeat the same filters with nextCursor. A null nextCursor indicates the end. The result is live. Records changed while paging may appear again. Deduplicate by ID and use the latest updatedAt.',
        parameters: [
          query('state', state, 'Filter by referral status', 'booked'),
          query('changedSince', timestamp, 'Inclusive updatedAt lower bound. Supply a UTC offset and at most millisecond precision.', '2026-01-05T09:00:00Z'),
          query('limit', { type: 'integer', minimum: 1, maximum: 100, default: 25 }, 'Maximum referrals returned per page', 25),
          query('cursor', { ...string, maxLength: 126 }, 'Opaque continuation token from a previous page'),
        ],
        responses: { ...common, 200: response('Referral page', schemaRef('ReferralPage'), { items: [sample], nextCursor: null }) },
      },
      post: {
        ...write, operationId: 'uploadReferral', summary: 'Create a referral by uploading a PDF',
        description: write.description + ' A successful upload starts the existing referral intake and extraction workflow.',
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: object({
                file: { ...string, format: 'binary', description: `PDF of at most ${MAX_REFERRAL_PDF_BYTES} bytes` },
                externalReference: { ...reference, example: 'letter-428' },
              }, ['file']),
              encoding: { file: { contentType: 'application/pdf' } },
            },
          },
        },
        responses: {
          ...common, ...writeErrors, 201: response('Referral created', schemaRef('ReferralResult'), { referral: sample }),
          502: error('PDF storage request failed', 'Referral storage unavailable'),
        },
      },
    },
    '/referrals/{id}': {
      get: {
        ...read, operationId: 'getReferral', summary: 'Get one referral',
        parameters: [id],
        responses: { ...common, 404: missing, 200: response('Referral found', schemaRef('ReferralResult'), { referral: sample }) },
      },
    },
    '/referrals/{id}/seen': {
      post: {
        ...write, operationId: 'markReferralSeen', summary: 'Record attendance for a booked referral',
        parameters: [id],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: object({ appointmentReference: reference }),
              example: { appointmentReference: 'appointment-28' },
            },
          },
        },
        responses: {
          ...common, ...writeErrors, 404: missing,
          409: error('Referral is outside the booked state', 'Only a booked referral can be marked seen'),
          200: response('Attendance recorded', schemaRef('ReferralResult'), { referral: attendance }),
        },
      },
    },
  },
  components: {
    securitySchemes: {
      PartnerApiKey: { type: 'apiKey', in: 'header', name: PARTNER_KEY_HEADER, description: 'Partner API key issued by an organisation Admin.' },
    },
    schemas: {
      Referral: object({
        id: uuid, status: state,
        specialty: nullable({ ...string, enum: ['cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other', null] }),
        urgency: nullable({ ...string, enum: ['routine', 'soon', 'urgent', null] }),
        externalReference: nullable({ ...string, maxLength: 255 }),
        receivedAt: timestamp, updatedAt: timestamp, appointmentAt: nullable(timestamp),
        appointmentReference: nullable({ ...string, maxLength: 255 }), seenAt: nullable(timestamp),
      }),
      ReferralPage: object({
        items: { type: 'array', maxItems: 100, items: schemaRef('Referral') },
        nextCursor: nullable(string),
      }),
      ReferralResult: object({ referral: schemaRef('Referral') }),
      Error: object({ error: string, requestId: uuid }, ['error']),
    },
  },
};
