import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Eve fixtures require Node.js 24+');
const root = resolve(import.meta.dirname, '..');
const fixture = mkdtempSync(join(tmpdir(), 'blyp-eve-packed-'));
const bare = mkdtempSync(join(tmpdir(), 'blyp-eve-optional-'));
const run = (command, args, cwd = fixture, extra = {}) => execFileSync(command, args, {
  cwd, stdio: 'inherit', timeout: 180_000, ...extra,
});
try {
  if (!process.env.BLYP_TEST_TARBALL) {
    run('bun', ['run', 'build'], root, { stdio: 'pipe' });
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', fixture], root, { stdio: 'pipe' });
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const tarball = process.env.BLYP_TEST_TARBALL || join(fixture, `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}-${pkg.version}.tgz`);
  writeFileSync(join(bare, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', tarball], bare, { stdio: 'pipe' });
  run('node', ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import assert from 'node:assert/strict';
    const require = createRequire(import.meta.url);
    for (const suffix of ['', '/standalone', '/ai/shared']) {
      require('@blyp/core' + suffix);
      await import('@blyp/core' + suffix);
    }
    assert.throws(() => require.resolve('eve'));
    console.log('Optional Eve: unrelated ESM/CJS entrypoints load without Eve');
  `], bare);

  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  console.log('Installing isolated Eve fixture with AI SDK 7');
  run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', tarball, 'eve@0.80.1', 'ai@7.0.137', 'zod@4.5.4', 'typescript@5', '@types/node@24'], fixture, { stdio: 'pipe' });
  cpSync(join(root, 'tests/fixtures/eve'), fixture, { recursive: true });
  run('node', ['imports.mjs']);
  const recoveryState = join(fixture, 'recovery.json');
  run('node', ['recovery.mjs', 'start', recoveryState]);
  run('node', ['recovery.mjs', 'finish', recoveryState]);
  run('node', ['node_modules/typescript/bin/tsc', '--noEmit', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', '--strict', '--skipLibCheck', 'types.ts']);
  console.log('Running Eve deterministic runtime eval');
  run('node', ['node_modules/eve/bin/eve.js', 'eval', '--verbose'], fixture, {
    env: { ...process.env, EVE_TELEMETRY_DISABLED: '1', BLYP_EVE_LOG_DIR: join(fixture, 'logs') },
  });
  const records = readFileSync(join(fixture, 'logs/log.ndjson'), 'utf8').trim().split('\n').map(JSON.parse).filter((record) => record.type === 'ai_trace');
  assert.equal(records.length, 2, 'one trace per real Eve turn');
  for (const record of records) {
    assert.equal(record.ai.sdk, 'eve-sdk');
    assert.equal(record.ai.metadata.outcome, 'completed');
    assert.equal(record.ai.metadata.incompleteStart, false);
    assert.ok(record.ai.usage.totalTokens > 0);
  }
  assert.equal(records[0].ai.metadata.sessionId, records[1].ai.metadata.sessionId);
  assert.notEqual(records[0].ai.metadata.turnId, records[1].ai.metadata.turnId);
  assert.ok(records[0].ai.tools.some((tool) => tool.name === 'lookup' && tool.status === 'completed'));
  console.log('Packed Eve: declarations, ESM/CJS, hook discovery, model/tool events and durable turns passed');
} finally {
  rmSync(bare, { recursive: true, force: true });
  if (process.env.BLYP_KEEP_FIXTURE) console.log(`Eve fixture retained: ${fixture}`);
  else rmSync(fixture, { recursive: true, force: true });
}
