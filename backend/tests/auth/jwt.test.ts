import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InvalidTokenError, signAccessToken, verifyAccessToken } from '../../src/auth/jwt.js';
import type { AuthConfig } from '../../src/config/auth.js';

const testConfig: AuthConfig = {
  jwtSecret: 'test-jwt-secret-that-is-at-least-32-chars',
  jwtIssuer: 'heron-referrals',
  sessionTtlSeconds: 3600,
};

describe('JWT signing and verification', () => {
  it('signs and verifies a valid access token', () => {
    const now = 1_700_000_000;
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'coordinator',
        sessionId: 'sess-1',
      },
      testConfig,
      now,
    );

    const claims = verifyAccessToken(token, testConfig, now + 60);
    assert.equal(claims.sub, 'user-1');
    assert.equal(claims.org, 'org-1');
    assert.equal(claims.role, 'coordinator');
    assert.equal(claims.sid, 'sess-1');
    assert.equal(claims.iss, 'heron-referrals');
    assert.equal(claims.iat, now);
    assert.equal(claims.exp, now + 3600);
  });

  it('rejects a token signed with a different secret', () => {
    const now = 1_700_000_000;
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'admin',
        sessionId: 'sess-1',
      },
      testConfig,
      now,
    );

    assert.throws(
      () =>
        verifyAccessToken(
          token,
          { ...testConfig, jwtSecret: 'different-secret-that-is-also-32-chars!' },
          now + 10,
        ),
      InvalidTokenError,
    );
  });

  it('rejects an expired token', () => {
    const now = 1_700_000_000;
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'clinician',
        sessionId: 'sess-1',
      },
      testConfig,
      now,
    );

    assert.throws(
      () => verifyAccessToken(token, testConfig, now + 3600),
      /expired/,
    );
  });

  it('rejects tampered payloads and malformed tokens', () => {
    const now = 1_700_000_000;
    const token = signAccessToken(
      {
        userId: 'user-1',
        organisationId: 'org-1',
        role: 'coordinator',
        sessionId: 'sess-1',
      },
      testConfig,
      now,
    );
    const [h, , s] = token.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        sub: 'user-1',
        org: 'org-1',
        role: 'admin',
        sid: 'sess-1',
        iss: 'heron-referrals',
        iat: now,
        exp: now + 3600,
      }),
    ).toString('base64url');

    assert.throws(
      () => verifyAccessToken(`${h}.${tamperedPayload}.${s}`, testConfig, now),
      InvalidTokenError,
    );
    assert.throws(() => verifyAccessToken('not-a-jwt', testConfig, now), InvalidTokenError);
  });
});
