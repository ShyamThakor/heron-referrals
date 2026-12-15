import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadStorageConfig } from '../../src/config/storage.js';

describe('loadStorageConfig', () => {
  it('loads MinIO/S3 configuration from environment variables', () => {
    const config = loadStorageConfig({
      S3_ENDPOINT: 'http://minio:9000',
      S3_REGION: 'eu-west-2',
      S3_BUCKET: 'heron-referrals-documents',
      S3_ACCESS_KEY_ID: 'minio-user',
      S3_SECRET_ACCESS_KEY: 'minio-pass',
      S3_FORCE_PATH_STYLE: 'true',
    });

    assert.equal(config.endpoint, 'http://minio:9000');
    assert.equal(config.region, 'eu-west-2');
    assert.equal(config.bucket, 'heron-referrals-documents');
    assert.equal(config.accessKeyId, 'minio-user');
    assert.equal(config.secretAccessKey, 'minio-pass');
    assert.equal(config.forcePathStyle, true);
  });

  it('throws when S3_BUCKET is missing or credentials are half-specified', () => {
    assert.throws(() => loadStorageConfig({}), /S3_BUCKET/);
    assert.throws(
      () =>
        loadStorageConfig({
          S3_BUCKET: 'bucket',
          S3_ACCESS_KEY_ID: 'only-key',
        }),
      /must both be set/,
    );
  });
});
