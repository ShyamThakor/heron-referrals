import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sanitizeAuditDetails } from '../../src/audit/sanitizer.js';

describe('sanitizeAuditDetails', () => {
  it('excludes passwords, hashes, JWTs, session tokens, secrets, and triage notes recursively', () => {
    const sanitized = sanitizeAuditDetails({
      actionReason: 'Updated status',
      password: 'plain-password',
      password_hash: 'scrypt$16384$8$1$aa$bb',
      accessToken: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
      session_token: 'sess-123',
      jwtSecret: 'super-secret',
      apiKey: 'hr_live_12345',
      authorizationHeader: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      rawHashValue: 'scrypt$16384$8$1$001122$334455',
      triageNote: 'Confidential clinical note text',
      triage_notes: ['Note 1', 'Note 2'],
      nested: {
        clinical_note: 'Private clinical observation',
        changedFields: ['urgency', 'specialty'],
        token: 'nested-secret',
      },
      changes: [
        { field: 'urgency', from: 'Routine', to: 'Urgent' },
        { field: 'secret', value: 'hidden' },
      ],
    });

    assert.deepEqual(sanitized, {
      actionReason: 'Updated status',
      nested: {
        changedFields: ['urgency', 'specialty'],
      },
      changes: [
        { field: 'urgency', from: 'Routine', to: 'Urgent' },
        { field: 'secret', value: 'hidden' },
      ],
    });
  });

  it('returns empty object for missing or non-object input', () => {
    assert.deepEqual(sanitizeAuditDetails(undefined), {});
    assert.deepEqual(sanitizeAuditDetails(null), {});
  });
});
