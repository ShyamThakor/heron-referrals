import assert from 'node:assert/strict';
import { it } from 'node:test';
import express from 'express';
import { handleApiError } from '../../src/api/error-handler.js';
import { httpFor } from '../helpers/http.js';

it('logs and returns only allowlisted error metadata even if a database error contains sensitive inputs', async (t) => {
  const logger = t.mock.method(console, 'error', () => {});
  const app = express();
  app.use(express.json());
  app.post('/test', (_request, _response, next) => {
    const sensitive = 'Patient Name 1980-12-20 MRN-999 extracted text private note password bearer-token';
    next(Object.assign(new Error(sensitive), {
      code: 'ER_DATA_TOO_LONG', sql: `INSERT INTO triage_notes VALUES ('${sensitive}')`,
    }));
  });
  app.use(handleApiError);
  const request = httpFor(app);
  const response = await request('/test', { method: 'POST', body: '{}' });
  assert.equal(response.status, 500);
  const payload = await response.json() as Record<string, string>;
  assert.equal(payload.error, 'Internal server error');
  assert.equal(response.headers.get('X-Request-ID'), payload.requestId);
  assert.deepEqual(logger.mock.calls[0]?.arguments, [
    'Unhandled API error', { requestId: payload.requestId, type: 'Error', code: 'ER_DATA_TOO_LONG' },
  ]);
  const serialized = JSON.stringify([payload, ...logger.mock.calls.map((call) => call.arguments)]);
  assert.doesNotMatch(serialized, /Patient Name|1980-12-20|MRN-999|extracted text|private note|password|bearer-token|INSERT/);

  const malformed = await request('/test', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"secret",',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'Invalid JSON request body' });
  assert.equal(logger.mock.calls.length, 1);
});
