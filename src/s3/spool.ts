import { SQLiteWorkerClient } from "../connectors/delivery/sqlite-client";
import { buildSQLiteWorkerSource } from "../connectors/delivery/sqlite-worker";
import type { S3Batch } from "../types/s3";

export interface SpoolRecord {
  id: string;
  line: string;
  timestamp: number;
  bytes: number;
}
export interface S3SpoolStatus {
  records: number;
  pending: number;
  failed: number;
  bytes: number;
}

const schema = `
PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS s3_target (singleton INTEGER PRIMARY KEY CHECK(singleton=1), identity TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS s3_records (id TEXT PRIMARY KEY, line TEXT NOT NULL, timestamp INTEGER NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS s3_batches (id TEXT PRIMARY KEY, payload TEXT NOT NULL, bytes INTEGER NOT NULL, state TEXT NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, owner TEXT, error TEXT);
`;

const commands = `
case 's3Target': {
  adapter.run(adapter.prepare(db, 'INSERT OR IGNORE INTO s3_target(singleton,identity) VALUES (1,?)'), [payload.identity]);
  const rows = adapter.all(adapter.prepare(db, 'SELECT identity FROM s3_target WHERE singleton=1'), []);
  if (rows[0].identity !== payload.identity) throw new Error('S3 spool belongs to another bucket, prefix, or endpoint.');
  parentPort.postMessage({id, ok:true}); return;
}
case 's3Insert': {
  adapter.exec(db, 'BEGIN IMMEDIATE');
  try {
    const used = adapter.all(adapter.prepare(db, 'SELECT (SELECT COALESCE(SUM(bytes),0) FROM s3_records) + (SELECT COALESCE(SUM(bytes),0) FROM s3_batches) AS bytes'), [])[0].bytes;
    if (used + payload.record.bytes > payload.maxBytes) throw new Error('S3 spool capacity exceeded; record rejected.');
    const r = payload.record;
    adapter.run(adapter.prepare(db, 'INSERT INTO s3_records(id,line,timestamp,bytes) VALUES (?,?,?,?)'), [r.id,r.line,r.timestamp,r.bytes]);
    adapter.exec(db, 'COMMIT');
  } catch(e) { adapter.exec(db, 'ROLLBACK'); throw e; }
  parentPort.postMessage({id,ok:true}); return;
}
case 's3Records': {
  const rows = adapter.all(adapter.prepare(db, 'SELECT r.id,r.line,r.timestamp,r.bytes FROM s3_records r JOIN (SELECT id,SUM(bytes) OVER (ORDER BY rowid) AS cumulative_bytes FROM s3_records ORDER BY rowid LIMIT ?) limited ON limited.id=r.id WHERE limited.cumulative_bytes<=? ORDER BY r.rowid'), [payload.limit,payload.maxBytes]);
  parentPort.postMessage({id,ok:true,result:rows}); return;
}
case 's3Seal': {
  adapter.exec(db, 'BEGIN IMMEDIATE');
  let sealed = false;
  try {
    const select = adapter.prepare(db, 'SELECT id FROM s3_records WHERE id = ?');
    if (payload.ids.every(recordId => adapter.all(select,[recordId]).length)) {
      adapter.run(adapter.prepare(db, 'INSERT INTO s3_batches(id,payload,bytes,state) VALUES (?,?,?,?)'), [payload.batch.id, JSON.stringify(payload.batch), payload.bytes, 'pending']);
      const remove = adapter.prepare(db, 'DELETE FROM s3_records WHERE id = ?');
      for (const recordId of payload.ids) adapter.run(remove,[recordId]);
      sealed = true;
    }
    adapter.exec(db, 'COMMIT');
  } catch(e) { adapter.exec(db, 'ROLLBACK'); throw e; }
  parentPort.postMessage({id,ok:true,result:sealed}); return;
}
case 's3Claim': {
  adapter.exec(db, 'BEGIN IMMEDIATE');
  let row;
  try {
    adapter.run(adapter.prepare(db, "UPDATE s3_batches SET state='pending',owner=NULL WHERE state='claimed' AND lease_until<=?"), [payload.now]);
    row = adapter.all(adapter.prepare(db, "SELECT * FROM s3_batches WHERE state='pending' ORDER BY rowid LIMIT 1"), [])[0];
    if(row) adapter.run(adapter.prepare(db, "UPDATE s3_batches SET state='claimed',owner=?,lease_until=? WHERE id=?"), [payload.owner,payload.now+payload.leaseMs,row.id]);
    adapter.exec(db, 'COMMIT');
  } catch(e) { adapter.exec(db, 'ROLLBACK'); throw e; }
  parentPort.postMessage({id,ok:true,result:row ? JSON.parse(row.payload) : null}); return;
}
case 's3Settle': {
  if(payload.error) adapter.run(adapter.prepare(db, "UPDATE s3_batches SET state='failed',error=?,owner=NULL WHERE id=? AND owner=?"), [payload.error,payload.batchId,payload.owner]);
  else adapter.run(adapter.prepare(db, 'DELETE FROM s3_batches WHERE id=? AND owner=?'), [payload.batchId,payload.owner]);
  parentPort.postMessage({id,ok:true}); return;
}
case 's3Status': {
  const records = adapter.all(adapter.prepare(db, 'SELECT COUNT(*) AS count FROM s3_records'), [])[0].count;
  const rows = adapter.all(adapter.prepare(db, 'SELECT state,COUNT(*) AS count FROM s3_batches GROUP BY state'), []);
  const bytes = adapter.all(adapter.prepare(db, 'SELECT (SELECT COALESCE(SUM(bytes),0) FROM s3_records)+(SELECT COALESCE(SUM(bytes),0) FROM s3_batches) AS bytes'), [])[0].bytes;
  parentPort.postMessage({id,ok:true,result:{records, pending:rows.filter(r=>r.state!=='failed').reduce((n,r)=>n+r.count,0),failed:rows.filter(r=>r.state==='failed').reduce((n,r)=>n+r.count,0),bytes}}); return;
}
case 's3Retry': {
  adapter.exec(db, "UPDATE s3_batches SET state='pending',error=NULL,owner=NULL,lease_until=0 WHERE state='failed'");
  parentPort.postMessage({id,ok:true}); return;
}
`;

export class S3Spool extends SQLiteWorkerClient {
  private closing?: Promise<void>;
  constructor(filePath: string) {
    super(filePath, buildSQLiteWorkerSource({ schema, commands }));
  }
  async identify(identity: string): Promise<void> {
    await this.request("s3Target", { identity });
  }
  async append(record: SpoolRecord, maxBytes: number): Promise<void> {
    await this.request("s3Insert", { record, maxBytes });
  }
  records(limit: number, maxBytes = 1_048_576): Promise<SpoolRecord[]> {
    return this.request("s3Records", { limit, maxBytes });
  }
  seal(records: SpoolRecord[], batch: S3Batch): Promise<boolean> {
    return this.request("s3Seal", {
      ids: records.map((r) => r.id),
      batch: { ...batch, body: Buffer.from(batch.body).toString("base64") },
      bytes: batch.decodedBytes,
    });
  }
  async claim(owner: string, leaseMs: number): Promise<S3Batch | null> {
    const batch = await this.request<
      (Omit<S3Batch, "body"> & { body: string }) | null
    >("s3Claim", { owner, leaseMs, now: Date.now() });
    return batch ? { ...batch, body: Buffer.from(batch.body, "base64") } : null;
  }
  async settle(batchId: string, owner: string, error?: string): Promise<void> {
    await this.request("s3Settle", { batchId, owner, error });
  }
  status(): Promise<S3SpoolStatus> {
    return this.request("s3Status");
  }
  async retry(): Promise<void> {
    await this.request("s3Retry");
  }
  override shutdown(): Promise<void> {
    return (this.closing ??= super.shutdown());
  }
}

async function withSpool<T>(
  filePath: string,
  action: (spool: S3Spool) => Promise<T>,
): Promise<T> {
  const spool = new S3Spool(filePath);
  try {
    await spool.init();
    return await action(spool);
  } finally {
    await spool.shutdown();
  }
}
export function getS3SpoolStatus(filePath: string): Promise<S3SpoolStatus> {
  return withSpool(filePath, (spool) => spool.status());
}
export function retryS3Spool(filePath: string): Promise<void> {
  return withSpool(filePath, (spool) => spool.retry());
}
