import { randomUUID } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { BlypPrimarySink } from "../core/primary-sink";
import type { LogRecord } from "../types/core/file-logger";
import type {
  ResolvedS3StorageConfig,
  S3Batch,
  S3StorageConfig,
} from "../types/s3";
import { resolveS3Config } from "./config";
import { encodeS3Batch, s3EventTimestamp } from "./format";
import { S3Spool, type SpoolRecord } from "./spool";

export interface S3UploadTransport {
  put(batch: S3Batch, signal: AbortSignal): Promise<void>;
  close?(): void;
}

function createTransport(config: ResolvedS3StorageConfig): S3UploadTransport {
  const client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    credentials: config.credentials,
    forcePathStyle: config.forcePathStyle,
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
  return {
    async put(batch, signal) {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: batch.key,
          Body: batch.body,
          ContentType: "application/x-ndjson",
          ContentEncoding: "gzip",
          IfNoneMatch: "*",
          Metadata: {
            "blyp-version": "1",
            "min-timestamp": String(batch.minTimestamp),
            "max-timestamp": String(batch.maxTimestamp),
            "record-count": String(batch.recordCount),
            "decoded-bytes": String(batch.decodedBytes),
          },
        }),
        { abortSignal: signal },
      );
    },
    close: () => client.destroy(),
  };
}

function statusCode(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
    ?.httpStatusCode;
}
function transient(error: unknown): boolean {
  const status = statusCode(error);
  if (status)
    return status === 408 || status === 429 || status === 409 || status >= 500;
  return ![
    "CredentialsProviderError",
    "InvalidAccessKeyId",
    "SignatureDoesNotMatch",
    "AccessDenied",
    "NoSuchBucket",
  ].includes((error as Error)?.name);
}

/** Ordinary writes never throw. flush() reports any lost or failed delivery. */
export class S3PrimarySink implements BlypPrimarySink {
  readonly isAsync = true;
  readonly isReady = true;
  private readonly config: ResolvedS3StorageConfig;
  private readonly transport: S3UploadTransport;
  private readonly spool?: S3Spool;
  private readonly owner = randomUUID();
  private readonly ready: Promise<void>;
  private serial = Promise.resolve();
  private upload: Promise<void> | null = null;
  private rows: SpoolRecord[] = [];
  private batches: S3Batch[] = [];
  private bytes = 0;
  private unsealedBytes = 0;
  private unsealedRecords = 0;
  private closed = false;
  private closing?: Promise<void>;
  private paused = false;
  private failure: Error | null = null;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(input: S3StorageConfig, transport?: S3UploadTransport) {
    this.config = resolveS3Config(input);
    this.transport = transport ?? createTransport(this.config);
    if (this.config.delivery.buffer === "sqlite")
      this.spool = new S3Spool(this.config.delivery.spoolPath);
    this.ready = this.spool
      ? this.spool
          .init()
          .then(() =>
            this.spool!.identify(
              JSON.stringify([
                this.config.endpoint,
                this.config.bucket,
                this.config.prefix,
              ]),
            ),
          )
          .catch(async (error) => {
            this.fail(error);
            this.paused = true;
            await this.spool!.shutdown();
            throw error;
          })
      : Promise.resolve();
    // Recovery is asynchronous; its failure is observed by every flush barrier.
    if (this.spool)
      void this.enqueue(async () => {
        await this.ready;
        await this.seal();
        this.startUploads();
        // Revisit an abandoned lease even if this process receives no new logs.
        this.schedule();
      });
  }

  write(record: LogRecord): void {
    if (this.closed) return;
    try {
      const line = JSON.stringify(record);
      const bytes = Buffer.byteLength(line) + 1;
      const d = this.config.delivery;
      if (bytes > d.maxRecordBytes || this.bytes + bytes > d.maxQueueBytes) {
        this.fail(
          new Error(
            "[Blyp] S3 record rejected: record or queue byte limit exceeded.",
          ),
        );
        return;
      }
      this.bytes += bytes;
      const row = {
        id: randomUUID(),
        line,
        bytes,
        timestamp: s3EventTimestamp(record.timestamp),
      };
      void this.enqueue(async () => {
        await this.ready;
        if (this.spool) {
          try {
            await this.spool.append(row, d.maxSpoolBytes);
          } finally {
            this.bytes -= bytes;
          }
        } else this.rows.push(row);
        this.unsealedBytes += bytes;
        this.unsealedRecords++;
        if (
          this.unsealedBytes >= d.maxBatchBytes ||
          this.unsealedRecords >= d.maxBatchRecords
        ) {
          await this.seal();
          this.startUploads();
        }
        this.schedule();
      });
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (!this.failure) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      console.warn("[Blyp] S3 delivery failed.", this.failure.message);
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const operation = this.serial.then(task);
    this.serial = operation.catch((error) => {
      this.fail(error);
    });
    return this.serial;
  }

  private schedule(): void {
    if (this.timer || this.closed || this.paused) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.enqueue(async () => {
        await this.ready;
        await this.seal();
        this.startUploads();
        if (this.spool && (await this.spool.status()).pending) this.schedule();
      });
    }, this.config.delivery.flushIntervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private async seal(): Promise<void> {
    const d = this.config.delivery;
    while (true) {
      const candidates = this.spool
        ? await this.spool.records(d.maxBatchRecords, d.maxBatchBytes)
        : this.rows;
      if (!candidates.length) {
        if (this.spool && (await this.spool.status()).records) {
          this.paused = true;
          throw new Error(
            "[Blyp] A pending S3 spool record exceeds the current batch byte limit. Restore the previous batch limit before recovery.",
          );
        }
        break;
      }
      const hour = Math.floor(candidates[0]!.timestamp / 3_600_000);
      const selected: SpoolRecord[] = [];
      let size = 0;
      for (const row of candidates) {
        if (Math.floor(row.timestamp / 3_600_000) !== hour) continue;
        if (
          size + row.bytes > d.maxBatchBytes ||
          selected.length >= d.maxBatchRecords
        )
          break;
        selected.push(row);
        size += row.bytes;
      }
      const batch = encodeS3Batch(
        this.config.prefix,
        selected.map((r) => r.line),
        selected.map((r) => r.timestamp),
      );
      if (this.spool) await this.spool.seal(selected, batch);
      else {
        const ids = new Set(selected.map((row) => row.id));
        this.rows = this.rows.filter((row) => !ids.has(row.id));
        this.batches.push(batch);
      }
    }
    this.unsealedBytes = 0;
    this.unsealedRecords = 0;
  }

  private startUploads(): void {
    if (this.upload || this.paused) return;
    this.upload = Promise.all(
      Array.from({ length: this.config.delivery.concurrency }, () =>
        this.uploadLoop(),
      ),
    )
      .then(() => {})
      .catch((error) => {
        this.fail(error);
      })
      .finally(() => {
        this.upload = null;
      });
  }

  private async uploadLoop(): Promise<void> {
    const d = this.config.delivery;
    const leaseMs =
      d.maxAttempts * (d.requestTimeoutMs + d.maxBackoffMs) + 60_000;
    while (!this.paused) {
      const batch = this.spool
        ? await this.spool.claim(this.owner, leaseMs)
        : this.batches.shift();
      if (!batch) return;
      let failure: unknown;
      for (let attempt = 0; attempt < d.maxAttempts; attempt++) {
        try {
          await this.transport.put(
            batch,
            AbortSignal.timeout(d.requestTimeoutMs),
          );
          failure = undefined;
          break;
        } catch (error) {
          if (
            statusCode(error) === 412 ||
            (error as Error)?.name === "PreconditionFailed"
          ) {
            failure = undefined;
            break;
          }
          failure = error;
          if (!transient(error)) {
            this.paused = true;
            break;
          }
          if (attempt + 1 < d.maxAttempts)
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.random() *
                  Math.min(d.maxBackoffMs, d.initialBackoffMs * 2 ** attempt),
              ),
            );
        }
      }
      if (this.spool)
        await this.spool.settle(
          batch.id,
          this.owner,
          failure ? String((failure as Error)?.message ?? failure) : undefined,
        );
      else this.bytes -= batch.decodedBytes;
      if (failure) this.fail(failure);
    }
  }

  async flush(): Promise<void> {
    if (this.closed && this.closing) return this.closing;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.ready;
    await this.enqueue(async () => {
      await this.ready;
      await this.seal();
    });
    // Another owner may hold a valid lease in the shared spool. Join that work
    // instead of permanently latching a failure for a healthy in-flight batch.
    while (!this.paused) {
      if (this.upload) await this.upload;
      this.startUploads();
      if (this.upload) await this.upload;
      if (!this.spool) break;
      const status = await this.spool.status();
      if (status.failed) {
        this.fail(
          new Error(
            "[Blyp] S3 spool contains failed delivery. Retry the retained batches and recreate the logger.",
          ),
        );
        break;
      }
      if (!status.pending && !status.records) break;
      if (status.records) await this.enqueue(() => this.seal());
      // The logger's existing bounded flush controls the caller's wait. Work
      // stays tracked if that barrier times out before a lease is released.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.failure) throw this.failure;
  }

  shutdown(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    return (this.closing = (async () => {
      try {
        await this.flush();
      } finally {
        this.transport.close?.();
        await this.spool?.shutdown();
      }
    })());
  }
}

export function createS3PrimarySink(config: S3StorageConfig): S3PrimarySink {
  return new S3PrimarySink(config);
}
