import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { BlypPrimarySink } from '../primary-sink';
import type { BlypConfig } from '../config';
import { resolveFileLoggerConfig, type LogRecord } from '../file-logger';

const MAX_IN_FLIGHT = 4096;
const BATCH_SIZE = 128;

// Batch already normalized and redacted records. Only file configuration is
// sent to the worker (connector credentials and callbacks stay in this thread).
export class ThreadedFileSink implements BlypPrimarySink {
  readonly isAsync = true;
  readonly isReady = true;
  private readonly worker: Worker;
  private readonly pending = new Map<number, { done: Promise<void>; resolve: () => void }>();
  private readonly batch: LogRecord[] = [];
  private queued = 0;
  private nextId = 0;
  private closed = false;
  private terminal?: Error;
  private failure?: Error;
  private reported?: Error;

  constructor(config: BlypConfig) {
    const filename = typeof __filename === 'string' && path.isAbsolute(__filename)
      ? __filename : fileURLToPath(import.meta.url);
    const entry = filename.endsWith('.ts') ? '../file-worker.ts' : 'file-worker.js';
    // Resolve paths and validate the worker ID on the calling thread.
    const file = resolveFileLoggerConfig(config);
    this.worker = new Worker(path.resolve(path.dirname(filename), entry), {
      workerData: {
        file: {
          dir: file.dir, archiveDir: file.archiveDir, persistent: file.persistent,
          maxPendingBytes: file.maxPendingBytes,
          rotation: {
            enabled: file.rotationEnabled, maxSizeBytes: file.maxSizeBytes,
            maxArchives: file.maxArchives, compress: file.compress,
          },
        },
      },
    });
    this.worker.on('message', ({ id, error }: { id: number; error?: string }) => {
      if (error) this.fail(new Error(error));
      this.pending.get(id)?.resolve();
      this.pending.delete(id);
      if (!this.pending.size) this.worker.unref();
    });
    this.worker.on('error', error => this.stop(error instanceof Error ? error : new Error(String(error))));
    this.worker.on('exit', code => {
      if (!this.closed || this.pending.size) this.stop(new Error('File worker exited with code ' + code));
    });
    this.worker.unref();
  }

  private fail(error: Error) {
    if (this.failure === this.reported) console.warn('[Blyp] File worker:', error.message);
    this.failure = error;
  }

  private stop(error: Error) {
    if (this.terminal) return;
    this.terminal = error;
    this.fail(error);
    for (const task of this.pending.values()) task.resolve();
    this.pending.clear();
    this.worker.unref();
  }

  write(record: LogRecord) {
    if (this.closed || this.terminal) return;
    if (this.queued >= MAX_IN_FLIGHT) {
      if (this.failure === this.reported) this.fail(new Error('File worker queue full, dropping new records'));
      return;
    }
    this.queued++;
    this.batch.push(record);
    if (this.batch.length === 1) setImmediate(() => this.send());
    if (this.batch.length === BATCH_SIZE) this.send();
  }

  private send(close = false) {
    if (this.terminal || (!close && !this.batch.length)) return;
    const id = this.nextId++;
    const count = this.batch.length;
    let resolve!: () => void;
    const done = new Promise<void>(complete => {
      resolve = () => {
        this.queued -= count;
        complete();
      };
    });
    this.pending.set(id, { done, resolve });
    this.worker.ref();
    try {
      this.worker.postMessage({ id, records: this.batch, close });
    } catch (error) {
      this.stop(error as Error);
    } finally {
      this.batch.length = 0;
    }
  }

  async flush() {
    const reported = this.reported;
    this.send();
    await Promise.all(Array.from(this.pending.values(), task => task.done));
    if (this.terminal) throw this.terminal;
    if (this.failure && this.failure !== reported) {
      this.reported = this.failure;
      throw this.failure;
    }
  }

  async shutdown() {
    this.closed = true;
    try {
      this.send(true);
      await this.flush();
    } finally {
      await this.worker.terminate();
    }
  }
}
