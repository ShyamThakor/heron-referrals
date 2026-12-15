import { randomUUID } from 'node:crypto';
import { Router, type ErrorRequestHandler, type RequestHandler } from 'express';
import type { Kysely, Selectable } from 'kysely';
import type { AuditService } from '../audit/service.js';
import { getAuthenticatedUser, requireRoles } from '../auth/middleware.js';
import { hashPassword } from '../auth/password.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database, UserRole, UsersTable } from '../db/types.js';
import { safeUuid } from '../infrastructure/safe-errors.js';
import { isOrganisationTimezone } from '../referrals/business-hours.js';

const ROLES: UserRole[] = ['admin', 'coordinator', 'clinician'];
const fields = ['id', 'name', 'email', 'timezone', 'role', 'is_active'] as const;

class UserAdminError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function describe(row: Pick<Selectable<UsersTable>, typeof fields[number]>) {
  return { id: row.id, name: row.name, email: row.email, timezone: row.timezone, role: row.role, active: Boolean(row.is_active) };
}

function readBody(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || !Object.keys(body).length || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new UserAdminError('Invalid or unsupported user fields');
  }
  return body as Record<string, unknown>;
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > 255) {
    throw new UserAdminError('Enter a name of 1 to 255 characters');
  }
  return value.trim();
}

function email(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254 || !/^[^@\s<>(),;:]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value.trim())) {
    throw new UserAdminError('Enter a valid email address');
  }
  return value.trim().toLowerCase();
}

function role(value: unknown): UserRole {
  const match = ROLES.find((choice) => choice === value);
  if (!match) throw new UserAdminError('Select a valid role');
  return match;
}

function timezone(value: unknown): string {
  if (!isOrganisationTimezone(value)) throw new UserAdminError('Select a valid IANA timezone');
  return value;
}

async function lockAdmin(trx: Kysely<Database>, actor: AuthenticatedUser) {
  await trx.selectFrom('organisations').select('id')
    .where('id', '=', actor.organisationId).forUpdate().executeTakeFirstOrThrow();
  const present = await trx.selectFrom('users').select('id')
    .where('id', '=', actor.userId).where('organisation_id', '=', actor.organisationId)
    .where('role', '=', 'admin').where('is_active', '=', true).executeTakeFirst();
  if (!present) throw new UserAdminError('Insufficient permissions', 403);
}

export function createUserAdminRouter(authenticate: RequestHandler, db: Kysely<Database>, audit: AuditService) {
  const router = Router();
  router.use(authenticate, requireRoles('admin'), (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/', async (req, res) => {
    const params = new URL(req.originalUrl, 'http://heron.local').searchParams;
    if ([...params.keys()].some((key) => key !== 'cursor') || params.getAll('cursor').length > 1) {
      throw new UserAdminError('Invalid user query');
    }
    const cursor = params.get('cursor');
    if (cursor !== null && !safeUuid(cursor)) throw new UserAdminError('Invalid user cursor');
    let query = db.selectFrom('users').select(fields).where('organisation_id', '=', getAuthenticatedUser(req).organisationId);
    if (cursor) query = query.where('id', '>', cursor.toLowerCase());
    const rows = await query.orderBy('id').limit(101).execute();
    res.json({ users: rows.slice(0, 100).map(describe), nextCursor: rows.length > 100 ? rows[99].id : null });
  });

  router.post('/', async (req, res) => {
    const actor = getAuthenticatedUser(req);
    const body = readBody(req.body, ['name', 'email', 'timezone', 'role', 'password']);
    const { password } = body;
    if (typeof password !== 'string' || !password.trim() || password.length < 12 || Buffer.byteLength(password) > 128) {
      throw new UserAdminError('Password must contain at least 12 characters and at most 128 bytes');
    }
    const row = {
      id: randomUUID(), organisation_id: actor.organisationId, name: name(body.name), email: email(body.email),
      timezone: timezone(body.timezone), role: role(body.role), is_active: true,
      password_hash: await hashPassword(password),
    };
    await db.transaction().execute(async (trx) => {
      await lockAdmin(trx, actor);
      await trx.insertInto('users').values(row).execute();
      await audit.recordForUser(actor, {
        action: 'user.created', entityType: 'user', entityId: row.id, details: { role: row.role },
      }, trx);
    });
    res.status(201).json({ user: describe(row) });
  });

  router.patch('/:id', async (req, res) => {
    const actor = getAuthenticatedUser(req);
    const id = safeUuid(req.params.id)?.toLowerCase();
    if (!id) throw new UserAdminError('Invalid user ID');
    const body = readBody(req.body, ['name', 'email', 'timezone', 'role', 'active']);
    if (body.active !== undefined && typeof body.active !== 'boolean') throw new UserAdminError('active must be a boolean');
    const requested = {
      name: body.name === undefined ? undefined : name(body.name),
      email: body.email === undefined ? undefined : email(body.email),
      timezone: body.timezone === undefined ? undefined : timezone(body.timezone),
      role: body.role === undefined ? undefined : role(body.role),
      active: body.active as boolean | undefined,
    };
    const user = await db.transaction().execute(async (trx) => {
      await lockAdmin(trx, actor);
      const old = await trx.selectFrom('users').select([...fields, 'session_revision'])
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!old) throw new UserAdminError('User not found', 404);
      const changed = {
        name: requested.name ?? old.name, email: requested.email ?? old.email, timezone: requested.timezone ?? old.timezone,
        role: requested.role ?? old.role, is_active: requested.active ?? Boolean(old.is_active),
      };
      const revoke = changed.role !== old.role || changed.is_active !== Boolean(old.is_active) || changed.email !== old.email;
      if (actor.userId === id && (changed.role !== old.role || !changed.is_active)) {
        throw new UserAdminError('An Admin cannot change their own role or deactivate their account', 409);
      }
      await trx.updateTable('users').set({ ...changed, session_revision: old.session_revision + Number(revoke) })
        .where('organisation_id', '=', actor.organisationId).where('id', '=', id).execute();
      await audit.recordForUser(actor, {
        action: 'user.updated', entityType: 'user', entityId: id,
        details: {
          previousRole: old.role, role: changed.role, active: changed.is_active,
          changedFields: Object.keys(body), sessionsRevoked: revoke,
        },
      }, trx);
      return describe({ ...changed, id });
    });
    res.json({ user });
  });

  const errors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (error instanceof UserAdminError) res.status(error.status).json({ error: error.message });
    else if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
      res.status(409).json({ error: 'A user with that email already exists in this organisation' });
    } else next(error);
  };
  router.use(errors);
  return router;
}
