import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ResolvedS3StorageConfig, S3StorageConfig } from "../types/s3";
import { normalizeS3Prefix } from "./format";

export function resolveS3Config(
  input: S3StorageConfig | undefined,
): ResolvedS3StorageConfig {
  if (
    !input ||
    typeof input.bucket !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,254}$/.test(input.bucket)
  )
    throw new Error(
      '[Blyp] destination: "s3" requires s3.bucket (a bucket name, not a URL).',
    );
  if (input.endpoint) {
    const url = new URL(input.endpoint);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error(
        "[Blyp] Invalid S3 endpoint; use an HTTP(S) API endpoint without credentials or query.",
      );
  }
  if (
    input.region !== undefined &&
    (typeof input.region !== "string" || !input.region.trim())
  )
    throw new Error("[Blyp] S3 region must be a nonempty string.");
  if (
    input.forcePathStyle !== undefined &&
    typeof input.forcePathStyle !== "boolean"
  )
    throw new Error("[Blyp] S3 forcePathStyle must be boolean.");
  if (
    input.credentials &&
    typeof input.credentials !== "function" &&
    (typeof input.credentials.accessKeyId !== "string" ||
      !input.credentials.accessKeyId ||
      typeof input.credentials.secretAccessKey !== "string" ||
      !input.credentials.secretAccessKey)
  )
    throw new Error(
      "[Blyp] S3 credentials require accessKeyId and secretAccessKey.",
    );
  const prefix = normalizeS3Prefix(input.prefix);
  const target = createHash("sha256")
    .update(JSON.stringify([input.endpoint, input.bucket, prefix]))
    .digest("hex")
    .slice(0, 24);
  const delivery = {
    flushIntervalMs: 30_000,
    maxBatchBytes: 1_048_576,
    maxBatchRecords: 5_000,
    maxQueueBytes: 16 * 1_048_576,
    maxRecordBytes: 1_048_576,
    concurrency: 2,
    requestTimeoutMs: 10_000,
    maxAttempts: 5,
    initialBackoffMs: 500,
    maxBackoffMs: 30_000,
    buffer: "memory" as "memory" | "sqlite",
    spoolPath: path.join(os.homedir(), ".blyp", "s3", `${target}.db`),
    maxSpoolBytes: 512 * 1_048_576,
    ...input.delivery,
  };
  for (const [name, value] of Object.entries(delivery)) {
    if (
      name !== "buffer" &&
      name !== "spoolPath" &&
      (!Number.isSafeInteger(value) || Number(value) <= 0)
    )
      throw new Error(
        `[Blyp] s3.delivery.${name} must be a positive safe integer.`,
      );
  }
  if (!["memory", "sqlite"].includes(delivery.buffer) || !delivery.spoolPath)
    throw new Error("[Blyp] Invalid S3 buffer or spool path.");
  if (
    delivery.maxRecordBytes > delivery.maxBatchBytes ||
    delivery.maxRecordBytes > delivery.maxQueueBytes
  )
    throw new Error(
      "[Blyp] S3 maxRecordBytes must fit maxBatchBytes and maxQueueBytes.",
    );
  return { ...input, prefix, delivery };
}
