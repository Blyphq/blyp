import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { blypHook } from '@blyp/core/ai/eve';

// A fresh process restores only JSON. Test-only internal container access pins
// this harness to Eve 0.80.1; the production connector uses public exports.
const require = createRequire(import.meta.url);
const root = dirname(require.resolve('eve/package.json'));
const { ContextContainer, contextStorage } = await import(pathToFileURL(join(root, 'dist/src/context/container.js')));
const { ContextKey } = await import(pathToFileURL(join(root, 'dist/src/context/key.js')));
const [phase, statePath] = process.argv.slice(2);
const container = new ContextContainer();
const records = [];
const hook = blypHook({
  capture: { output: true },
  logger: { createStructuredLog(traceId, fields) {
    return { emit() { records.push({ traceId, ...fields }); } };
  } },
});
const ctx = { session: { id: 'recovery-session', turn: { id: 'turn_0', sequence: 0 } }, agent: { name: 'recovery' }, channel: { kind: 'http' } };
let index = 0;
const send = (type, data, at) => contextStorage.run(container, () => hook.events['*']({ type, data, meta: { id: `${phase}-${index++}`, at } }, ctx));
const data = { turnId: 'turn_0', sequence: 0, stepIndex: 0 };
if (phase === 'start') {
  await send('turn.started', data, '2026-10-18T10:00:00Z');
  await send('message.completed', { ...data, message: 'Before restart', finishReason: 'tool-calls' }, '2026-10-18T10:00:01Z');
  await send('turn.waiting', { ...data, on: 'input' }, '2026-10-18T10:00:02Z');
  assert.equal(records.length, 0);
  writeFileSync(statePath, JSON.stringify(Array.from(container.entries(), ([key, value]) => [key.name, value])));
} else {
  const serialized = JSON.parse(readFileSync(statePath, 'utf8'));
  for (const [name, value] of serialized) container.set(new ContextKey(name), value);
  const originalTraceId = serialized[0][1].turn.snapshot.traceId;
  await send('message.completed', { ...data, stepIndex: 1, message: 'After restart', finishReason: 'stop' }, '2026-10-18T11:00:00Z');
  await send('turn.completed', data, '2026-10-18T11:00:01Z');
  assert.equal(records.length, 1);
  assert.equal(records[0].traceId, originalTraceId);
  assert.equal(records[0].ai.output, 'Before restart\nAfter restart');
  assert.equal(records[0].ai.timing.durationMs, 3_601_000);
  console.log('Packed Eve fresh-process JSON recovery passed');
}
