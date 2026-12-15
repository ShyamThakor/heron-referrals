interface BucketConfig {
  region: string;
  bucket: string;
}

export type StorageConfig = BucketConfig & (
  | { provider: 's3' }
  | {
      provider: 'minio';
      endpoint: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle: boolean;
    }
);

export class StorageConfigError extends Error {}

export function loadStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): StorageConfig {
  const provider = env.STORAGE_PROVIDER?.trim();
  if (provider !== 'minio' && provider !== 's3') {
    throw new StorageConfigError('STORAGE_PROVIDER must be minio or s3');
  }

  const bucket = env.S3_BUCKET?.trim();
  if (!bucket) {
    throw new StorageConfigError('S3_BUCKET is required');
  }

  const region = env.AWS_REGION?.trim() || env.S3_REGION?.trim();
  if (!region) {
    throw new StorageConfigError('AWS_REGION or S3_REGION is required');
  }

  if (provider === 's3') {
    return { provider, region, bucket };
  }

  const endpoint = env.S3_ENDPOINT?.trim() ?? '';
  const url = URL.parse(endpoint);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new StorageConfigError('MinIO requires S3_ENDPOINT to be an HTTP or HTTPS origin');
  }

  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new StorageConfigError('MinIO requires S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY');
  }

  const pathStyle = env.S3_FORCE_PATH_STYLE?.trim().toLowerCase() || 'true';
  if (pathStyle !== 'true' && pathStyle !== 'false') {
    throw new StorageConfigError('S3_FORCE_PATH_STYLE must be true or false');
  }

  return { provider, region, bucket, endpoint, accessKeyId, secretAccessKey, forcePathStyle: pathStyle === 'true' };
}
