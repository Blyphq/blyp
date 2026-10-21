/** Real provider validation. Uses an isolated prefix and removes only its own objects. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  S3Client,
  CreateBucketCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import { createStandaloneLogger } from "../src/frameworks/standalone";
import {
  registerS3Source,
  openS3Dataset,
  waitForS3Dataset,
  extendS3Dataset,
  getS3DatasetRecords,
  closeS3Dataset,
} from "../../cli/packages/api/src/studio/s3";
import {
  getStudioLogs,
  getStudioOverview,
  getStudioRecord,
} from "../../cli/packages/api/src/studio/service";

const bucket = process.env.BLYP_S3_TEST_BUCKET;
if (!bucket)
  throw new Error(
    "Set BLYP_S3_TEST_BUCKET. Optional: BLYP_S3_TEST_ENDPOINT, AWS_REGION, AWS_PROFILE, or SDK credentials.",
  );
const prefix = `${process.env.BLYP_S3_TEST_PREFIX ?? "blyp-validation"}/${randomUUID()}`;
const connection = {
  bucket,
  prefix,
  region: process.env.AWS_REGION ?? "us-east-1",
  endpoint: process.env.BLYP_S3_TEST_ENDPOINT,
  forcePathStyle: process.env.BLYP_S3_TEST_PATH_STYLE === "true",
};
const client = new S3Client({
  ...connection,
  maxAttempts: 1,
  requestChecksumCalculation: "WHEN_REQUIRED",
});
if (process.argv.includes("--create-bucket")) {
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (error) {
    if (
      !["BucketAlreadyOwnedByYou", "BucketAlreadyExists"].includes(
        (error as Error).name,
      )
    )
      throw error;
  }
}
let datasetId: string | undefined;
const logger = createStandaloneLogger({
  destination: "s3",
  s3: connection,
  pretty: false,
  connectors: { delivery: { enabled: false } },
});
try {
  const from = new Date(Date.now() - 60_000).toISOString();
  logger.info("S3 provider validation", {
    password: "blyp-test-redaction-value",
  });
  logger.child({ service: "validation" }).warning("Child logger validation");
  logger.createStructuredLog("s3-validation", { operation: "test" }).emit();
  const flushed = await logger.flush({ timeoutMs: 30_000 });
  assert.equal(flushed.status, "delivered", JSON.stringify(flushed));
  const listed = await client.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix + "/" }),
  );
  assert.equal(
    listed.Contents?.length,
    1,
    "normal writes should be one batch, not one PUT per log",
  );
  const key = listed.Contents![0]!.Key!;
  const object = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  const body = await object.Body!.transformToByteArray();
  assert.equal(object.Metadata?.["blyp-version"], "1");
  await assert.rejects(
    client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        IfNoneMatch: "*",
      }),
    ),
    (error) =>
      (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode === 412,
  );

  const source = registerS3Source(connection, {
    identity: prefix,
    settings: { records: 1, cache: { mode: "memory" } },
  });
  const opened = openS3Dataset({
    sourceId: source.id,
    from,
    to: new Date().toISOString(),
  });
  datasetId = opened.id;
  let status = await waitForS3Dataset(datasetId);
  assert.equal(status.state, "partial");
  while (!status.complete && status.canLoadMore) {
    extendS3Dataset(datasetId);
    status = await waitForS3Dataset(datasetId);
  }
  assert.equal(status.complete, true, JSON.stringify(status));
  const loaded = getS3DatasetRecords(datasetId);
  assert.equal(loaded.records.length, 3);
  assert.ok(
    !JSON.stringify(loaded.records).includes("blyp-test-redaction-value"),
  );
  const context = {
    sourceId: source.id,
    datasetId,
    snapshotVersion: status.version,
  };
  const logs = await getStudioLogs({ ...context, grouping: "flat" });
  await getStudioOverview(context);
  await getStudioRecord({ ...context, recordId: logs.records[0]!.id });
  const reread = getS3DatasetRecords(datasetId).status;
  assert.equal(reread.getAttempts, 1);
  console.log(
    JSON.stringify({
      provider: connection.endpoint ? "S3-compatible endpoint" : "AWS S3",
      passed: true,
      records: loaded.records.length,
      objects: listed.Contents!.length,
      studioGetAttempts: reread.getAttempts,
      conditionalCreateVerified: true,
      redactionVerified: true,
    }),
  );
} finally {
  if (datasetId) closeS3Dataset(datasetId);
  await logger.shutdown({ timeoutMs: 30_000 });
  const list = await client.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix + "/" }),
  );
  if (list.Contents?.length)
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: list.Contents.map((o) => ({ Key: o.Key! })) },
      }),
    );
  client.destroy();
}
