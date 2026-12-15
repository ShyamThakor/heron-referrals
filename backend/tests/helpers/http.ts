import { createServer, request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import type { Express } from 'express';

// Exercise Node's HTTP parser and the Express app without binding a TCP port.
class MemorySocket extends Duplex {
  peer?: MemorySocket;
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.peer?.push(Buffer.from(chunk));
    done();
  }
  override _final(done: () => void): void {
    this.peer?.push(null);
    done();
  }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  destroySoon() { this.end(); }
}

export function httpFor(app: Express): (path: string, options?: RequestInit) => Promise<Response> {
  const server = createServer(app);
  return async (path, options) => {
    const request = new Request(new URL(path, 'http://test.local'), options);
    const payload = Buffer.from(await request.arrayBuffer());
    const client = new MemorySocket();
    const socket = new MemorySocket();
    client.peer = socket;
    socket.peer = client;
    try {
      return await new Promise<Response>((resolve, reject) => {
        server.emit('connection', socket);
        const outgoing = httpRequest({
          path: new URL(request.url).pathname + new URL(request.url).search,
          method: request.method,
          headers: { ...Object.fromEntries(request.headers), 'Content-Length': payload.length, Connection: 'close' },
          createConnection: () => client as unknown as Socket,
        }, (incoming) => {
          const chunks: Uint8Array[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('error', reject);
          incoming.on('end', () => {
            const status = incoming.statusCode!;
            const headers = new Headers();
            for (const [key, value] of Object.entries(incoming.headers)) {
              if (value !== undefined) headers.set(key, String(value));
            }
            resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status, headers }));
          });
        });
        outgoing.setTimeout(5000, () => outgoing.destroy(new Error('Test request timed out')));
        outgoing.on('error', reject);
        outgoing.end(payload);
      });
    } finally {
      client.destroy();
      socket.destroy();
    }
  };
}
