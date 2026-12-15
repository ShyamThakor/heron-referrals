import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, PartnerKeyScope } from '../db/types.js';

export const PARTNER_KEY_HEADER = 'X-API-Key';
export const PARTNER_SCOPES = ['read-only', 'read-write'] as const;

export type PartnerIdentity = { partnerKeyId: string; organisationId: string; scope: PartnerKeyScope };

function hash(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

export class PartnerKeyService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly now = () => new Date(),
  ) {}

  async list(actor: AuthenticatedUser) {
    const rows = await this.db.selectFrom('partner_api_keys').select(['id', 'scope', 'created_at', 'expires_at', 'revoked_at'])
      .where('organisation_id', '=', actor.organisationId).orderBy('created_at', 'desc').orderBy('id', 'desc').execute();
    return rows.map((row) => ({
      id: row.id, scope: row.scope, createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at,
    }));
  }

  async create(actor: AuthenticatedUser, scope: PartnerKeyScope, expiresAt: Date | null) {
    const createdAt = this.now();
    if (expiresAt && expiresAt <= createdAt) throw new PartnerKeyError('expiresAt must be in the future');
    const id = randomUUID();
    const secret = 'hrp_' + randomBytes(32).toString('base64url');
    await this.db.transaction().execute(async (trx) => {
      await trx.insertInto('partner_api_keys').values({
        id, organisation_id: actor.organisationId, secret_hash: hash(secret), scope,
        created_at: createdAt, expires_at: expiresAt, revoked_at: null,
      }).execute();
      await this.audit.recordForUser(actor, {
        action: 'partner_key.created', entityType: 'partner_key', entityId: id,
        details: { scope, expiresAt }, createdAt,
      }, trx);
    });
    return { id, scope, createdAt, expiresAt, secret };
  }

  async revoke(actor: AuthenticatedUser, id: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const key = await trx.selectFrom('partner_api_keys').select('revoked_at')
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!key) return false;
      if (key.revoked_at) return true;
      const revokedAt = this.now();
      await trx.updateTable('partner_api_keys').set({ revoked_at: revokedAt })
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).execute();
      await this.audit.recordForUser(actor, {
        action: 'partner_key.revoked', entityType: 'partner_key', entityId: id, createdAt: revokedAt,
      }, trx);
      return true;
    });
  }

  async authenticate(secret?: string): Promise<PartnerIdentity | null> {
    if (!secret || !/^hrp_[A-Za-z0-9_-]{43}$/.test(secret)) return null;
    const key = await this.db.selectFrom('partner_api_keys')
      .select(['id', 'organisation_id', 'scope', 'expires_at'])
      .where('secret_hash', '=', hash(secret)).where('revoked_at', 'is', null).executeTakeFirst();
    if (!key || (key.expires_at && key.expires_at <= this.now())) return null;
    if (!PARTNER_SCOPES.includes(key.scope)) return null;
    return { partnerKeyId: key.id, organisationId: key.organisation_id, scope: key.scope };
  }
}

export class PartnerKeyError extends Error {}
