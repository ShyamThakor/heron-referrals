import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Kysely, Selectable } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database } from '../db/types.js';
import { parseReferralListQuery, ReferralListError } from '../referrals/list-query.js';
import type { S3StorageService } from '../storage/s3.js';
import { csvLines, CsvSizeError } from './csv.js';

const DAY_MS = 86_400_000;
const MAX_ATTEMPTS = 3;
const LEASE_MS = 300_000;
const HANDOFF_MS = 30_000;
const fields = ['id', 'status', 'created_at', 'expires_at', 'row_count', 'byte_count'] as const;
type ExportJob = { id: string; organisationId: string };
type ExportStorage = Pick<S3StorageService, 'uploadExport' | 'openExport' | 'deleteObject'>;

function metadata(row: Pick<Selectable<Database['csv_exports']>, typeof fields[number]>) {
  return {
    id: row.id, status: row.expires_at <= new Date() ? 'expired' : row.status,
    createdAt: row.created_at, expiresAt: row.expires_at, rowCount: row.row_count, byteCount: row.byte_count,
  };
}

function objectKey(organisationId: string, id: string, attempt: number) {
  return `organisations/${organisationId}/exports/${id}/${attempt}.csv`;
}

export class ExportCapacityError extends Error {}

export class CsvExportService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly storage: ExportStorage,
    private readonly audit?: AuditService,
  ) {}

  async request(auth: AuthenticatedUser, params: URLSearchParams) {
    if (params.has('cursor') || params.has('limit') || params.toString().length > 2048) {
      throw new ReferralListError('Export accepts referral filters and sort without pagination');
    }
    parseReferralListQuery(params);
    const now = new Date();
    const id = randomUUID();
    const expiry = new Date(+now + DAY_MS);
    return this.db.transaction().execute(async (trx) => {
      await trx.selectFrom('organisations').select('id').where('id', '=', auth.organisationId)
        .forUpdate().executeTakeFirstOrThrow();
      const active = await trx.selectFrom('csv_exports').select('user_id').where('organisation_id', '=', auth.organisationId)
        .where('status', 'in', ['pending', 'processing']).where('expires_at', '>', now).limit(8).execute();
      if (active.length >= 8 || active.filter(({ user_id }) => user_id === auth.userId).length >= 3) {
        throw new ExportCapacityError('Wait for an active export to finish');
      }
      const row = {
        id, organisation_id: auth.organisationId, user_id: auth.userId, query_string: params.toString(),
        status: 'pending' as const, created_at: now, expires_at: expiry, cleanup_at: expiry,
        dispatch_at: now, lease_until: null, lease_token: null, row_count: null, byte_count: null,
      };
      await trx.insertInto('csv_exports').values(row).execute();
      await this.audit?.recordForUser(auth, {
        action: 'referral.export_requested', entityType: 'csv_export', entityId: id,
      }, trx);
      return metadata(row);
    });
  }

  async list(auth: AuthenticatedUser) {
    return (await this.owned(auth).select(fields).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(100).execute()).map(metadata);
  }

  async status(auth: AuthenticatedUser, id: string) {
    const row = await this.owned(auth).select(fields).where('id', '=', id).executeTakeFirst();
    return row && metadata(row);
  }

  async open(auth: AuthenticatedUser, id: string, signal: AbortSignal) {
    const row = await this.owned(auth).select(['attempts', 'byte_count'])
      .where('id', '=', id).where('status', '=', 'ready').where('expires_at', '>', new Date()).executeTakeFirst();
    if (!row) return;
    return {
      body: await this.storage.openExport(objectKey(auth.organisationId, id, row.attempts), signal),
      length: row.byte_count,
    };
  }

  private owned(auth: AuthenticatedUser) {
    return this.db.selectFrom('csv_exports').where('organisation_id', '=', auth.organisationId).where('user_id', '=', auth.userId);
  }

  async dispatch(enqueue: (job: ExportJob) => Promise<void>) {
    const now = new Date();
    const jobs = await this.db.transaction().execute(async (trx) => {
      const rows = await trx.selectFrom('csv_exports').select(['id', 'organisation_id'])
        .where('dispatch_at', '<=', now).where('expires_at', '>', now).orderBy('dispatch_at').orderBy('id')
        .limit(20).forUpdate().skipLocked().execute();
      if (rows.length) {
        await trx.updateTable('csv_exports').set({ dispatch_at: new Date(+now + HANDOFF_MS) })
          .where('id', 'in', rows.map(({ id }) => id)).execute();
      }
      return rows;
    });
    const results = await Promise.allSettled(jobs.map((row) => enqueue({ id: row.id, organisationId: row.organisation_id })));
    if (results.some(({ status }) => status === 'rejected')) throw new Error('CSV export handoff failed');
  }

  async process(job: ExportJob) {
    const now = new Date();
    const token = randomUUID();
    const until = new Date(+now + LEASE_MS);
    const row = await this.db.transaction().execute(async (trx) => {
      const found = await trx.selectFrom('csv_exports').selectAll().where('id', '=', job.id)
        .where('organisation_id', '=', job.organisationId).where('status', 'in', ['pending', 'processing'])
        .where('expires_at', '>', now)
        .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<=', now)]))
        .forUpdate().executeTakeFirst();
      if (!found) return;
      const update = trx.updateTable('csv_exports').where('organisation_id', '=', job.organisationId).where('id', '=', job.id);
      if (found.attempts >= MAX_ATTEMPTS) {
        await update.set({ status: 'failed', lease_token: null, lease_until: null, dispatch_at: null }).execute();
        return;
      }
      await update.set({
        status: 'processing', attempts: found.attempts + 1, lease_until: until, lease_token: token, dispatch_at: until,
      }).execute();
      return found;
    });
    if (!row) return;

    const finish = () => this.db.updateTable('csv_exports').where('organisation_id', '=', job.organisationId)
      .where('id', '=', job.id).where('lease_token', '=', token);
    const attempt = row.attempts + 1;
    const key = objectKey(job.organisationId, job.id, attempt);
    const signal = AbortSignal.timeout(180_000);
    let directory: string | undefined;
    try {
      const requester = await this.db.selectFrom('users').select(['id', 'name', 'email', 'timezone'])
        .where('organisation_id', '=', job.organisationId).where('id', '=', row.user_id)
        .where('role', '=', 'admin').where('is_active', '=', true).executeTakeFirst();
      if (!requester) {
        await finish().set({ status: 'failed', dispatch_at: null, lease_token: null, lease_until: null }).execute();
        return;
      }
      const identity: AuthenticatedUser = {
        organisationId: job.organisationId, userId: requester.id, role: 'admin', sessionId: '',
        name: requester.name, email: requester.email, timezone: requester.timezone,
      };
      directory = await mkdtemp(join(tmpdir(), 'heron-csv-'));
      const path = join(directory, 'referrals.csv');
      const counts = { rows: 0, bytes: 0 };
      await pipeline(csvLines(this.db, identity, parseReferralListQuery(new URLSearchParams(row.query_string)), counts, signal),
        createWriteStream(path, { mode: 0o600 }), { signal });
      const source = createReadStream(path);
      try { await this.storage.uploadExport(key, source, counts.bytes, signal); }
      finally { source.destroy(); }
      const result = await finish().where('lease_until', '>', new Date()).set({
        status: 'ready', row_count: counts.rows, byte_count: counts.bytes, dispatch_at: null, lease_token: null, lease_until: null,
      }).executeTakeFirst();
      if (!result.numUpdatedRows) await this.storage.deleteObject(key);
    } catch (error) {
      const retry = !(error instanceof CsvSizeError) && attempt < MAX_ATTEMPTS;
      const retryAt = retry ? new Date(Date.now() + 15_000 * attempt) : null;
      await finish().set({
        status: retry ? 'pending' : 'failed', dispatch_at: retryAt, lease_until: retryAt, lease_token: null,
      }).execute();
      if (!retry) throw new Error('CSV export failed');
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  async purgeExpired() {
    const now = new Date();
    const rows = await this.db.transaction().execute(async (trx) => {
      const due = await trx.selectFrom('csv_exports').select(['id', 'organisation_id', 'attempts'])
        .where('cleanup_at', '<=', now).where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<=', now)]))
        .orderBy('cleanup_at').orderBy('id').limit(10).forUpdate().skipLocked().execute();
      if (due.length) {
        await trx.updateTable('csv_exports').set({
          status: 'expired', dispatch_at: null, lease_until: null, lease_token: null, cleanup_at: new Date(+now + LEASE_MS),
        }).where('id', 'in', due.map(({ id }) => id)).execute();
      }
      return due;
    });
    for (const row of rows) {
      for (let attempt = 1; attempt <= row.attempts; attempt++) {
        await this.storage.deleteObject(objectKey(row.organisation_id, row.id, attempt));
      }
      await this.db.updateTable('csv_exports').set({ cleanup_at: null })
        .where('organisation_id', '=', row.organisation_id).where('id', '=', row.id).execute();
    }
  }
}
