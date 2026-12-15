import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { loadStorageConfig } from '../../src/config/storage.js';
import { S3StorageService, StorageError } from '../../src/storage/s3.js';

const fixture = process.env.HERON_MINIO_TEST_PDF;

it('round-trips a private PDF through the configured MinIO service', {
  skip: !fixture && 'requires a running MinIO service and HERON_MINIO_TEST_PDF',
}, async () => {
  const config = loadStorageConfig();
  assert.equal(config.provider, 'minio');
  const storage = new S3StorageService(config);
  const key = storage.generateStorageKey('minio-integration-test');
  const pdf = await readFile(fixture!);
  try {
    await storage.uploadObject({ key, body: pdf, contentType: 'application/pdf' });
    assert.deepEqual(await storage.getObject(key), pdf);
    const anonymous = await fetch(`${config.endpoint}/${config.bucket}/${key}`);
    await anonymous.body?.cancel();
    assert.equal(anonymous.status, 403);
  } finally {
    await storage.deleteObject(key);
  }
  await assert.rejects(storage.getObject(key), StorageError);
});
