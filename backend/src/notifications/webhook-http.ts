import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export class DestinationError extends Error {}
export class DeliveryFailure extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly httpStatus?: number) {
    super(code);
  }
}

type ResolveAddresses = (hostname: string) => Promise<readonly { address: string; family: number }[]>;
interface PinnedDestination { url: URL; address: string; family: number; hostname: string }
const resolveAddresses: ResolveAddresses = (hostname) => lookup(hostname, { all: true, verbatim: true });
const documentationAndProtocolRanges = ['168.63.129.16/32', '192.88.99.0/24', '2001::/23', '3fff::/20']
  .map((cidr) => ipaddr.parseCIDR(cidr));
const globalIPv6 = ipaddr.IPv6.parse('2000::');

export function isPublicAddress(value: string): boolean {
  if (!isIP(value) || value.includes('%')) return false;
  const ip = ipaddr.parse(value);
  if (ip.range() !== 'unicast') return false;
  if (ip instanceof ipaddr.IPv6 && !ip.match(globalIPv6, 3)) return false;
  return !documentationAndProtocolRanges.some(([range, bits]) => {
    if (ip instanceof ipaddr.IPv4 && range instanceof ipaddr.IPv4) return ip.match(range, bits);
    if (ip instanceof ipaddr.IPv6 && range instanceof ipaddr.IPv6) return ip.match(range, bits);
    return false;
  });
}

function addressTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeliveryFailure('dns_timeout', true)), ms);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export async function pinWebhookDestination(value: unknown, resolve: ResolveAddresses = resolveAddresses): Promise<PinnedDestination> {
  let url: URL;
  try {
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/u.test(value)) throw new Error();
    url = new URL(value);
  } catch {
    throw new DestinationError('Invalid webhook URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || url.href.length > 2048) {
    throw new DestinationError('Webhook URL must use HTTPS on port 443 with no credentials or fragment');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const dnsName = hostname.replace(/\.$/, '');
  if (!family && (!dnsName.includes('.') || !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(dnsName)
    || /\.(?:localhost|local|internal|home\.arpa)$/i.test(dnsName))) {
    throw new DestinationError('Webhook host must be publicly reachable');
  }
  let addresses;
  try {
    addresses = family ? [{ address: hostname, family }] : await addressTimeout(resolve(dnsName), 3000);
  } catch {
    throw new DeliveryFailure('dns_unavailable', true);
  }
  if (!addresses.length) throw new DeliveryFailure('dns_unavailable', true);
  if (addresses.some((entry) => isIP(entry.address) !== entry.family || !isPublicAddress(entry.address))) {
    throw new DestinationError('Webhook host must resolve only to public addresses');
  }
  return { url, hostname, ...addresses[0] };
}

export const MAX_WEBHOOK_RESPONSE_BYTES = 16 * 1024;
type Request = typeof request;

export async function postPinnedWebhook(
  destination: PinnedDestination,
  body: Buffer,
  headers: Record<string, string>,
  send: Request = request,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const abort = AbortSignal.timeout(8000);
    const req = send({
      hostname: destination.address,
      family: destination.family,
      port: destination.url.port || 443,
      // The destination address is pinned. TLS still checks the original name.
      servername: isIP(destination.hostname) ? '' : destination.hostname,
      path: destination.url.pathname + destination.url.search,
      method: 'POST',
      agent: false,
      signal: abort,
      maxHeaderSize: 8192,
      headers: { ...headers, Host: destination.url.host, 'Content-Length': String(body.length) },
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.destroy();
        reject(new DeliveryFailure('http_error', status === 408 || status === 425 || status === 429 || status >= 500, status));
        return;
      }
      let bytes = 0;
      res.on('error', () => reject(new DeliveryFailure('network_error', true, status)));
      res.on('aborted', () => reject(new DeliveryFailure('network_error', true, status)));
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_WEBHOOK_RESPONSE_BYTES) {
          reject(new DeliveryFailure('response_too_large', false, status));
          res.destroy();
        }
      });
      res.on('end', () => resolve(status));
    });
    const connectTimer = setTimeout(() => req.destroy(new DeliveryFailure('connection_timeout', true)), 3000);
    req.once('socket', (socket) => socket.once('secureConnect', () => clearTimeout(connectTimer)));
    req.once('close', () => clearTimeout(connectTimer));
    req.setTimeout(3000, () => req.destroy(new DeliveryFailure('request_timeout', true)));
    req.on('error', (error) => reject(error instanceof DeliveryFailure
      ? error : new DeliveryFailure(abort.aborted ? 'request_timeout' : 'network_error', true)));
    req.end(body);
  });
}
