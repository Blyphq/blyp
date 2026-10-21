import { afterEach, describe, expect, it } from "bun:test";
import { gunzipSync } from "fflate";
import { readFileSync } from "node:fs";
import { S3Spool } from "../src/s3/spool";
import { SQLiteWorkerClient } from "../src/connectors/delivery/sqlite-client";
import { buildSQLiteWorkerSource } from "../src/connectors/delivery/sqlite-worker";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  S3PrimarySink,
  parseS3Uri,
  parseS3ObjectKey,
  encodeS3Batch,
  resolveS3Config,
  getS3SpoolStatus,
  retryS3Spool,
} from "../src/s3";
import { mergeBlypConfig, DEFAULT_CONFIG } from "../src/core/config";
import type { S3Batch } from "../src/types/s3";

const sinks: S3PrimarySink[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const sink of sinks.splice(0)) await sink.shutdown().catch(() => {});
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});
const record = (timestamp = "2026-10-21T12:30:00.000Z", message = "hello") => ({
  timestamp,
  level: "info",
  message,
});
const config = {
  bucket: "logs",
  prefix: "app/prod",
  region: "us-east-1",
  delivery: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 1 },
};
function sinkWith(
  put: (batch: S3Batch) => Promise<void>,
  extra: Parameters<typeof resolveS3Config>[0] = config,
) {
  const sink = new S3PrimarySink(extra!, { put });
  sinks.push(sink);
  return sink;
}

describe("S3 primary storage", () => {
  it("coordinates multiple writers sharing a spool without duplicate uploads", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "blyp-s3-writers-"));
    dirs.push(dir);
    const options = {
      ...config,
      delivery: {
        ...config.delivery,
        buffer: "sqlite" as const,
        spoolPath: path.join(dir, "shared.db"),
      },
    };
    const batches: S3Batch[] = [];
    const put = async (batch: S3Batch) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      batches.push(batch);
    };
    const first = sinkWith(put, options),
      second = sinkWith(put, options);
    for (let i = 0; i < 10; i++) {
      first.write(record(undefined, "first-" + i));
      second.write(record(undefined, "second-" + i));
    }
    await Promise.all([first.flush(), second.flush()]);
    expect(batches.reduce((n, b) => n + b.recordCount, 0)).toBe(20);
    expect(new Set(batches.map((b) => b.key)).size).toBe(batches.length);
  });

  it("recovers an abandoned upload lease after it expires", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "blyp-s3-lease-"));
    dirs.push(dir);
    const spoolPath = path.join(dir, "spool.db"),
      spool = new S3Spool(spoolPath);
    await spool.init();
    await spool.identify(
      JSON.stringify([undefined, config.bucket, config.prefix]),
    );
    const line = JSON.stringify(record());
    const row = {
      id: "lease-record",
      line,
      timestamp: Date.parse(record().timestamp),
      bytes: Buffer.byteLength(line) + 1,
    };
    await spool.append(row, 1000);
    const batch = encodeS3Batch(config.prefix, [line], [row.timestamp]);
    await spool.seal([row], batch);
    await spool.claim("abandoned-owner", 20);
    await spool.shutdown();
    const uploaded: S3Batch[] = [];
    const sink = sinkWith(
      async (b) => {
        uploaded.push(b);
      },
      {
        ...config,
        delivery: { ...config.delivery, buffer: "sqlite", spoolPath },
      },
    );
    await sink.flush();
    expect(uploaded[0]?.key).toBe(batch.key);
  });
  it("matches the shared format-v1 golden fixture", () => {
    const fixture = JSON.parse(
      readFileSync(
        path.join(import.meta.dir, "fixtures/s3/s3-v1.json"),
        "utf8",
      ),
    );
    const encoded = encodeS3Batch(
      "app",
      [JSON.stringify(fixture.record)],
      [fixture.minTimestamp],
      fixture.id,
    );
    expect(encoded.key).toBe(fixture.key);
    expect(Buffer.from(encoded.body).toString("base64")).toBe(fixture.body);
  });

  it("recovers records committed before sealing and enforces spool capacity", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "blyp-s3-unsealed-"));
    dirs.push(dir);
    const spoolPath = path.join(dir, "spool.db");
    const spool = new S3Spool(spoolPath);
    await spool.init();
    await spool.identify(
      JSON.stringify([undefined, config.bucket, config.prefix]),
    );
    const line = JSON.stringify(record()),
      bytes = Buffer.byteLength(line) + 1;
    await spool.append(
      {
        id: "committed",
        line,
        bytes,
        timestamp: Date.parse(record().timestamp),
      },
      bytes,
    );
    let overflow: unknown;
    try {
      await spool.append(
        { id: "overflow", line, bytes, timestamp: Date.now() },
        bytes,
      );
    } catch (error) {
      overflow = error;
    }
    expect(String(overflow)).toContain("capacity");
    await spool.shutdown();
    const recovered: S3Batch[] = [];
    const sink = sinkWith(
      async (batch) => {
        recovered.push(batch);
      },
      {
        ...config,
        delivery: { ...config.delivery, buffer: "sqlite", spoolPath },
      },
    );
    await sink.flush();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.recordCount).toBe(1);
  });

  it("fails clearly when no built-in SQLite runtime is available", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "blyp-s3-unsupported-"));
    dirs.push(dir);
    const worker = new SQLiteWorkerClient(
      path.join(dir, "queue.db"),
      buildSQLiteWorkerSource()
        .replaceAll("bun:sqlite", "missing-blyp-bun-sqlite")
        .replaceAll("node:sqlite", "missing-blyp-node-sqlite"),
    );
    try {
      await expect(worker.init()).rejects.toThrow("No built-in SQLite runtime");
    } finally {
      await worker.shutdown();
    }
  });
  it("validates source URLs and preserves prefix boundaries", () => {
    expect(parseS3Uri("s3://logs/a%20b/")).toEqual({
      bucket: "logs",
      prefix: "a b",
    });
    for (const input of [
      "https://logs/a",
      "s3://key:secret@logs/a",
      "s3://logs/a?token=x",
      "s3://logs/a/../b",
      "s3://logs/%2e%2e/a",
    ])
      expect(() => parseS3Uri(input)).toThrow();
    expect(() => resolveS3Config(undefined)).toThrow("s3.bucket");
    expect(() =>
      resolveS3Config({ ...config, delivery: { maxAttempts: 0 } }),
    ).toThrow();
    const resolved = mergeBlypConfig(DEFAULT_CONFIG, {
      destination: "s3",
      s3: config,
    });
    expect(resolved.file.enabled).toBe(false);
    expect(resolved.connectors.delivery.enabled).toBe(false);
  });

  it("writes gzip NDJSON once, with portable keys and event-hour partitions", async () => {
    const batches: S3Batch[] = [];
    const sink = sinkWith(async (batch) => {
      batches.push(batch);
    });
    sink.write(record());
    sink.write(record("2026-10-21T13:00:00Z"));
    await Promise.all([sink.flush(), sink.flush()]);
    expect(batches).toHaveLength(2);
    for (const batch of batches) {
      expect(parseS3ObjectKey(batch.key, "app/prod")?.batchId).toBe(batch.id);
      expect(parseS3ObjectKey(batch.key, "other")).toBeNull();
      expect(
        JSON.parse(Buffer.from(gunzipSync(batch.body)).toString().trim())
          .message,
      ).toBe("hello");
      expect(batch.recordCount).toBe(1);
    }
    const timestamp = Date.parse(record().timestamp);
    expect(encodeS3Batch("", ["{}"], [timestamp]).key).toStartWith(
      "v1/2026/10/21/12/",
    );
  });

  it("keeps retry bytes and keys stable and accepts a conditional-write receipt", async () => {
    const batches: S3Batch[] = [];
    const sink = sinkWith(async (batch) => {
      batches.push(batch);
      if (batches.length === 1)
        throw Object.assign(new Error("lost response"), {
          $metadata: { httpStatusCode: 503 },
        });
      throw Object.assign(new Error("exists"), {
        $metadata: { httpStatusCode: 412 },
      });
    });
    sink.write(record());
    await sink.flush();
    expect(batches).toHaveLength(2);
    expect(batches[0]!.key).toBe(batches[1]!.key);
    expect(batches[0]!.body).toEqual(batches[1]!.body);
  });

  it("bounds writes and reports rejected records without throwing from write", async () => {
    const sink = sinkWith(async () => {}, {
      ...config,
      delivery: { maxRecordBytes: 100, maxBatchBytes: 100, maxQueueBytes: 100 },
    });
    expect(() => sink.write(record(undefined, "x".repeat(200)))).not.toThrow();
    await expect(sink.flush()).rejects.toThrow("limit");
  });

  it("seals on record and interval thresholds", async () => {
    const batches: S3Batch[] = [];
    const sink = sinkWith(
      async (b) => {
        batches.push(b);
      },
      { ...config, delivery: { maxBatchRecords: 2, flushIntervalMs: 15 } },
    );
    sink.write(record());
    sink.write(record());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(batches[0]?.recordCount).toBe(2);
    sink.write(record());
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(batches).toHaveLength(2);
  });

  it("recovers sealed SQLite batches using original keys and explicit retry", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "blyp-s3-"));
    dirs.push(dir);
    const spoolPath = path.join(dir, "spool.db");
    const options = {
      ...config,
      delivery: { ...config.delivery, buffer: "sqlite" as const, spoolPath },
    };
    let failedKey = "";
    const first = sinkWith(async (batch) => {
      failedKey = batch.key;
      throw Object.assign(new Error("denied"), {
        $metadata: { httpStatusCode: 403 },
      });
    }, options);
    first.write(record());
    await expect(first.flush()).rejects.toThrow();
    await first.shutdown().catch(() => {});
    sinks.splice(sinks.indexOf(first), 1);
    expect((await getS3SpoolStatus(spoolPath)).failed).toBe(1);
    await retryS3Spool(spoolPath);
    const recovered: S3Batch[] = [];
    const second = sinkWith(async (batch) => {
      recovered.push(batch);
    }, options);
    await second.flush();
    expect(recovered[0]?.key).toBe(failedKey);
    expect((await getS3SpoolStatus(spoolPath)).pending).toBe(0);
  });
});
