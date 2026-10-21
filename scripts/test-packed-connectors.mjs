import { mkdtempSync, readFileSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
const root = resolve(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'blyp-packed-'));
const bare = mkdtempSync(join(tmpdir(), 'blyp-no-sdks-'));
try {
  if (!process.env.BLYP_TEST_TARBALL) execFileSync('bun', ['run', 'build'], { cwd: root, stdio: 'pipe' });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  // npm 10 can run prepare despite --ignore-scripts and mix its stdout into
  // --json output. Resolve the deterministic filename instead of parsing stdout.
  if (!process.env.BLYP_TEST_TARBALL) execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', fixture], { cwd: root, stdio: 'pipe' });
  const packed = process.env.BLYP_TEST_TARBALL || join(fixture, `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}-${pkg.version}.tgz`);
  const files = execFileSync('tar', ['-tf', packed], { encoding: 'utf8' });
  for (const doc of ['contracts.md', 'carsxe-migration.md', 'investigation.md', 'RELEASE_NOTES.md']) if (!files.includes(doc)) throw new Error(`Packed artifact missing ${doc}`);
  writeFileSync(join(bare, 'package.json'), JSON.stringify({ private: true }));
  execFileSync('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', packed], { cwd: bare, stdio: 'pipe' });
  execFileSync('node', ['-e', `
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blyp-no-credentials-'));
    process.chdir(dir);
    for (const suffix of ['newrelic/api', 'newrelic/http', 'newrelic/browser', 'newrelic/mobile']) require('@blyp/core/' + suffix);
    const { createStandaloneLogger } = require('@blyp/core/standalone');
    const logger = createStandaloneLogger({ pretty: false, file: { enabled: false }, clientLogging: { enabled: false }, connectors: { delivery: { enabled: false }, posthog: { enabled: true }, sentry: { enabled: true } } });
    logger.info('optional credentials missing');
    logger.shutdown().then(result => { require('node:assert/strict').equal(result.status, 'delivered'); require('node:assert/strict').deepEqual(fs.readdirSync(dir), []); fs.rmSync(dir, {recursive:true}); });
  `], { cwd: bare, stdio: 'inherit', timeout: 15_000 });
  execFileSync('node', ['-e', `
    const assert = require('node:assert/strict');
    const Module = require('node:module');
    const originalResolve = Module._resolveFilename;
    let apiResolutions = 0;
    Module._resolveFilename = function(name, ...args) {
      if (name === '@opentelemetry/api') apiResolutions++;
      return originalResolve.call(this, name, ...args);
    };
    const { createStandaloneLogger } = require('@blyp/core/standalone');
    const logger = createStandaloneLogger({ level: 'silent', pretty: false, file: { enabled: false }, clientLogging: { enabled: false }, connectors: { delivery: { enabled: false } } });
    logger.info('prime missing peer');
    const initialResolutions = apiResolutions;
    assert.ok(initialResolutions > 0);
    for (let index = 0; index < 1000; index++) {
      logger.info('ordinary record');
      logger.createStructuredLog('structured').emit();
    }
    assert.equal(apiResolutions, initialResolutions, 'Missing API must not be resolved for every record');
    logger.shutdown().then(result => assert.equal(result.status, 'delivered'));
  `], { cwd: bare, stdio: 'inherit', timeout: 15_000 });
  execFileSync('node', ['-e', `
    const assert = require('node:assert/strict');
    const { createStandaloneLogger } = require('@blyp/core/standalone');
    assert.throws(() => createStandaloneLogger({ destination:'s3', s3:{bucket:'logs'}, pretty:false }), error => error.message.includes('bun add @aws-sdk/client-s3'));
  `], { cwd: bare, stdio: 'inherit', timeout: 15_000 });
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ private: true }));
  const sdkNames = ['@aws-sdk/client-s3', 'posthog-node', '@sentry/node', '@opentelemetry/api-logs', '@opentelemetry/exporter-logs-otlp-http', '@opentelemetry/resources', '@opentelemetry/sdk-logs', '@opentelemetry/api', '@opentelemetry/otlp-transformer', '@opentelemetry/sdk-trace-node', '@opentelemetry/sdk-trace-base', '@opentelemetry/context-async-hooks', '@opentelemetry/sdk-metrics', '@opentelemetry/exporter-trace-otlp-proto', '@opentelemetry/exporter-metrics-otlp-proto'];
  execFileSync('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', packed, ...sdkNames.map(name => `${name}@${pkg.devDependencies[name]}`), 'esbuild@0.25.12', 'next@16', 'react@19', 'react-dom@19'], { cwd: fixture, stdio: 'pipe' });
  for (const esm of [false,true]) {
    const program = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs'), path = require('node:path');
      const { S3Client } = require('@aws-sdk/client-s3');
      const { gunzipSync } = require('node:zlib');
      const sent = [];
      S3Client.prototype.send = async command => { sent.push(command.input); return {}; };
      const api = ${esm ? "await import('@blyp/core/standalone')" : "require('@blyp/core/standalone')"};
      const s3 = ${esm ? "await import('@blyp/core/s3')" : "require('@blyp/core/s3')"};
      assert.equal(s3.parseS3Uri('s3://logs/app').prefix,'app');
      const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'blyp-packed-s3-'));
      process.chdir(dir);
      const logger = api.createStandaloneLogger({destination:'s3',s3:{bucket:'logs',prefix:'app',region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'}},pretty:false});
      logger.child({app:'packed'}).info('packed S3',{password:'never-transmit'});
      const result = await logger.shutdown();
      assert.equal(result.status,'delivered',JSON.stringify(result));
      assert.equal(sent.length,1);
      assert.equal(sent[0].IfNoneMatch,'*');
      const record = JSON.parse(gunzipSync(sent[0].Body).toString().trim());
      assert.equal(record.data.password,'[REDACTED]');
      assert.equal(record.bindings.app,'packed');
      assert.deepEqual(fs.readdirSync(dir),[]);
      fs.rmSync(dir,{recursive:true});
    `;
    execFileSync('node', ['-e', '(async()=>{'+program+'})().catch(e=>{console.error(e);process.exitCode=1})'], { cwd:fixture, stdio:'inherit', timeout:15_000 });
  }

  cpSync(join(root, 'tests/fixtures/packed-connectors/collector.cjs'), join(fixture, 'collector.cjs'));
  cpSync(join(root, 'tests/fixtures/packed-connectors/esm.mjs'), join(fixture, 'esm.mjs'));
  cpSync(join(root, 'tests/fixtures/packed-connectors/newrelic.cjs'), join(fixture, 'newrelic.cjs'));
  for (const mode of ['cjs', 'esm']) {
    execFileSync('node', [mode === 'cjs' ? 'collector.cjs' : 'esm.mjs'], { cwd: fixture, stdio: 'inherit', timeout: 60_000 });
    execFileSync('node', ['-e', `require('./newrelic.cjs')(suffix => ${mode === 'cjs' ? "Promise.resolve(require('@blyp/core/' + suffix))" : "import('@blyp/core/' + suffix)"}).catch(error => { console.error(error); process.exitCode = 1; })`], { cwd: fixture, stdio: 'inherit', timeout: 60_000 });
    console.log(`Packed ${mode}: New Relic logs, telemetry, HTTP, account API and native bridges passed`);
  }
} finally { rmSync(bare, { recursive: true, force: true }); if (!process.env.BLYP_KEEP_FIXTURE) rmSync(fixture, { recursive: true, force: true }); else console.log(fixture); }
