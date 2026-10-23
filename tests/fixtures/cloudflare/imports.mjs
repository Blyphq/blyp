import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { blypObservability } from '@blyp/core/ai/cloudflare';
import { subscribe } from 'agents/observability';

const require = createRequire(import.meta.url);
for (const factory of [blypObservability, require('@blyp/core/ai/cloudflare').blypObservability]) {
  const forwarded = [];
  const unsub = subscribe('rpc', (event) => forwarded.push(event));
  try {
    const event = { type: 'rpc', agent: 'Packed', name: 'packed', timestamp: Date.now(), payload: { method: 'run' } };
    const observer = factory({ events: false });
    assert.equal(observer.emit(event), undefined);
    assert.deepEqual(forwarded, [event]);
  } finally { unsub(); }
}
console.log('Packed Cloudflare ESM/CJS imports and native diagnostics passed');
