import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { referralIdPattern } from './format';

type Viewer = { userId: string; name: string };
type LiveEvent =
  | { type: 'update'; referralId: string; version: number }
  | { type: 'unavailable'; referralId: string }
  | { type: 'viewers'; referralId: string; viewers: Viewer[] }
  | { type: 'refresh' | 'disconnect' };
type Listener = (event: LiveEvent) => void;
type SocketFactory = typeof io;

export function createReferralLive(token: string, expire: () => void, connect: SocketFactory = io) {
  const listeners = new Set<Listener>();
  const seen = new Set<string>();
  const versions = new Map<string, number>();
  let socket: Socket | undefined;
  let detail: string | null = null;
  let page: string[] = [];

  const notify = (event: LiveEvent) => { for (const listener of listeners) listener(event); };
  const watch = () => {
    socket?.emit('referral.watch', detail);
    socket?.emit('referrals.watch-page', page);
  };
  return {
    start() {
      const client = connect({ path: '/api/socket.io', transports: ['websocket'], auth: { token }, autoConnect: false });
      socket = client;
      client.on('connect', () => {
        seen.clear();
        versions.clear();
        watch();
        notify({ type: 'refresh' });
      });
      client.on('disconnect', (reason) => {
        notify({ type: 'disconnect' });
        if (reason === 'io server disconnect') client.connect();
      });
      client.on('connect_error', (error) => {
        if (error.message === 'Staff authentication required') expire();
        else if (!client.active) {
          // A retryable middleware rejection does not trigger Socket.IO's transport reconnection.
          retry = window.setTimeout(() => client.connect(), 5000);
        }
      });
      client.on('referral.updated', (event: { referralId: string; eventId: string; version: number }) => {
        if (!event || !referralIdPattern.test(event.referralId) || !referralIdPattern.test(event.eventId)
          || !Number.isSafeInteger(event.version) || event.version < 1
          || seen.has(event.eventId) || event.version < (versions.get(event.referralId) ?? 0)) return;
        seen.add(event.eventId);
        versions.delete(event.referralId);
        versions.set(event.referralId, event.version);
        if (seen.size > 500) seen.delete(seen.values().next().value!);
        if (versions.size > 500) versions.delete(versions.keys().next().value!);
        notify({ type: 'update', referralId: event.referralId, version: event.version });
      });
      client.on('referrals.refresh', () => notify({ type: 'refresh' }));
      client.on('referral.unavailable', (value) => notify({ type: 'unavailable', referralId: value.referralId }));
      client.on('referral.viewers', (value) => notify({ type: 'viewers', referralId: value.referralId, viewers: value.viewers }));
      let retry: number | undefined;
      const sync = () => {
        if (document.visibilityState !== 'hidden') notify({ type: 'refresh' });
      };
      window.addEventListener('focus', sync);
      const poll = window.setInterval(sync, 30_000);
      client.connect();
      return () => {
        window.removeEventListener('focus', sync);
        window.clearInterval(poll);
        window.clearTimeout(retry);
        client.removeAllListeners();
        client.disconnect();
        socket = undefined;
      };
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    watchDetail(id: string | null) {
      detail = id;
      if (socket?.connected) socket.emit('referral.watch', id);
    },
    watchPage(ids: string[]) {
      page = ids;
      if (socket?.connected) socket.emit('referrals.watch-page', ids);
    },
  };
}

const LiveContext = createContext<ReturnType<typeof createReferralLive> | null>(null);

export function ReferralLiveProvider({ token, expire, children, connect }: {
  token: string; expire: () => void; children: ReactNode; connect?: SocketFactory;
}) {
  const live = useMemo(() => createReferralLive(token, expire, connect), [token, expire, connect]);
  useEffect(() => live.start(), [live]);
  return <LiveContext.Provider value={live}>{children}</LiveContext.Provider>;
}

export function useLiveRefresh(refresh: () => void, id?: string, unavailable = refresh) {
  const live = useContext(LiveContext);
  const callback = useRef({ refresh, unavailable });
  callback.current = { refresh, unavailable };
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = live?.subscribe((event) => {
      if (event.type === 'unavailable' && event.referralId === id) {
        callback.current.unavailable();
        return;
      }
      if (event.type !== 'refresh' && (event.type !== 'update' || (id && event.referralId !== id))) return;
      if (timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; callback.current.refresh(); }, 150);
    });
    return () => { unsubscribe?.(); window.clearTimeout(timer); };
  }, [live, id]);
}

export function useLivePage(ids: string[]) {
  const live = useContext(LiveContext);
  useEffect(() => {
    live?.watchPage(ids);
    return () => live?.watchPage([]);
  }, [live, ids]);
}

export function useReferralViewers(id: string) {
  const live = useContext(LiveContext);
  const [viewers, setViewers] = useState<Viewer[]>([]);
  useEffect(() => {
    const unsubscribe = live?.subscribe((event) => {
      if (event.type === 'viewers' && event.referralId === id) setViewers(event.viewers);
      if (event.type === 'disconnect' || (event.type === 'unavailable' && event.referralId === id)) setViewers([]);
    });
    live?.watchDetail(id);
    return () => { unsubscribe?.(); live?.watchDetail(null); };
  }, [live, id]);
  return viewers;
}
