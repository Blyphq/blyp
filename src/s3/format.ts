import { randomUUID } from "node:crypto";
import { gzipSync } from "fflate";
import type { S3Batch } from "../types/s3";

export const S3_FORMAT_VERSION = 1;
const MAX_TIMESTAMP = 9_999_999_999_999;
const pad = (value: number) => String(value).padStart(13, "0");

export function normalizeS3Prefix(prefix = ""): string {
  const normalized = prefix.replace(/^\/+|\/+$/g, "");
  if (
    normalized.split("/").some((part) => part === "." || part === "..") ||
    /[\x00-\x1f\\]/.test(normalized)
  ) {
    throw new Error(
      "[Blyp] S3 prefix must not contain traversal, backslashes, or control characters.",
    );
  }
  return normalized;
}

export function parseS3Uri(uri: string): { bucket: string; prefix: string } {
  // Parse without URL pathname normalization: traversal must be rejected, not erased.
  const match = /^s3:\/\/([^/?#:@\s]+)(?:\/([^?#]*))?$/.exec(uri);
  if (!match || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,254}$/.test(match[1]!))
    throw new Error(
      "[Blyp] Expected s3://bucket/prefix without credentials, query, or fragment.",
    );
  let prefix: string;
  try {
    prefix = decodeURIComponent(match[2] ?? "");
  } catch {
    throw new Error("[Blyp] Invalid S3 URL encoding.");
  }
  return { bucket: match[1]!, prefix: normalizeS3Prefix(prefix) };
}

export function s3EventTimestamp(
  value: string,
  acceptedAt = Date.now(),
): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) &&
    timestamp >= 0 &&
    timestamp <= MAX_TIMESTAMP
    ? timestamp
    : acceptedAt;
}

export function s3HourPrefix(prefix: string, timestamp: number): string {
  const hour = new Date(timestamp)
    .toISOString()
    .slice(0, 13)
    .replace(/[-T:]/g, "/");
  return [normalizeS3Prefix(prefix), "v1", hour, ""]
    .filter((part, i) => i !== 0 || part !== "")
    .join("/");
}

export function encodeS3Batch(
  prefix: string,
  lines: string[],
  timestamps: number[],
  id = randomUUID(),
): S3Batch {
  if (!lines.length || lines.length !== timestamps.length)
    throw new Error("[Blyp] Cannot encode an empty or invalid S3 batch.");
  const minTimestamp = Math.min(...timestamps);
  const maxTimestamp = Math.max(...timestamps);
  if (
    Math.floor(minTimestamp / 3_600_000) !==
    Math.floor(maxTimestamp / 3_600_000)
  )
    throw new Error("[Blyp] S3 batches cannot cross event-hour boundaries.");
  const raw = Buffer.from(lines.join("\n") + "\n");
  return {
    id,
    key: `${s3HourPrefix(prefix, minTimestamp)}${pad(MAX_TIMESTAMP - maxTimestamp)}-${pad(minTimestamp)}-${pad(maxTimestamp)}-${id}.ndjson.gz`,
    body: gzipSync(raw, { mtime: 0 }),
    minTimestamp,
    maxTimestamp,
    recordCount: lines.length,
    decodedBytes: raw.byteLength,
  };
}

export function parseS3ObjectKey(
  key: string,
  prefix = "",
): { minTimestamp: number; maxTimestamp: number; batchId: string } | null {
  const root = [normalizeS3Prefix(prefix), "v1/"].filter(Boolean).join("/");
  if (!key.startsWith(root)) return null;
  const match =
    /^(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})\/(\d{13})-(\d{13})-(\d{13})-([a-zA-Z0-9-]+)\.ndjson\.gz$/.exec(
      key.slice(root.length),
    );
  if (!match) return null;
  const minTimestamp = Number(match[6]),
    maxTimestamp = Number(match[7]);
  if (
    minTimestamp > maxTimestamp ||
    Number(match[5]) !== MAX_TIMESTAMP - maxTimestamp ||
    s3HourPrefix(prefix, minTimestamp) !==
      key.slice(0, key.lastIndexOf("/") + 1) ||
    Math.floor(minTimestamp / 3_600_000) !==
      Math.floor(maxTimestamp / 3_600_000)
  )
    return null;
  return { minTimestamp, maxTimestamp, batchId: match[8]! };
}
