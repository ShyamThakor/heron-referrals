import { incompleteHardeningMigrations, missingCutoverMigrations } from '../../src/db/migration-recovery.js';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { it } from 'node:test';
import { Kysely, MysqlDialect, type MysqlPoolConnection, type MysqlQueryResult } from 'kysely';
import type { Database } from '../../src/db/types.js';

type Migration = {
  up(db: Kysely<Database>): Promise<void>;
  down(db: Kysely<Database>): Promise<void>;
};

it('compiles every migration up and down using the MySQL dialect without executing live DDL', async () => {
  const statements: string[] = [];
  const connection = {
    query(sql: string, _parameters: readonly unknown[], callback: (error: unknown, result: MysqlQueryResult) => void) {
      statements.push(sql);
      callback(null, []);
    },
    release() {},
  } as MysqlPoolConnection;
  const db = new Kysely<Database>({
    dialect: new MysqlDialect({
      pool: {
        getConnection: (callback) => callback(null, connection),
        end: (callback) => callback(null),
      },
    }),
  });

  const directory = new URL('../../src/db/migrations/', import.meta.url);
  const files = (await readdir(directory)).filter((name) => /^\d{14}_.+\.(?:js|ts)$/.test(name)).sort();
  assert.ok(files.length >= 7);
  const migrations = await Promise.all(files.map(async (name) => ({
    name,
    module: await import(new URL(name, directory).href) as Migration,
  })));
  try {
    for (const { name, module } of migrations) {
      const before = statements.length;
      await module.up(db);
      const emitted = statements.slice(before);
      assert.ok(emitted.length, name);
      if (name.includes('backfill_referral_deadlines')) {
        assert.equal(emitted.length, 1);
        assert.match(emitted[0], /^select .* from `referrals`/i);
      } else {
        assert.ok(emitted.every((sql) => /^(create|alter) /i.test(sql)), name);
      }
    }
    assert.ok(statements.some((sql) => /patient_identity_guards_pk.*primary key/i.test(sql)));
    assert.ok(statements.some((sql) => /referral_documents.*add column.*processing_token.*processing_expires_at/i.test(sql)));
    assert.ok(statements.some((sql) => /referral_submission_rounds_pk.*primary key.*submission_round/i.test(sql)));
    assert.ok(statements.some((sql) => /alter table.*referrals.*urgency_confirmed.*specialty_confirmed.*referring_practice_confirmed/i.test(sql)));
    assert.ok(statements.some((sql) => /alter table referrals.*urgent_deadline_at.*referrals_overdue_idx/is.test(sql)));
    for (const { name, module } of migrations.reverse()) {
      const before = statements.length;
      await module.down(db);
      const emitted = statements.slice(before);
      if (name.includes('backfill_referral_deadlines')) assert.deepEqual(emitted, []);
      else {
        assert.ok(emitted.length, name);
        assert.ok(emitted.every((sql) => /^(drop|alter) /i.test(sql)), name);
      }
    }
  } finally {
    await db.destroy();
  }
});

it('detects committed DDL for a pending migration and ignores recorded migrations', () => {
  const guards = { name: '20261214231000_guard_patient_creation' };
  const leases = { name: '20261214232000_add_extraction_leases' };
  const objects = [
    { name: 'patient_identity_guards', columns: [] },
    { name: 'referral_documents', columns: [{ name: 'processing_token' }] },
  ];
  assert.deepEqual(incompleteHardeningMigrations([guards, leases], []), []);
  assert.deepEqual(incompleteHardeningMigrations([guards, leases], objects), [guards.name, leases.name]);
  assert.deepEqual(incompleteHardeningMigrations([{ ...guards, executedAt: new Date() }, leases], objects), [leases.name]);
  const deadlines = { name: '20261215000200_add_referral_booking_deadlines' };
  const backfill = { name: '20261215000300_backfill_referral_deadlines' };
  const referralColumns = [{ name: 'referrals', columns: [{ name: 'appointment_at' }] }];
  assert.deepEqual(incompleteHardeningMigrations([deadlines, backfill], referralColumns), [deadlines.name]);
  assert.deepEqual(incompleteHardeningMigrations([{ ...deadlines, executedAt: new Date() }, backfill], referralColumns), []);

});

it('requires recorded completion of every hardening migration before serving traffic or consuming jobs', () => {
  const required = missingCutoverMigrations([]);
  assert.deepEqual(required, [
    '20261214231000_guard_patient_creation', '20261214232000_add_extraction_leases',
    '20261214233000_preserve_submission_rounds', '20261215000100_add_referral_field_confirmation',
    '20261215000200_add_referral_booking_deadlines', '20261215000300_backfill_referral_deadlines',
  ]);
  assert.deepEqual(missingCutoverMigrations(required.slice(0, -1)), required.slice(-1));
  assert.deepEqual(missingCutoverMigrations(required), []);
});
