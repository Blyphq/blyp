import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import path from 'path';
import type { BlypConfig } from './config';
import type {
  FileLoggerDependencies,
  LogRecord,
  ResolvedFileLoggerConfig,
  StreamState,
} from '../types/core/file-logger';

export type { LogRecord } from '../types/core/file-logger';

const MAX_BATCH_BYTES = 256 * 1024;
const STALE_LOCK_MS = 30_000;

async function gzipFile(input: string, output: string): Promise<void> {
  await pipeline(createReadStream(input), createGzip(), createWriteStream(output, { flags: 'wx' }));
}

function warnWithConsole(message: string, error?: unknown): void {
  console.warn(`[Blyp] Warning: ${message}`, error);
}

async function statIfPresent(file: string) {
  try {
    return await fs.stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Remove only the exact marker of a dead local process. A stalled live
// process, a reused PID or a permission error must never permit a takeover.
async function reclaimAbandonedLock(lock: string): Promise<void> {
  try {
    const owners = await fs.readdir(lock);
    for (const owner of owners) {
      const match = /^([1-9]\d*)-[a-zA-Z0-9]+$/.exec(owner);
      if (!match) throw new Error('Unexpected entry in log lock: ' + lock);
      try {
        process.kill(Number(match[1]), 0);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
      }
      await fs.rmdir(path.join(lock, owner));
    }
    await fs.rmdir(lock);
  } catch (error) {
    // A competing reclaimer or a new owner may already have won.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

// Prepare a nonempty directory before the atomic rename. A competing rename
// cannot replace a nonempty lock. Compression runs after the lock is released.
async function withStreamLock(stream: StreamState, work: () => Promise<void>): Promise<void> {
  const lock = stream.activePath + '.lock';
  let ticket: string;
  try {
    ticket = await fs.mkdtemp(lock + '-');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await fs.mkdir(path.dirname(lock), { recursive: true });
    ticket = await fs.mkdtemp(lock + '-');
  }
  const marker = process.pid + '-' + ticket.slice(lock.length + 1);
  try {
    await fs.mkdir(path.join(ticket, marker));
    while (true) {
      try {
        await fs.rename(ticket, lock);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && !(process.platform === 'win32' && code === 'EPERM')) throw error;
        const stat = await statIfPresent(lock);
        if (!stat) continue;
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) await reclaimAbandonedLock(lock);
        await new Promise(resolve => setTimeout(resolve, 2 + Math.random() * 5));
      }
    }
    try {
      return await work();
    } finally {
      await fs.rename(lock, ticket);
    }
  } finally {
    await fs.rmdir(path.join(ticket, marker)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await fs.rmdir(ticket);
  }
}

function createStream(dir: string, archivePrefix: string): StreamState {
  return {
    activePath: path.join(dir, `${archivePrefix}.ndjson`),
    archivePrefix,
    pendingBytes: 0,
    tail: Promise.resolve(),
  };
}

function formatArchiveTimestamp(timestamp: Date): string {
  const year = timestamp.getUTCFullYear();
  const month = String(timestamp.getUTCMonth() + 1).padStart(2, '0');
  const day = String(timestamp.getUTCDate()).padStart(2, '0');
  const hours = String(timestamp.getUTCHours()).padStart(2, '0');
  const minutes = String(timestamp.getUTCMinutes()).padStart(2, '0');
  const seconds = String(timestamp.getUTCSeconds()).padStart(2, '0');
  return `${year}${month}${day}T${hours}${minutes}${seconds}Z`;
}

async function nextArchivePath(dir: string, prefix: string): Promise<string> {
  const base = `${prefix}.${formatArchiveTimestamp(new Date())}`;
  // Names are reserved under the stream lock. Never reuse a pruned suffix
  // while rotations in the same second are still present or compressing.
  let next = 0;
  for (const name of await fs.readdir(dir)) {
    if (!name.startsWith(base)) continue;
    const match = /^(?:-(\d+))?\.ndjson(?:\.gz(?:\.tmp)?|\.pending)?$/.exec(name.slice(base.length));
    if (match) next = Math.max(next, Number(match[1] ?? 0) + 1);
  }
  return path.join(dir, base + (next ? '-' + next : '') + '.ndjson');
}

async function pruneArchives(dir: string, prefix: string, maxArchives: number): Promise<void> {
  // Match the exact stream so pruning "log" cannot remove "log.error" archives.
  const archivePattern = /^\d{8}T\d{6}Z(-\d+)?\.ndjson(\.gz)?$/;
  const names = (await fs.readdir(dir)).filter(name =>
    name.startsWith(prefix + '.') && archivePattern.test(name.slice(prefix.length + 1))
  );
  if (names.length <= maxArchives) return;

  // gzip completion can be out of order. Compare UTC rotation times and
  // numeric suffixes, ignoring the compression extension.
  const stem = (name: string) => name.slice(prefix.length + 1, name.indexOf('.ndjson'));
  names.sort((a, b) => stem(a).localeCompare(stem(b), 'en', { numeric: true }));
  for (const name of names.slice(0, names.length - maxArchives)) {
    await fs.unlink(path.join(dir, name));
  }
}

function createSafeReplacer() {
  const seen = new WeakSet<object>();

  return (_key: string, value: unknown) => {
    if (typeof value === 'function') {
      return `[Function: ${value.name || 'anonymous'}]`;
    }

    if (value === undefined) {
      return '[undefined]';
    }

    if (typeof value === 'symbol' || typeof value === 'bigint') {
      return value.toString();
    }

    if (value !== null && typeof value === 'object') {
      if (seen.has(value)) {
        return '[Circular]';
      }

      seen.add(value);
    }

    return value;
  };
}

export function serializeLogRecord(record: LogRecord): string {
  return JSON.stringify(record, createSafeReplacer());
}

export function resolveFileLoggerConfig(config: BlypConfig): ResolvedFileLoggerConfig {
  const fileConfig = config.file;
  const id = fileConfig?.workerId;
  if (id && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new Error('file.workerId must contain 1–64 letters, digits, underscores or hyphens');
  }
  const partition = id ? 'worker-' + id : '';
  const dir = path.resolve(fileConfig?.dir || config.logDir || 'logs', partition);
  const archiveDir = fileConfig?.archiveDir
    ? path.resolve(fileConfig.archiveDir, partition)
    : path.join(dir, 'archive');
  const rotation = fileConfig?.rotation;
  const limit = fileConfig?.maxPendingBytes ?? 16 * 1024 * 1024;

  return {
    enabled: fileConfig?.enabled ?? true,
    dir,
    archiveDir,
    maxPendingBytes: Number.isFinite(limit) && limit >= 0 ? limit : 16 * 1024 * 1024,
    persistent: fileConfig?.persistent ?? false,
    rotationEnabled: rotation?.enabled ?? true,
    maxSizeBytes: rotation?.maxSizeBytes ?? 10 * 1024 * 1024,
    maxArchives: Math.max(0, rotation?.maxArchives ?? 5),
    compress: (rotation?.compress ?? true) && rotation?.maxArchives !== 0,
  };
}

async function closeStream(stream: StreamState): Promise<void> {
  const handle = stream.handle;
  stream.handle = undefined;
  stream.identity = undefined;
  await handle?.close();
}

export class RotatingFileLogger {
  private readonly config: ResolvedFileLoggerConfig;
  private readonly gzip: typeof gzipFile;
  private readonly warn: (message: string, error?: unknown) => void;
  private readonly combined: StreamState;
  private readonly error: StreamState;
  private closed = false;
  private failure?: Error;
  private reportedFailure?: Error;

  constructor(config: BlypConfig, dependencies: FileLoggerDependencies = {}) {
    this.config = resolveFileLoggerConfig(config);
    this.gzip = dependencies.gzip ?? gzipFile;
    this.warn = dependencies.warn ?? warnWithConsole;
    this.combined = createStream(this.config.dir, 'log');
    this.error = createStream(this.config.dir, 'log.error');
  }

  write(record: LogRecord): void {
    if (!this.config.enabled || this.closed) return;

    const line = `${serializeLogRecord(record)}\n`;
    const bytes = Buffer.byteLength(line);
    this.enqueue(this.combined, line, bytes);
    if (record.level === 'error' || record.level === 'critical') {
      this.enqueue(this.error, line, bytes);
    }
  }

  async flush(): Promise<void> {
    // Each waiter must see failures since its own starting point, even if
    // another concurrent flush finishes first.
    const reported = this.reportedFailure;
    await Promise.all([this.combined, this.error].map(async stream => {
      await stream.tail;
      await stream.archiveTask;
    }));
    if (this.failure && this.failure !== reported) {
      this.reportedFailure = this.failure;
      throw this.failure;
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    try {
      await this.flush();
    } finally {
      await Promise.all([closeStream(this.combined), closeStream(this.error)]);
    }
  }

  private enqueue(stream: StreamState, line: string, bytes: number): void {
    if (stream.pendingBytes + bytes > this.config.maxPendingBytes) {
      if (this.failure === this.reportedFailure) {
        this.failure = new Error(`File queue full for ${stream.archivePrefix}, dropping new records`);
        this.warn(this.failure.message);
      }
      return;
    }

    stream.pendingBytes += bytes;
    if (!stream.batch || stream.batch.bytes + bytes > MAX_BATCH_BYTES) {
      const batch = { lines: [] as string[], bytes: 0 };
      stream.batch = batch;
      // One pending batch can collect many calls while the previous one drains.
      stream.tail = stream.tail.then(async () => {
        if (stream.batch === batch) stream.batch = undefined;
        try {
          await this.append(stream, batch.lines);
        } catch (error) {
          this.failure = error instanceof Error ? error : new Error(String(error));
          this.warn(`Failed writing logs for ${stream.archivePrefix}`, error);
        } finally {
          stream.pendingBytes -= batch.bytes;
        }
      });
    }
    stream.batch.lines.push(line);
    stream.batch.bytes += bytes;
  }

  private async append(stream: StreamState, lines: string[]): Promise<void> {
    const { archiveDir, rotationEnabled, maxSizeBytes, compress } = this.config;
    let offset = 0;
    while (offset < lines.length) {
      let archive: string | undefined;
      try {
        await withStreamLock(stream, async () => {
          // Another worker may have appended or rotated since our last batch.
          const active = rotationEnabled || stream.handle ? await statIfPresent(stream.activePath) : undefined;
          if (stream.handle && (!active || active.ino !== stream.identity?.ino || active.dev !== stream.identity.dev)) {
            await closeStream(stream);
          }
          let size = active?.size ?? 0;
          if (rotationEnabled && size && size + Buffer.byteLength(lines[offset]!) > maxSizeBytes) {
            if (stream.handle) await closeStream(stream);
            await fs.mkdir(archiveDir, { recursive: true });
            const target = await nextArchivePath(archiveDir, stream.archivePrefix);
            await fs.rename(stream.activePath, compress ? target + '.pending' : target);
            archive = target;
            size = 0;
          }
          const start = offset;
          while (offset < lines.length) {
            const bytes = Buffer.byteLength(lines[offset]!);
            if (rotationEnabled && size && size + bytes > maxSizeBytes) break;
            size += bytes;
            offset++;
          }
          const chunk = lines.slice(start, offset).join('');
          if (!this.config.persistent) {
            await fs.appendFile(stream.activePath, chunk);
            return;
          }
          // Validate the pathname under the same lock as the write. Another
          // process can have rotated the file since the previous batch.
          if (!stream.handle) {
            stream.handle = await fs.open(stream.activePath, 'a');
            stream.identity = active && !archive ? active : await stream.handle.stat();
          }
          await stream.handle.appendFile(chunk);
        });
      } finally {
        if (archive) {
          // Overlap compression with appends, but never build an unbounded
          // queue of pending files when compression falls behind.
          await stream.archiveTask;
          stream.archiveTask = this.finishArchive(stream, archive).catch(error => {
            this.failure = error instanceof Error ? error : new Error(String(error));
            this.warn(`Failed to finish archive ${archive}`, error);
          });
        }
      }
    }
  }

  private async compressArchive(archive: string): Promise<void> {
    const pending = archive + '.pending';
    const temporary = archive + '.gz.tmp';
    try {
      await this.gzip(pending, temporary);
      await fs.rename(temporary, archive + '.gz');
    } catch (error) {
      this.warn(`Failed to gzip archive ${archive}`, error);
      await fs.rename(pending, archive);
      await fs.rm(temporary, { force: true });
      return;
    }
    await fs.unlink(pending);
  }

  private async finishArchive(stream: StreamState, archive: string): Promise<void> {
    const { archiveDir, maxArchives, compress } = this.config;
    if (compress) await this.compressArchive(archive);
    try {
      await withStreamLock(stream, () => pruneArchives(archiveDir, stream.archivePrefix, maxArchives));
    } catch (error) {
      this.warn(`Failed to prune archives for ${stream.archivePrefix}`, error);
    }
  }
}

export function createFileLogger(config: BlypConfig): RotatingFileLogger {
  return new RotatingFileLogger(config);
}
