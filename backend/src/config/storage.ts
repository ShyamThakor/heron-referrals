export interface StorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle: boolean;
}

export function loadStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): StorageConfig {
  const bucket = env.S3_BUCKET?.trim();
  if (!bucket) {
    throw new Error('Missing required environment variable: S3_BUCKET');
  }

  const region = env.S3_REGION?.trim() || 'us-east-1';
  const endpoint = env.S3_ENDPOINT?.trim() || undefined;
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim() || undefined;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim() || undefined;

  if ((accessKeyId && !secretAccessKey) || (!accessKeyId && secretAccessKey)) {
    throw new Error(
      'S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must both be set together',
    );
  }

  const rawForcePathStyle = env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle =
    rawForcePathStyle === undefined
      ? Boolean(endpoint)
      : rawForcePathStyle === 'true';

  return {
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
  };
}
