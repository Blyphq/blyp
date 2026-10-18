import type { HookDefinition } from 'eve/hooks';
import { blypHook } from '../src/ai/eve';
import type { BlypEveOptions, BlypEveTurnResolver } from '../src/ai/eve';
import type { BlypAISDK } from '../src/ai/shared';

const sdk: BlypAISDK = 'eve-sdk';
const resolver: BlypEveTurnResolver = async (identity) => ({ model: 'test', metadata: { parent: identity.parentSessionId } });
const options: BlypEveOptions = { resolveTurn: resolver, stateKey: 'example.blyp', capture: { input: true, streamEvents: true } };
const hook: HookDefinition = blypHook(options);
// @ts-expect-error Eve hooks do not expose raw provider payloads.
const invalid: BlypEveOptions = { capture: { rawProviderPayload: true } };
void sdk; void hook; void invalid;
