import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { resetConfigCache, resolveConfig } from '../src/core/config';
import { createStandaloneLogger } from '../src/frameworks/standalone';
import { handleClientLogIngestion, resolveServerLogger } from '../src/frameworks/shared';
import { resetHTTPTestHooks, setHTTPTestHooks } from '../src/connectors/http/sender';
import { resetOTLPTestHooks, setOTLPTestHooks } from '../src/connectors/otlp/sender';
import { createClientPayload } from './helpers/client-payload';

describe('Storageless ingestion', () => {
  let originalCwd: string;
  let tempDir: string;
  const connectors = {
    http: [{ name: 'logs', enabled: true, endpoint: 'https://logs.example.test/ingest' }],
  };

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blyp-storageless-'));
    process.chdir(tempDir);
    resetConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    resetConfigCache();
    resetHTTPTestHooks();
    resetOTLPTestHooks();
  });

  it('requires a ready connector before initializing and leaves no files', () => {
    for (const http of [[], [{ name: 'disabled', enabled: false, endpoint: 'https://logs.example.test' }],
      [{ name: 'invalid', enabled: true, endpoint: 'not-a-url' }]]) {
      expect(() => createStandaloneLogger({ destination: 'none', connectors: { http } }))
        .toThrow('requires at least one enabled connector');
    }
    expect(fs.readdirSync(tempDir)).toEqual([]);
  });

  it('overrides file and durable queue settings and forwards server logs without filesystem writes', async () => {
    const messages: string[] = [];
    setHTTPTestHooks({ createTransport: () => ({ emit(record) {
      messages.push(record.message);
      return { ok: true };
    } }) });
    const config = resolveConfig({ destination: 'none', file: { enabled: true },
      connectors: { ...connectors, delivery: { enabled: true } } });
    expect(config.file.enabled).toBe(false);
    expect(config.database).toBeUndefined();
    expect(config.connectors.delivery.enabled).toBe(false);
    expect(config.connectors.delivery.durableReady).toBe(false);

    const logger = createStandaloneLogger(config);
    logger.info('server log');
    await logger.shutdown();
    expect(messages).toEqual(['server log']);
    expect(fs.readdirSync(tempDir)).toEqual([]);
  });

  it('honors storageless config files without creating bootstrap files', () => {
    const configPath = path.join(tempDir, 'blyp.config.json');
    fs.writeFileSync(configPath, JSON.stringify({ destination: 'none', connectors }));
    expect(resolveConfig().destination).toBe('none');
    expect(fs.readdirSync(tempDir)).toEqual(['blyp.config.json']);
  });

  it('does not spill failed deliveries to disk', async () => {
    setHTTPTestHooks({ createTransport: () => ({ emit() { return { ok: false }; } }) });
    const logger = createStandaloneLogger({ destination: 'none', pretty: false,
      connectors: { ...connectors, delivery: { enabled: true, memoryBufferSize: 1 } } });
    logger.info('failed delivery');
    await logger.shutdown();
    expect(fs.readdirSync(tempDir)).toEqual([]);
  });

  for (const type of ['http', 'otlp'] as const) {
    it(`forwards client logs to a selected manual ${type} target and rejects absent or unavailable targets`, async () => {
      let emitted = 0;
      const emit = () => { emitted++; return { ok: true as const }; };
      if (type === 'http') setHTTPTestHooks({ createTransport: () => ({ emit }) });
      else setOTLPTestHooks({ createTransport: () => ({ emit() { emitted++; } }) });
      const config = resolveServerLogger({ destination: 'none', pretty: false,
        connectors: { [type]: [{ name: 'logs', enabled: true, mode: 'manual',
          endpoint: 'https://logs.example.test/ingest' }] } });
      const ingest = (connector: ReturnType<typeof createClientPayload>['connector']) =>
        handleClientLogIngestion({ config, ctx: {},
          request: { method: 'POST', url: 'http://localhost/inngest' },
          body: createClientPayload({ connector }) });

      expect((await ingest(undefined)).status).toBe(400);
      expect(await ingest({ type, name: 'missing' })).toEqual({ status: 503,
        headers: { [`x-blyp-${type}-status`]: 'missing' } });
      expect(emitted).toBe(0);
      expect(await ingest({ type, name: 'logs' })).toEqual({ status: 204,
        headers: { [`x-blyp-${type}-status`]: 'enabled' } });
      await config.logger.shutdown();
      expect(emitted).toBe(1);
      expect(fs.readdirSync(tempDir)).toEqual([]);
    });
  }
});
