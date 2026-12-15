import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler } from 'express';
import { safeErrorContext } from '../infrastructure/safe-errors.js';

export const handleApiError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(new Error('Response interrupted'));
    return;
  }
  if (error instanceof SyntaxError && 'status' in error && error.status === 400) {
    response.status(400).json({ error: 'Invalid JSON request body' });
    return;
  }

  const requestId = randomUUID();
  console.error('Unhandled API error', { requestId, ...safeErrorContext(error) });
  response.status(500).set('X-Request-ID', requestId).json({ error: 'Internal server error', requestId });
};
