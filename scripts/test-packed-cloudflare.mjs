import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Cloudflare packed checks require Node.js 24+');
const root = resolve(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'blyp-cloudflare-packed-'));
const bare = mkdtempSync(join(tmpdir(), 'blyp-cloudflare-optional-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
let server;
let output = '';

function run(command, args, cwd = fixture) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 10 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${result.error ?? result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

try {
  if (!process.env.BLYP_TEST_TARBALL) {
    console.log('Building and packing Blyp');
    run('bun', ['run', 'build'], root);
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', fixture], root);
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const packed = process.env.BLYP_TEST_TARBALL || join(fixture, `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}-${pkg.version}.tgz`);
  writeFileSync(join(bare, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', packed], bare);
  run('node', ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const suffix of ['', '/standalone', '/workers', '/ai/shared']) {
      require('@blyp/core' + suffix);
      await import('@blyp/core' + suffix);
    }
    assert.throws(() => require.resolve('agents'));
  `], bare);
  console.log('Unrelated packed entrypoints load without Agents');

  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  console.log('Installing pinned Agents and Wrangler fixture');
  run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', packed,
    'agents@0.30.0', 'wrangler@4.152.0', '@cloudflare/workers-types@5.20261023.1',
    '@modelcontextprotocol/client@2.3.1', '@modelcontextprotocol/server@2.3.1', '@modelcontextprotocol/sdk@1.32.1',
    'ai@6.0.137', 'zod@4.5.4', 'typescript@5', '@types/node@24']);
  cpSync(join(root, 'tests/fixtures/cloudflare'), fixture, { recursive: true });
  run('node', ['imports.mjs']);
  for (const mode of ['NodeNext', 'bundler']) {
    run('node', ['node_modules/typescript/bin/tsc', '--noEmit', '--module', mode === 'NodeNext' ? 'NodeNext' : 'ESNext',
      '--moduleResolution', mode, '--target', 'ES2022', '--strict', '--skipLibCheck',
      '--types', '@cloudflare/workers-types', 'types.ts', 'worker.ts']);
  }
  console.log('Published declarations passed NodeNext and bundler resolution');

  const adapterDir = join(fixture, 'node_modules/@blyp/core/dist/ai');
  for (const file of ['cloudflare.mjs', 'cloudflare.js']) {
    const source = readFileSync(join(adapterDir, file), 'utf8');
    assert.ok(source.includes('agents/observability'));
    const imports = Array.from(source.matchAll(/(?:from\s*|require\()['"]([^'"]+)['"]/g), (match) => match[1]);
    assert.deepEqual(imports, ['agents/observability'], `${file}: unexpected runtime imports`);
    assert.ok(!/bun:sqlite|node:|pino|ConnectorDeliveryManager|createBaseLogger|loadConfig\(/.test(source), `${file}: Node logger leaked into Worker artifact`);
  }
  const wrangler = join(fixture, 'node_modules/wrangler/bin/wrangler.js');
  run('node', [wrangler, 'deploy', '--dry-run', '--outdir', 'worker-build']);
  console.log('Wrangler deployment dry run and adapter runtime dependency checks passed');

  server = spawn('node', [wrangler, 'dev', '--local', '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0',
    '--show-interactive-dev-session=false'], { cwd: fixture, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const append = (chunk) => { output = (output + chunk.toString()).slice(-128_000); };
  server.stdout.on('data', append);
  server.stderr.on('data', append);
  const address = await new Promise((resolveAddress, reject) => {
    const timer = setTimeout(() => finish(new Error(`Wrangler readiness timed out\n${output}`)), 60_000);
    const inspect = () => {
      const match = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) finish(undefined, match[1]);
    };
    function finish(error, value) {
      clearTimeout(timer);
      server.stdout.off('data', inspect);
      server.stderr.off('data', inspect);
      server.off('error', onError);
      server.off('exit', onExit);
      if (error) reject(error); else resolveAddress(value);
    }
    const onError = (error) => finish(error);
    const onExit = (code) => finish(new Error(`Wrangler exited ${code}\n${output}`));
    server.stdout.on('data', inspect);
    server.stderr.on('data', inspect);
    server.once('error', onError);
    server.once('exit', onExit);
    inspect();
  });
  for (const [name, count] of [['packed-one', 1], ['packed-two', 1], ['packed-one', 2]]) {
    const response = await fetch(`${address}/agent?name=${name}`, { signal: AbortSignal.timeout(30_000) });
    const body = await response.text();
    assert.equal(response.status, 200, `${body}\n${output}`);
    const result = JSON.parse(body);
    assert.equal(result.count, count);
    assert.deepEqual(result.forwarded, ['state:update']);
    assert.deepEqual(result.records.map((record) => record.ai.eventType), ['state:update', 'schedule:create', 'schedule:cancel']);
    for (const record of result.records) {
      assert.equal(record.type, 'ai_agent_event');
      assert.equal(record.ai.sdk, 'cloudflare-agents-sdk');
      assert.equal(record.ai.agentName, 'TestAgent');
      assert.equal(record.ai.instanceName, name);
      assert.deepEqual(record.ai.metadata, { fixture: 'packed' });
      assert.equal(record.ai.payload, undefined);
      assert.equal(record.level, 'info');
    }
  }
  console.log('Packed Cloudflare: real Agent state, schedules, diagnostics, Workers logger, and instance isolation passed');
} finally {
  if (server?.pid) {
    const running = server.exitCode === null && server.signalCode === null;
    const exited = running ? new Promise((resolveExit) => server.once('exit', resolveExit)) : Promise.resolve();
    const kill = (signal) => {
      try { process.platform === 'win32' ? server.kill(signal) : process.kill(-server.pid, signal); } catch { /* already exited */ }
    };
    // Also stop any surviving children if Wrangler has already exited. Do not
    // wait for a second exit event after a signal-terminated parent.
    kill('SIGTERM');
    const force = setTimeout(() => kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(force);
  }
  rmSync(bare, { recursive: true, force: true });
  if (process.env.BLYP_KEEP_FIXTURE) console.log(`Cloudflare fixture retained: ${fixture}`);
  else rmSync(fixture, { recursive: true, force: true });
}
