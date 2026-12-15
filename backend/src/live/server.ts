import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Kysely } from 'kysely';
import { Server, type Socket } from 'socket.io';
import { resolveStaffIdentity, UnauthorizedError, type AuthenticateDependencies } from '../auth/middleware.js';
import { InvalidTokenError, verifyAccessToken, type AccessTokenClaims } from '../auth/jwt.js';
import type { Database } from '../db/types.js';
import { safeErrorContext, safeUuid } from '../infrastructure/safe-errors.js';
import { canReadReferral } from '../referrals/access.js';
import { PRESENCE_CHANNEL, REFERRAL_CHANNEL, type InternalReferralUpdate } from './protocol.js';

type Identity = Pick<AccessTokenClaims, 'sub' | 'org' | 'sid' | 'exp'>;
type Ack = (result: { ok: boolean }) => void;

const orgRoom = (org: string) => 'organisation:' + org;
const detailRoom = (org: string, id: string) => 'referral:' + org + ':' + id;
const reject = { ok: false };

export async function startReferralSockets(server: HttpServer, db: Kysely<Database>, auth: AuthenticateDependencies) {
  const publisher = new Redis({
    host: process.env.REDIS_HOST ?? 'redis', port: Number(process.env.REDIS_PORT ?? 6379),
    lazyConnect: true, enableOfflineQueue: false, commandTimeout: 5000, maxRetriesPerRequest: 1,
  });
  const subscriber = publisher.duplicate({ enableOfflineQueue: true });
  const io = new Server(server, {
    path: '/socket.io', transports: ['websocket'], serveClient: false, maxHttpBufferSize: 8192,
    connectTimeout: 5000,
  });
  for (const connection of [publisher, subscriber]) {
    connection.on('error', (error) => console.error('Live Redis error', safeErrorContext(error)));
    connection.on('close', () => {
      for (const socket of io.sockets.sockets.values()) socket.conn.close();
    });
  }
  await Promise.all([publisher.connect(), subscriber.connect()]);
  io.adapter(createAdapter(publisher, subscriber, { requestsTimeout: 2500, key: 'heron:socket:v1' }));
  const pageAccess = new WeakMap<Socket, Set<string>>();
  const ready = () => publisher.status === 'ready' && subscriber.status === 'ready';

  function referral(org: string, id: string) {
    return db.selectFrom('referrals').select(['id', 'organisation_id', 'status', 'submitted_by_user_id',
      'eligible_group', 'eligible_user_ids_json']).where('organisation_id', '=', org).where('id', '=', id);
  }

  async function currentStaff(socket: Socket) {
    try {
      return await resolveStaffIdentity(auth, socket.data.identity as Identity);
    } catch (error) {
      if (socket.connected) {
        if (error instanceof UnauthorizedError) socket.disconnect(true);
        else socket.conn.close();
      }
      return null;
    }
  }

  function localMembers(room: string) {
    return [...(io.sockets.adapter.rooms.get(room) ?? [])]
      .map((id) => io.sockets.sockets.get(id)).filter((socket): socket is Socket => Boolean(socket));
  }

  async function announcePresence(org: string, referralId: string) {
    await publisher.publish(PRESENCE_CHANNEL, JSON.stringify({ organisationId: org, referralId }));
  }

  async function presence(org: string, id: string) {
    const room = detailRoom(org, id);
    const local = localMembers(room);
    if (!local.length) return;
    const row = await referral(org, id).executeTakeFirst();
    if (!row) return;
    const members = await io.in(room).fetchSockets();
    const viewers = new Map<string, string>();
    for (const member of members) {
      try {
        const identity = member.data.identity as Identity;
        if (identity.org !== org) continue;
        const staff = await resolveStaffIdentity(auth, identity);
        if (await canReadReferral(db, staff, row)) viewers.set(staff.userId, staff.name);
      } catch (error) {
        if (!(error instanceof UnauthorizedError)) throw error;
      }
    }
    for (const socket of local) {
      const staff = await currentStaff(socket);
      if (!staff || socket.data.viewing !== id || !await canReadReferral(db, staff, row) || !socket.connected) continue;
      socket.emit('referral.viewers', {
        referralId: id,
        viewers: [...viewers].filter(([userId]) => userId !== staff.userId).map(([userId, name]) => ({ userId, name })),
      });
    }
  }

  async function invalidate(update: InternalReferralUpdate) {
    const { organisationId: org, referralId } = update;
    const members = localMembers(orgRoom(org));
    if (!members.length) return;
    const row = await referral(org, referralId).executeTakeFirst();
    for (const socket of members) {
      const staff = await currentStaff(socket);
      if (!staff || staff.organisationId !== org || !socket.connected) continue;
      const allowed = row && await canReadReferral(db, staff, row);
      if (!socket.connected) continue;
      if (allowed && (!update.clinicalOnly || staff.role !== 'coordinator')) {
        socket.emit('referral.updated', { referralId, version: update.version, eventId: update.eventId });
      } else if (!allowed && (socket.data.viewing === referralId || pageAccess.get(socket)?.has(referralId))) {
        pageAccess.get(socket)?.delete(referralId);
        if (socket.data.viewing === referralId) {
          await socket.leave(detailRoom(org, referralId));
          socket.data.viewing = undefined;
          socket.emit('referral.unavailable', { referralId });
          await announcePresence(org, referralId);
        }
        socket.emit('referrals.refresh');
      }
    }
  }

  io.use(async (socket, next) => {
    if (!ready()) return next(new Error('Live updates unavailable'));
    const token: unknown = socket.handshake.auth?.token;
    try {
      if (typeof token !== 'string' || token.length > 4096) throw new InvalidTokenError('Missing token');
      const { sub, org, sid, exp } = verifyAccessToken(token, auth.authConfig);
      const identity = { sub, org, sid, exp };
      await resolveStaffIdentity(auth, identity);
      socket.data.identity = identity;
      socket.handshake.auth = {};
      next();
    } catch (error) {
      next(new Error(error instanceof InvalidTokenError || error instanceof UnauthorizedError
        ? 'Staff authentication required' : 'Live updates unavailable'));
    }
  });

  io.on('connection', (socket) => {
    const identity = socket.data.identity as Identity;
    const org = identity.org;
    void socket.join(orgRoom(org));
    let detailRevision = 0;
    let listRevision = 0;
    const expiry = setTimeout(() => socket.disconnect(true), Math.min(2_147_000_000, Math.max(0, identity.exp * 1000 - Date.now())));
    const sessionCheck = setInterval(() => {
      void currentStaff(socket).then((staff) => {
        if (staff && typeof socket.data.viewing === 'string') return presence(org, socket.data.viewing);
      }).catch((error: unknown) => console.error('Presence refresh failed', safeErrorContext(error)));
    }, 15_000);

    socket.on('referral.watch', (value: unknown, respond?: Ack) => {
      const ack = typeof respond === 'function' ? respond : () => {};
      const revision = ++detailRevision;
      void (async () => {
        const id = safeUuid(value)?.toLowerCase();
        if (value !== null && !id) return ack(reject);
        const staff = await currentStaff(socket);
        if (!staff || !ready()) return ack(reject);
        const row = id && await referral(org, id).executeTakeFirst();
        if (id && (!row || !await canReadReferral(db, staff, row))) return ack(reject);
        if (!socket.connected || detailRevision !== revision) return ack(reject);
        const previous: string | undefined = socket.data.viewing;
        if (previous && previous !== id) await socket.leave(detailRoom(org, previous));
        socket.data.viewing = id;
        if (id) await socket.join(detailRoom(org, id));
        ack({ ok: true });
        if (previous && previous !== id) await announcePresence(org, previous);
        if (id) await announcePresence(org, id);
      })().catch(() => ack(reject));
    });

    socket.on('referrals.watch-page', (value: unknown, respond?: Ack) => {
      const ack = typeof respond === 'function' ? respond : () => {};
      const revision = ++listRevision;
      void (async () => {
        if (!Array.isArray(value) || value.length > 100 || value.some((entry) => !safeUuid(entry))) return ack(reject);
        const staff = await currentStaff(socket);
        if (!staff || !ready()) return ack(reject);
        const ids = [...new Set((value as string[]).map((entry) => entry.toLowerCase()))];
        const authorized = new Set<string>();
        if (ids.length && staff.role === 'clinician') {
          const rows = await db.selectFrom('referrals').select([
            'id', 'organisation_id', 'status', 'submitted_by_user_id', 'eligible_group', 'eligible_user_ids_json',
          ]).where('organisation_id', '=', org).where('id', 'in', ids).execute();
          for (const row of rows) if (await canReadReferral(db, staff, row)) authorized.add(row.id);
        }
        if (!socket.connected || listRevision !== revision) return ack(reject);
        pageAccess.set(socket, authorized);
        ack({ ok: true });
        if (staff.role === 'clinician' && authorized.size !== ids.length) socket.emit('referrals.refresh');
      })().catch(() => ack(reject));
    });

    socket.on('disconnect', () => {
      clearTimeout(expiry);
      clearInterval(sessionCheck);
      if (ready() && typeof socket.data.viewing === 'string') {
        void announcePresence(org, socket.data.viewing).catch(() => {});
      }
    });
  });

  subscriber.on('message', (channel, payload) => {
    if (channel !== REFERRAL_CHANNEL && channel !== PRESENCE_CHANNEL) return;
    try {
      const value = JSON.parse(payload) as InternalReferralUpdate;
      if (!safeUuid(value.organisationId) || !safeUuid(value.referralId)) return;
      if (channel === REFERRAL_CHANNEL && (!safeUuid(value.eventId) || !Number.isSafeInteger(value.version))) return;
      const work = channel === REFERRAL_CHANNEL ? invalidate(value) : presence(value.organisationId, value.referralId);
      void work.catch((error: unknown) => console.error('Live referral refresh failed', safeErrorContext(error)));
    } catch {
      // Internal malformed messages do not reach clients.
    }
  });
  await subscriber.subscribe(REFERRAL_CHANNEL, PRESENCE_CHANNEL);
  return async () => {
    await io.close();
    await Promise.all([subscriber.quit(), publisher.quit()]);
  };
}
