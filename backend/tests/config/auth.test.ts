import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadAuthConfig } from '../../src/config/auth.js';

describe('loadAuthConfig', () => {
  it('loads valid configuration with defaults', () => {
    const config = loadAuthConfig({
      JWT_SECRET: 'a-very-secure-secret-at-least-32-chars',
    });

    assert.equal(config.jwtSecret, 'a-very-secure-secret-at-least-32-chars');
    assert.equal(config.jwtIssuer, 'heron-referrals');
    assert.equal(config.sessionTtlSeconds, 86400);
  });

  it('loads custom issuer and TTL', () => {
    const config = loadAuthConfig({
      JWT_SECRET: 'a-very-secure-secret-at-least-32-chars',
      JWT_ISSUER: 'custom-issuer',
      AUTH_SESSION_TTL_SECONDS: '3600',
    });

    assert.equal(config.jwtIssuer, 'custom-issuer');
    assert.equal(config.sessionTtlSeconds, 3600);
  });

  it('throws when JWT_SECRET is missing or too short', () => {
    assert.throws(() => loadAuthConfig({}), /JWT_SECRET/);
    assert.throws(
      () => loadAuthConfig({ JWT_SECRET: 'short' }),
      /at least 32 characters/,
    );
  });

  it('throws when AUTH_SESSION_TTL_SECONDS is invalid', () => {
    assert.throws(
      () =>
        loadAuthConfig({
          JWT_SECRET: 'a-very-secure-secret-at-least-32-chars',
          AUTH_SESSION_TTL_SECONDS: '0',
        }),
      /positive integer/,
    );
    assert.throws(
      () =>
        loadAuthConfig({
          JWT_SECRET: 'a-very-secure-secret-at-least-32-chars',
          AUTH_SESSION_TTL_SECONDS: 'abc',
        }),
      /positive integer/,
    );
  });
});
