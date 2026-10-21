export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

export interface S3DeliveryConfig {
  flushIntervalMs?: number;
  maxBatchBytes?: number;
  maxBatchRecords?: number;
  maxQueueBytes?: number;
  maxRecordBytes?: number;
  concurrency?: number;
  requestTimeoutMs?: number;
  maxAttempts?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  buffer?: "memory" | "sqlite";
  spoolPath?: string;
  maxSpoolBytes?: number;
}

export interface S3StorageConfig {
  bucket: string;
  prefix?: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  credentials?: S3Credentials | (() => Promise<S3Credentials>);
  delivery?: S3DeliveryConfig;
}

export interface StudioS3Config {
  downloadBytes?: number;
  listAttempts?: number;
  getAttempts?: number;
  records?: number;
  decodedBytes?: number;
  maxGrants?: number;
  refreshIntervalMs?: number;
  historicalRefreshIntervalMs?: number;
  cache?: {
    mode?: "disk" | "memory";
    dir?: string;
    maxBytes?: number;
    ttlMs?: number;
  };
}

export interface ResolvedS3StorageConfig
  extends Omit<S3StorageConfig, "delivery"> {
  prefix: string;
  delivery: Required<S3DeliveryConfig>;
}

export interface S3Batch {
  id: string;
  key: string;
  body: Uint8Array;
  minTimestamp: number;
  maxTimestamp: number;
  recordCount: number;
  decodedBytes: number;
}
