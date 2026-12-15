import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  consumePasswordVerificationTiming,
  hashPassword,
  verifyPassword,
} from '../../src/auth/password.js';

describe('password hashing and verification', () => {
  it('hashes and verifies a valid password', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!');
    assert.ok(hash.startsWith('scrypt$'));
    assert.equal(await verifyPassword('CorrectHorseBatteryStaple!', hash), true);
  });

  it('produces unique salts for identical passwords', async () => {
    const hash1 = await hashPassword('same-password');
    const hash2 = await hashPassword('same-password');
    assert.notEqual(hash1, hash2);
  });

  it('rejects an incorrect password', async () => {
    const hash = await hashPassword('secret-123');
    assert.equal(await verifyPassword('wrong-123', hash), false);
  });

  it('rejects empty or malformed hashes safely', async () => {
    assert.equal(await verifyPassword('secret', ''), false);
    assert.equal(await verifyPassword('', 'scrypt$16384$8$1$aa$bb'), false);
    assert.equal(await verifyPassword('secret', 'bcrypt$invalid'), false);
    assert.equal(await verifyPassword('secret', 'scrypt$0$8$1$aa$bb'), false);
  });

  it('throws when hashing an empty password', async () => {
    await assert.rejects(() => hashPassword(''), /must not be empty/);
  });

  it('runs dummy timing work without throwing', async () => {
    await consumePasswordVerificationTiming('any-password');
  });
});
