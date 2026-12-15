import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { it } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { loadStorageConfig } from '../../src/config/storage.js';
import { S3StorageService, StorageError } from '../../src/storage/s3.js';

it('uses signed path-style MinIO commands and handles missing PDFs', async () => {
  const pdf = Buffer.from('%PDF-1.7 test fixture');
  const requests: string[] = [];
  let stored: Buffer | undefined;
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url?.split('?', 1)[0]}`);
    assert.match(req.headers.authorization ?? '', /Credential=local-key\//);
    switch (req.method) {
      case 'HEAD':
        res.writeHead(404).end();
        break;
      case 'PUT': {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.headers['content-type'] === 'application/pdf') stored = Buffer.concat(chunks);
        res.end();
        break;
      }
      case 'GET':
        if (stored) res.end(stored);
        else res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
        break;
      case 'DELETE':
        stored = undefined;
        res.writeHead(204).end();
        break;
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const storage = new S3StorageService(loadStorageConfig({
      STORAGE_PROVIDER: 'minio', S3_ENDPOINT: `http://127.0.0.1:${address.port}`,
      AWS_REGION: 'us-east-1', S3_BUCKET: 'pdf-bucket',
      S3_ACCESS_KEY_ID: 'local-key', S3_SECRET_ACCESS_KEY: 'local-secret',
    }));
    const key = storage.generateStorageKey('test-org');
    assert.match(key, /^organisations\/test-org\/referrals\/[a-f0-9-]+\.pdf$/);
    await storage.uploadObject({ key, body: pdf, contentType: 'application/pdf' });
    assert.deepEqual(await storage.getObject(key), pdf);
    await storage.deleteObject(key);
    await assert.rejects(storage.getObject(key), StorageError);
    const path = `/pdf-bucket/${key}`;
    assert.deepEqual(requests, [
      'HEAD /pdf-bucket/', 'PUT /pdf-bucket/', `PUT ${path}`, `GET ${path}`,
      `DELETE ${path}`, `GET ${path}`,
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('uses the regional AWS endpoint and SDK credential chain for S3 commands', async (t) => {
  let credentialRequests = 0;
  const metadata = createServer((_req, res) => {
    credentialRequests++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      AccessKeyId: 'temporary-role-key',
      SecretAccessKey: 'temporary-role-secret',
      Token: 'role-session-token',
      Expiration: new Date(Date.now() + 3_600_000).toISOString(),
    }));
  });
  await new Promise<void>((resolve) => metadata.listen(0, '127.0.0.1', resolve));
  const address = metadata.address();
  assert.ok(address && typeof address !== 'string');
  const env = process.env;
  const absentProfile = join(tmpdir(), randomUUID());
  process.env = {
    AWS_CONFIG_FILE: absentProfile, AWS_SHARED_CREDENTIALS_FILE: absentProfile,
    AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${address.port}/credentials`,
    AWS_ENDPOINT_URL_S3: 'http://minio:9000',
  };
  const sent: string[] = [];
  const originalSend = S3Client.prototype.send;
  let initialized = false;
  let sdkFailure: unknown;
  t.mock.method(S3Client.prototype, 'send', function (this: S3Client, ...args: Parameters<typeof originalSend>) {
    if (!initialized) {
      initialized = true;
      this.middlewareStack.add(() => async (request) => {
        const httpRequest = request.request as { hostname: string; path: string; headers: Record<string, string> };
        assert.equal(httpRequest.hostname, 'private-bucket.s3.ap-south-1.amazonaws.com');
        assert.equal(httpRequest.headers['x-amz-security-token'], 'role-session-token');
        assert.match(httpRequest.headers.authorization, /Credential=temporary-role-key\/.+\/ap-south-1\/s3\//);
        return { response: { statusCode: 200, headers: {}, body: Readable.from([]) }, output: { $metadata: {} } };
      }, { step: 'finalizeRequest', priority: 'low', name: 'captureSignedRequest' });
    }
    const command = args[0];
    sent.push(command.constructor.name);
    assert.equal((command.input as { Bucket: string }).Bucket, 'private-bucket');
    return (originalSend.apply(this, args) as unknown as Promise<unknown>).catch((error: unknown) => {
      sdkFailure = error;
      throw error;
    });
  });
  try {
    const storage = new S3StorageService(loadStorageConfig({
      STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-south-1', S3_BUCKET: 'private-bucket',
      S3_ENDPOINT: 'http://minio:9000', S3_ACCESS_KEY_ID: 'ignored',
    }));
    await storage.uploadObject({ key: 'example.pdf', body: Buffer.from('%PDF-'), contentType: 'application/pdf' });
    await storage.deleteObject('example.pdf');
    assert.deepEqual(sent, ['HeadBucketCommand', 'PutObjectCommand', 'DeleteObjectCommand']);
    assert.equal(credentialRequests, 1);
  } catch (error) {
    throw sdkFailure ?? error;
  } finally {
    process.env = env;
    metadata.closeAllConnections();
    await new Promise<void>((resolve) => metadata.close(() => resolve()));
  }
});

it('never creates a missing AWS bucket', async (t) => {
  const send = t.mock.method(S3Client.prototype, 'send', async () => {
    throw Object.assign(new Error('SDK error details'), { name: 'NotFound' });
  });
  const storage = new S3StorageService({ provider: 's3', region: 'ap-south-1', bucket: 'private-bucket' });
  await assert.rejects(storage.ensureBucketExists(), /Unable to verify AWS S3 bucket/);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(send.mock.calls[0].arguments[0]?.constructor.name, 'HeadBucketCommand');
});
