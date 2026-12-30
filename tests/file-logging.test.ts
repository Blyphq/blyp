import fs from 'fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createStructuredLog } from '../src';
import { resolveConfig, resetConfigCache } from '../src/core/config';
import { resolveFileLoggerConfig, RotatingFileLogger, type LogRecord } from '../src/core/file-logger';
import { readLogFile, formatLogRecord } from '../src/core/log-reader';
import { createBaseLogger } from '../src/core/logger';
import {
  configureDefaultStandaloneLogger,
  createStandaloneLogger,
} from '../src/frameworks/standalone';
import { makeTempDir, readJsonLines } from './helpers/fs';

describe('Structured File Logging', () => {
  let originalCwd: string;
  let tempDir: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = makeTempDir('blyp-file-');
    resetConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    resetConfigCache();
  });

  it('defers file writes and drains both streams on shutdown', async () => {
    const logger = createStandaloneLogger({ pretty: false, logDir: tempDir });
    logger.info('first');
    logger.critical('second');
    const combined = path.join(tempDir, 'log.ndjson');
    expect(readJsonLines(combined)).toHaveLength(0);
    await logger.shutdown();
    expect(readJsonLines(combined).map(row => row.message)).toEqual(['first', 'second']);
    expect(readJsonLines(path.join(tempDir, 'log.error.ndjson'))[0]?.message).toBe('second');
  });

  it('reports a failed batch through flush and accepts later writes', async () => {
    const dir = path.join(tempDir, 'blocked');
    fs.writeFileSync(dir, 'not a directory');
    const warnings: string[] = [];
    const backend = new RotatingFileLogger(resolveConfig({ logDir: dir }), {
      warn: message => warnings.push(message),
    });
    const record = { timestamp: new Date().toISOString(), level: 'info', message: 'log' };
    backend.write(record);
    const results = await Promise.allSettled([backend.flush(), backend.flush()]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(warnings).toHaveLength(1);
    fs.unlinkSync(dir);
    backend.write(record);
    await backend.flush();
    expect(readJsonLines(path.join(dir, 'log.ndjson'))).toEqual([record]);
  });

  it('bounds the queue, warns on overflow and recovers after flushing', async () => {
    const warnings: string[] = [];
    const backend = new RotatingFileLogger(resolveConfig({
      logDir: tempDir,
      file: { maxPendingBytes: 120 },
    }), { warn: message => warnings.push(message) });
    const record = { timestamp: new Date().toISOString(), level: 'info', message: 'first' };
    backend.write(record);
    backend.write({ ...record, message: 'dropped' });
    backend.write({ ...record, message: 'dropped again' });
    const results = await Promise.allSettled([backend.flush(), backend.flush()]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason.message).toContain('queue full');
    }
    expect(warnings).toHaveLength(1);
    backend.write({ ...record, message: 'last' });
    await backend.flush();
    expect(readJsonLines(path.join(tempDir, 'log.ndjson')).map(row => row.message)).toEqual(['first', 'last']);
  });

  it('keeps a finite queue limit and preserves a zero-byte limit', () => {
    for (const maxPendingBytes of [NaN, Infinity, -1]) {
      const resolved = resolveFileLoggerConfig(resolveConfig({ file: { maxPendingBytes } }));
      expect(resolved.maxPendingBytes).toBe(16 * 1024 * 1024);
    }
    expect(resolveFileLoggerConfig(resolveConfig({ file: { maxPendingBytes: 0 } })).maxPendingBytes).toBe(0);
  });

  it('leaves a slow live writer in control even after the stale interval', async () => {
    const lock = path.join(tempDir, 'log.ndjson.lock');
    const token = path.join(lock, process.pid + '-abcdef');
    fs.mkdirSync(token, { recursive: true });
    fs.utimesSync(lock, 0, 0);
    const logger = createStandaloneLogger({ pretty: false, logDir: tempDir });
    logger.info('waiting');
    const result = await logger.flush({ timeoutMs: 50 });
    fs.rmdirSync(token);
    fs.rmdirSync(lock);
    const shutdown = await logger.shutdown();
    expect(result?.status).toBe('timed_out');
    expect(shutdown?.status).toBe('delivered');
    expect(readJsonLines(path.join(tempDir, 'log.ndjson'))).toHaveLength(1);
  });

  it('releases the shared file while gzip is in progress', async () => {
    const config = resolveConfig({ logDir: tempDir, file: { rotation: { maxSizeBytes: 400 } } });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = new RotatingFileLogger(config, {
      gzip: async () => {
        started.resolve();
        await resume.promise;
        throw new Error('keep plain archive');
      },
      warn: () => {},
    });
    const second = new RotatingFileLogger(config);
    const record = { timestamp: new Date().toISOString(), level: 'info', message: 'first' };
    fs.writeFileSync(path.join(tempDir, 'log.ndjson'), 'a'.repeat(400));
    first.write(record);
    await started.promise;
    let flushed = false;
    const flush = first.flush().then(() => { flushed = true; });
    try {
      second.write({ ...record, message: 'second' });
      await second.flush();
      expect(readJsonLines(path.join(tempDir, 'log.ndjson')).map(row => row.message)).toEqual(['first', 'second']);
      first.write({ ...record, message: 'third' });
      const file = path.join(tempDir, 'log.ndjson');
      // Keep compression paused and wait only for the third append.
      const deadline = performance.now() + 4000;
      while (readJsonLines(file).length < 3) {
        if (performance.now() >= deadline) throw new Error('Third append stalled while compression was paused');
        await Bun.sleep(5);
      }
      expect(readJsonLines(file).map(row => row.message)).toEqual(['first', 'second', 'third']);
      expect(flushed).toBe(false);
    } finally {
      resume.resolve();
      await flush;
      await first.flush();
    }
    expect(flushed).toBe(true);
  });

  it('retains the newest rotation when another writer finishes an older gzip last', async () => {
    const config = resolveConfig({
      logDir: tempDir,
      file: { rotation: { maxSizeBytes: 120, maxArchives: 1 } },
    });
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const first = new RotatingFileLogger(config, {
      gzip: async (file, output) => {
        started.resolve();
        await resume.promise;
        fs.writeFileSync(output, gzipSync(fs.readFileSync(file)));
      },
    });
    const second = new RotatingFileLogger(config);
    const record = (message: string) => ({
      timestamp: new Date().toISOString(),
      level: 'info',
      message,
    });
    first.write(record('one'));
    first.write(record('two'));
    await started.promise;
    try {
      second.write(record('three'));
      await second.shutdown();
    } finally {
      resume.resolve();
      await first.shutdown();
    }
    const folder = path.join(tempDir, 'archive');
    const names = fs.readdirSync(folder);
    expect(names).toHaveLength(1);
    expect(
      JSON.parse(gunzipSync(fs.readFileSync(path.join(folder, names[0]!))).toString()).message,
    ).toBe('two');
  });

  it('keeps every record when five Bun processes rotate the same file', async () => {
    const script = `
      import { RotatingFileLogger } from './src/core/file-logger';
      const logger = new RotatingFileLogger({
        logDir: process.env.LOG_DIR,
        file: { rotation: { maxSizeBytes: 450, maxArchives: 100 } },
      });
      for (let i = 0; i < 30; i++) {
        logger.write({ timestamp: new Date().toISOString(), level: 'info', message: process.env.WORKER_ID + '-' + i });
      }
      await logger.flush();
    `;
    const abandonedLock = path.join(tempDir, 'log.ndjson.lock');
    fs.mkdirSync(abandonedLock);
    fs.mkdirSync(path.join(abandonedLock, '2147483647-abcdef'));
    fs.utimesSync(abandonedLock, 0, 0);
    const workers = Array.from({ length: 5 }, (_, id) => Bun.spawn([process.execPath, '-e', script], {
      cwd: path.resolve(import.meta.dir, '..'),
      env: { ...process.env, LOG_DIR: tempDir, WORKER_ID: String(id) },
      stderr: 'inherit',
    }));
    expect(await Promise.all(workers.map(worker => worker.exited))).toEqual([0, 0, 0, 0, 0]);

    expect(fs.existsSync(abandonedLock)).toBe(false);
    const archive = path.join(tempDir, 'archive');
    const files = fs.readdirSync(archive);
    expect(files.length).toBeGreaterThan(1);
    const messages = files.flatMap(file => {
      expect(file).toEndWith('.ndjson.gz');
      const content = gunzipSync(fs.readFileSync(path.join(archive, file))).toString();
      return content.trim().split('\n').map(line => JSON.parse(line).message);
    });
    messages.push(...readJsonLines(path.join(tempDir, 'log.ndjson')).map(row => row.message));
    const expected = workers.flatMap((_, id) => Array.from({ length: 30 }, (_, i) => `${id}-${i}`));
    expect(messages.sort()).toEqual(expected.sort());
  });

  it('writes standalone logs to configured NDJSON files', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 1024,
          maxArchives: 5,
          compress: true,
        },
      },
    });

    logger.info('hello');
    logger.error('boom');

    await logger.flush();
    const combinedRecords = readJsonLines(path.join(tempDir, 'log.ndjson'));
    const errorRecords = readJsonLines(path.join(tempDir, 'log.error.ndjson'));

    expect(combinedRecords).toHaveLength(2);
    expect(errorRecords).toHaveLength(1);
    expect(combinedRecords[0]?.message).toBe('hello');
    expect(errorRecords[0]?.level).toBe('error');
  });

  it('stores object logs as structured message plus data', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
    });
    const payload = { user: 'ada', nested: { admin: true } };

    logger.info(payload);

    await logger.flush();
    const [record] = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(typeof record?.message).toBe('string');
    expect(record?.message).toContain('"user": "ada"');
    expect(record?.data).toEqual(payload);
  });

  it('writes structured batch logs as flat top-level records', async () => {
    const logger = configureDefaultStandaloneLogger({
      pretty: false,
      logDir: tempDir,
    });

    const structured = createStructuredLog<{
      userId: string;
    }>('checkout', {
      userId: 'user-1',
    });
    structured.set({ cartItems: 3 });
    structured.info('user logged in');
    structured.emit({ status: 200 });

    await logger.flush();
    const [record] = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(record?.groupId).toBe('checkout');
    expect(record?.status).toBe(200);
    expect(record?.userId).toBe('user-1');
    expect(record?.cartItems).toBe(3);
    expect(Array.isArray(record?.events)).toBe(true);
    expect((record?.events as Array<Record<string, unknown>>)?.[0]?.message).toBe('user logged in');
    expect(record?.data).toBeUndefined();
  });

  it('redacts nested keys, wildcard paths, and sensitive patterns before writing', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      redact: {
        paths: ['payment.**.raw'],
      },
    });

    logger.info('auth Bearer sk-123456789012345678901234 happened', {
      user: {
        password: 'hunter2',
      },
      payment: {
        nested: {
          raw: '4111 1111 1111 1111',
        },
      },
      token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature',
    });

    await logger.flush();
    const [record] = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(record?.message).toContain('[REDACTED:bearer]');
    expect((record?.data as Record<string, any>)?.user?.password).toBe('[REDACTED]');
    expect((record?.data as Record<string, any>)?.payment?.nested?.raw).toBe('[REDACTED]');
    expect((record?.data as Record<string, any>)?.token).toBe('[REDACTED]');
  });

  it('redacts structured log fields and event payloads before emit', async () => {
    const logger = configureDefaultStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      redact: {
        paths: ['user.profile.secretNote'],
      },
    });

    createStructuredLog('checkout', {
      api_key: 'sk-123456789012345678901234',
    })
      .set({
        user: {
          profile: {
            secretNote: '4111 1111 1111 1111',
          },
        },
      })
      .info('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature', {
        credit_card: '4111 1111 1111 1111',
      })
      .emit({ status: 200 });

    await logger.flush();
    const [record] = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(record?.api_key).toBe('[REDACTED]');
    expect((record?.user as Record<string, any>)?.profile?.secretNote).toBe('[REDACTED]');
    expect((record?.events as Array<Record<string, unknown>>)?.[0]?.message).toBe(
      'jwt [REDACTED:jwt]'
    );
    expect(((record?.events as Array<Record<string, unknown>>)?.[0]?.data as Record<string, unknown>)?.credit_card).toBe('[REDACTED]');
  });

  it('rotates combined logs by size and compresses archives', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 220,
          maxArchives: 5,
          compress: true,
        },
      },
    });

    for (let index = 0; index < 8; index += 1) {
      logger.info(`message-${index}-${'x'.repeat(40)}`);
    }

    await logger.flush();
    const archiveDir = path.join(tempDir, 'archive');
    const archives = fs
      .readdirSync(archiveDir)
      .filter((name) => name.startsWith('log.') && name.endsWith('.ndjson.gz'));

    expect(archives).toHaveLength(5);
    expect(archives[0]).toMatch(/^log\.\d{8}T\d{6}Z(?:-\d+)?\.ndjson\.gz$/);
  });

  it('keeps rotated archives uncompressed when compress is disabled', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 220,
          maxArchives: 5,
          compress: false,
        },
      },
    });

    for (let index = 0; index < 8; index += 1) {
      logger.info(`plain-archive-${index}-${'n'.repeat(40)}`);
    }

    await logger.flush();
    const archiveDir = path.join(tempDir, 'archive');
    const plainArchives = fs
      .readdirSync(archiveDir)
      .filter((name) => name.startsWith('log.') && name.endsWith('.ndjson'));
    const compressedArchives = fs
      .readdirSync(archiveDir)
      .filter((name) => name.startsWith('log.') && name.endsWith('.ndjson.gz'));

    expect(plainArchives.length).toBeGreaterThan(0);
    expect(compressedArchives).toHaveLength(0);
  });

  it('rotates the error stream independently', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 260,
          maxArchives: 5,
          compress: true,
        },
      },
    });

    for (let index = 0; index < 6; index += 1) {
      logger.info(`info-only-${index}-${'y'.repeat(30)}`);
    }

    await logger.flush();
    const archiveDir = path.join(tempDir, 'archive');
    const errorArchivesBefore = fs
      .readdirSync(archiveDir)
      .filter((name) => name.startsWith('log.error.'));

    expect(errorArchivesBefore).toHaveLength(0);

    for (let index = 0; index < 6; index += 1) {
      logger.error(`error-only-${index}-${'z'.repeat(30)}`);
    }

    await logger.flush();
    const errorArchivesAfter = fs
      .readdirSync(archiveDir)
      .filter((name) => name.startsWith('log.error.') && name.endsWith('.ndjson.gz'));

    expect(errorArchivesAfter.length).toBeGreaterThan(0);
  });

  it('rotates oversized active files on startup before appending', async () => {
    fs.mkdirSync(path.join(tempDir, 'archive'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'log.ndjson'), `${'a'.repeat(600)}\n`);

    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 256,
          maxArchives: 5,
          compress: true,
        },
      },
    });

    logger.info('fresh-line');

    await logger.flush();
    const archives = fs
      .readdirSync(path.join(tempDir, 'archive'))
      .filter((name) => name.startsWith('log.') && name.endsWith('.ndjson.gz'));
    const activeContent = fs.readFileSync(path.join(tempDir, 'log.ndjson'), 'utf8');

    expect(archives.length).toBeGreaterThan(0);
    expect(activeContent).toContain('fresh-line');
  });

  it('prunes archives when maxArchives is zero', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 200,
          maxArchives: 0,
          compress: true,
        },
      },
    });

    for (let index = 0; index < 10; index += 1) {
      logger.info(`prune-${index}-${'q'.repeat(40)}`);
    }

    await logger.flush();
    expect(fs.readdirSync(path.join(tempDir, 'archive'))).toHaveLength(0);
  });

  it('keeps uncompressed archives when gzip fails and continues logging', async () => {
    const backend = new RotatingFileLogger(
      resolveConfig({
        pretty: false,
        logDir: tempDir,
        file: {
          rotation: {
            maxSizeBytes: 220,
            maxArchives: 5,
            compress: true,
          },
        },
      }),
      {
        gzip: () => {
          throw new Error('gzip failed');
        },
        warn: () => {},
      }
    );

    const record: LogRecord = {
      timestamp: new Date().toISOString(),
      level: 'info',
      message: `payload-${'r'.repeat(60)}`,
    };

    backend.write(record);
    backend.write(record);
    backend.write({ ...record, message: 'after-rotate' });

    await backend.flush();
    const archives = fs
      .readdirSync(path.join(tempDir, 'archive'))
      .filter((name) => name.startsWith('log.') && name.endsWith('.ndjson'));
    const activeContent = fs.readFileSync(path.join(tempDir, 'log.ndjson'), 'utf8');

    expect(archives.length).toBeGreaterThan(0);
    expect(activeContent).toContain('after-rotate');
  });

  it('reads active and gzipped archives in pretty and json modes', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
      file: {
        rotation: {
          maxSizeBytes: 210,
          maxArchives: 5,
          compress: true,
        },
      },
    });

    for (let index = 0; index < 8; index += 1) {
      logger.info(`reader-${index}-${'m'.repeat(35)}`);
    }

    await logger.flush();
    const archiveName = fs
      .readdirSync(path.join(tempDir, 'archive'))
      .find((name) => name.startsWith('log.') && name.endsWith('.ndjson.gz'));

    expect(archiveName).toBeDefined();

    const prettyOutput = await readLogFile(path.join(tempDir, 'archive', archiveName!));
    const jsonOutput = await readLogFile(path.join(tempDir, 'archive', archiveName!), {
      format: 'json',
      limit: 1,
    });

    expect(typeof prettyOutput).toBe('string');
    expect(prettyOutput).toContain('INFO');
    expect(Array.isArray(jsonOutput)).toBe(true);
    expect((jsonOutput as LogRecord[])[0]?.level).toBe('info');
  });

  it('preserves malformed lines instead of throwing in the reader', async () => {
    const filePath = path.join(tempDir, 'bad.ndjson');
    fs.writeFileSync(filePath, '{"level":"info","message":"ok"}\nnot-json\n');

    const prettyOutput = await readLogFile(filePath);
    const jsonOutput = await readLogFile(filePath, { format: 'json' });

    expect(prettyOutput).toContain('not-json');
    expect((jsonOutput as LogRecord[])[1]?.message).toBe('not-json');
  });

  it('formats records into readable lines', () => {
    const line = formatLogRecord({
      timestamp: '2026-03-09T10:15:30.000Z',
      level: 'info',
      message: 'hello',
      caller: 'app.ts:4',
    });

    expect(line).toBe('[2026-03-09T10:15:30.000Z] INFO hello (app.ts:4)');
  });

  it('records child logger bindings in file output', async () => {
    const logger = createStandaloneLogger({
      pretty: false,
      logDir: tempDir,
    }).child({ requestId: 'req-1' });

    logger.info('child-message');

    await logger.flush();
    const [record] = readJsonLines(path.join(tempDir, 'log.ndjson'));
    expect(record?.bindings).toEqual({ requestId: 'req-1' });
  });

  it('prints a compact console summary for client-ingested logs while preserving full file payloads', () => {
    const originalWrite = process.stdout.write.bind(process.stdout);
    const chunks: string[] = [];

    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const logger = createBaseLogger({
        pretty: false,
        level: 'info',
        file: {
          enabled: false,
        },
      });

      logger.info('[client] count is', {
        type: 'client_log',
        source: 'client',
        message: 'count is',
        data: { count: 12 },
        page: {
          pathname: '/',
          url: 'http://localhost:5173/',
        },
        metadata: {
          app: 'dashboard',
        },
        browser: {
          userAgent: 'Mozilla/5.0',
        },
        session: {
          pageId: 'page-id',
          sessionId: 'session-id',
        },
        delivery: {
          hostname: 'localhost',
          protocol: 'http',
        },
      });
    } finally {
      process.stdout.write = originalWrite;
    }

    const output = chunks.join('').trim();
    expect(output).toContain('"data":{"count":12}');
    expect(output).toContain('"page":"/"');
    expect(output).toContain('"metadata":{"app":"dashboard"}');
    expect(output).not.toContain('"browser"');
    expect(output).not.toContain('"session"');
    expect(output).not.toContain('"delivery"');
  });
});
