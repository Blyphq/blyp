import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { blypHook } from '@blyp/core/ai/eve';
const require = createRequire(import.meta.url);
assert.equal(typeof blypHook().events['*'], 'function');
assert.equal(typeof require('@blyp/core/ai/eve').blypHook().events['*'], 'function');
console.log('Packed Eve ESM and CommonJS imports passed');
