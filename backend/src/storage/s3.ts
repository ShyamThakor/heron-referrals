import { addAbortSignal, Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { StorageConfig } from '../config/storage.js';

export interface UploadObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface StorageService {
  generateStorageKey(organisationId: string): string;
  ensureBucketExists(): Promise<void>;
  uploadObject(input: UploadObjectInput): Promise<void>;
  getObject(key: string, signal?: AbortSignal): Promise<Buffer>;
  deleteObject(key: string): Promise<void>;
}

export class StorageError extends Error {
  readonly statusCode = 502;

  constructor(message: string) {
    super(message);
    this.name = 'StorageError';
  }
}

function getAwsErrorCode(error: unknown): { name?: string; statusCode?: number } {
  if (!error || typeof error !== 'object') {
    return {};
  }
  const err = error as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return {
    name: err.name ?? err.Code,
    statusCode: err.$metadata?.httpStatusCode,
  };
}

export class S3StorageService implements StorageService {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly provider: StorageConfig['provider'];
  private bucketReadyPromise: Promise<void> | null = null;

  constructor(config: StorageConfig) {
    this.bucket = config.bucket;
    this.provider = config.provider;
    this.client = new S3Client({
      region: config.region,
      ...(config.provider === 'minio'
        ? {
            endpoint: config.endpoint,
            forcePathStyle: config.forcePathStyle,
            credentials: {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey,
            },
          }
        : { ignoreConfiguredEndpointUrls: true }),
    });
  }

  generateStorageKey(organisationId: string): string {
    const cleanOrgId = organisationId.trim();
    if (!cleanOrgId) {
      throw new Error('organisationId is required to generate a storage key');
    }
    return `organisations/${cleanOrgId}/referrals/${randomUUID()}.pdf`;
  }

  async ensureBucketExists(): Promise<void> {
    if (!this.bucketReadyPromise) {
      this.bucketReadyPromise = this.ensureBucketInternal().catch((error) => {
        this.bucketReadyPromise = null;
        throw error;
      });
    }
    return this.bucketReadyPromise;
  }

  private async ensureBucketInternal(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch (error) {
      const { name, statusCode } = getAwsErrorCode(error);
      const isMissing =
        name === 'NotFound' || name === 'NoSuchBucket' || statusCode === 404;
      if (this.provider === 's3') {
        throw new StorageError('Unable to verify AWS S3 bucket. Check the bucket, region, and workload permissions');
      }
      if (!isMissing) {
        throw new StorageError('Unable to verify object storage bucket');
      }
    }

    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      const { name, statusCode } = getAwsErrorCode(error);
      if (
        name === 'BucketAlreadyOwnedByYou' ||
        name === 'BucketAlreadyExists' ||
        statusCode === 409
      ) {
        return;
      }
      throw new StorageError('Unable to initialize object storage bucket');
    }
  }

  async uploadObject(input: UploadObjectInput): Promise<void> {
    await this.ensureBucketExists();
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: input.key,
          Body: input.body,
          ContentType: input.contentType,
          ContentLength: input.body.length,
        }),
      );
    } catch {
      throw new StorageError('Failed to store document in object storage');
    }
  }

  async getObject(key: string, signal?: AbortSignal): Promise<Buffer> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
        { abortSignal: signal },
      );
      if (!response.Body) {
        throw new StorageError('Object storage returned an empty body');
      }
      if (signal && response.Body instanceof Readable) {
        addAbortSignal(signal, response.Body);
      }
      const bytes = await response.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError('Failed to retrieve document from object storage');
    }
  }

  async uploadExport(key: string, body: Readable, length: number, signal: AbortSignal): Promise<void> {
    await this.ensureBucketExists();
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentType: 'text/csv; charset=utf-8', ContentLength: length,
    }), { abortSignal: signal });
  }

  async openExport(key: string, signal: AbortSignal): Promise<Readable> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal });
    if (!(result.Body instanceof Readable)) throw new StorageError('Export file unavailable');
    return addAbortSignal(signal, result.Body);
  }

  async deleteObject(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
    } catch {
      throw new StorageError('Failed to delete document from object storage');
    }
  }
}
