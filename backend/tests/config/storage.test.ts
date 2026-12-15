import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadStorageConfig } from '../../src/config/storage.js';

const minio = {
  STORAGE_PROVIDER: 'minio',
  S3_ENDPOINT: 'http://minio:9000',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'heron-referrals-documents',
  S3_ACCESS_KEY_ID: 'minio-user',
  S3_SECRET_ACCESS_KEY: 'minio-pass',
};

describe('loadStorageConfig', () => {
  it('loads MinIO with path-style addressing and accepts the legacy region name', () => {
    assert.deepEqual(loadStorageConfig(minio), {
      provider: 'minio', endpoint: minio.S3_ENDPOINT, region: minio.S3_REGION,
      bucket: minio.S3_BUCKET, accessKeyId: minio.S3_ACCESS_KEY_ID,
      secretAccessKey: minio.S3_SECRET_ACCESS_KEY, forcePathStyle: true,
    });
  });

  it('selects AWS region and bucket independently of MinIO settings', () => {
    assert.deepEqual(loadStorageConfig({ ...minio, STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-south-1' }), {
      provider: 's3', region: 'ap-south-1', bucket: minio.S3_BUCKET,
    });
    assert.equal(loadStorageConfig({
      STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-south-1', S3_BUCKET: 'private-bucket',
    }).provider, 's3');
  });

  it('requires a known provider, bucket and region', () => {
    assert.throws(() => loadStorageConfig({}), /STORAGE_PROVIDER/);
    assert.throws(() => loadStorageConfig({ ...minio, STORAGE_PROVIDER: 'other' }), /STORAGE_PROVIDER/);
    assert.throws(() => loadStorageConfig({ ...minio, S3_BUCKET: ' ' }), /S3_BUCKET/);
    assert.throws(() => loadStorageConfig({ ...minio, S3_REGION: ' ' }), /AWS_REGION/);
  });

  it('requires a valid MinIO origin, credentials and addressing setting', () => {
    for (const endpoint of [undefined, 'minio:9000', 'ftp://minio', 'http://user:password@minio', 'http://minio/bucket']) {
      assert.throws(() => loadStorageConfig({ ...minio, S3_ENDPOINT: endpoint }), /S3_ENDPOINT/);
    }
    for (const key of ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
      assert.throws(() => loadStorageConfig({ ...minio, [key]: undefined }), /S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY/);
    }
    assert.throws(() => loadStorageConfig({ ...minio, S3_FORCE_PATH_STYLE: 'yes' }), /S3_FORCE_PATH_STYLE/);
  });
});
