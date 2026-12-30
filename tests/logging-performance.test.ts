import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createStandaloneLogger } from '../src/frameworks/standalone';
import { createElysiaLogger } from '../src/frameworks/elysia';
import { makeTempDir, readJsonLines } from './helpers/fs';

describe('optional logging optimizations', () => {
  let dir: string;
  beforeEach(() => { dir = makeTempDir('blyp-perf-'); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const worker of [false, true]) {
    it(`preserves records across isolated rotation, redaction and shutdown (thread=${worker})`, async () => {
      const logger = createStandaloneLogger({
        pretty: false, level: 'silent', logDir: dir,
        file: { worker, workerId: 'one', persistent: true, rotation: { maxSizeBytes: 420, maxArchives: 100 } },
      });
      for (let i = 0; i < 24; i++) logger.error('event-' + i, { password: 'hidden', n: BigInt(i) });
      const results = await Promise.all([logger.flush(), logger.flush()]);
      for (const result of results) expect(result?.status).toBe('delivered');
      logger.child({ id: 1 }).critical('event-24');
      expect((await logger.shutdown())?.status).toBe('delivered');
      const base = path.join(dir, 'worker-one');
      const archive = path.join(base, 'archive');
      expect(fs.existsSync(path.join(dir, 'log.ndjson'))).toBe(false);
      for (const prefix of ['log', 'log.error']) {
        const files = fs.readdirSync(archive).filter(name => name.startsWith('log.error.') === (prefix === 'log.error'));
        expect(files.length).toBeGreaterThan(0);
        const rows = files.flatMap(name => gunzipSync(fs.readFileSync(path.join(archive, name)))
          .toString().trim().split('\n').map(line => JSON.parse(line)));
        rows.push(...readJsonLines(path.join(base, prefix + '.ndjson')));
        expect(rows.map(row => row.message).sort()).toEqual(Array.from({ length: 25 }, (_, i) => 'event-' + i).sort());
        expect(rows.find(row => row.message === 'event-0').data).toEqual({ password: '[REDACTED]', n: '0' });
      }
    });
  }

  it('reports a dropped threaded write to both flush callers and continues', async () => {
    const log = createStandaloneLogger({
      pretty: false, level: 'silent', logDir: dir, file: { worker: true, maxPendingBytes: 1024 },
    });
    log.info('x'.repeat(2048));
    const results = await Promise.all([log.flush(), log.flush()]);
    for (const result of results) expect(result?.status).toBe('failed');
    log.info('recovered');
    expect((await log.shutdown())?.status).toBe('delivered');
    expect(readJsonLines(path.join(dir, 'log.ndjson')).map(row => row.message)).toEqual(['recovered']);
  });

  it('reuses the replacement handle across batches after rotation', async () => {
    const file = path.join(dir, 'log.ndjson');
    fs.writeFileSync(file, 'x'.repeat(2048));
    const log = createStandaloneLogger({
      pretty: false, level: 'silent', logDir: dir,
      file: { persistent: true, rotation: { maxSizeBytes: 2048, compress: false } },
    });
    const open = spyOn(fs.promises, 'open');
    try {
      log.info('before');
      await log.flush();
      log.info('after');
      await log.flush();
      expect(open.mock.calls.filter(([target]) => target === file)).toHaveLength(1);
    } finally {
      open.mockRestore();
      await log.shutdown();
    }
    expect(readJsonLines(file).map(row => row.message)).toEqual(['before', 'after']);
  });

  it('reopens persistent handles when another writer replaces the active file', async () => {
    const log = createStandaloneLogger({ pretty: false, level: 'silent', logDir: dir, file: { persistent: true } });
    log.info('before');
    await log.flush();
    const file = path.join(dir, 'log.ndjson');
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, '');
    log.info('after');
    await log.shutdown();
    expect(readJsonLines(file).map(row => row.message)).toEqual(['after']);
    expect(readJsonLines(file + '.old').map(row => row.message)).toEqual(['before']);
  });

  it('rejects invalid worker IDs and sample rates', () => {
    for (const worker of [true, false]) {
      expect(() => createStandaloneLogger({ logDir: dir, file: { worker, workerId: '../unsafe' } })).toThrow();
    }
    for (const requestSampleRate of [-0.1, 2, NaN]) {
      expect(() => createElysiaLogger({ logDir: dir, requestSampleRate })).toThrow();
    }
  });

  it('can skip successful requests while keeping errors, redirects and explicit logs', async () => {
    const app = createElysiaLogger({ pretty: false, logDir: dir, requestSampleRate: 0 });
    app.get('/ok', ({ log }: { log: { info(s: string): void } }) => { log.info('explicit'); return 'ok'; });
    for (const code of [302, 404, 500]) {
      app.get('/' + code, ({ set }: { set: { status: number } }) => { set.status = code; return 'test'; });
    }
    for (const url of ['/ok', '/302', '/404', '/500']) await app.handle(new Request('http://localhost' + url));
    await new Promise<void>(resolve => setImmediate(resolve));
    await app.decorator.log.shutdown();
    const rows = readJsonLines(path.join(dir, 'log.ndjson'));
    expect(rows.some(row => row.message === 'explicit')).toBe(true);
    expect(rows.flatMap(row => row.data ? [(row.data as { statusCode: number }).statusCode] : []).sort()).toEqual([302, 404, 500]);
    expect(readJsonLines(path.join(dir, 'log.error.ndjson'))).toHaveLength(2);
  });
});
