import type { HookDefinition } from 'eve/hooks';
import { blypHook } from '@blyp/core/ai/eve';
import type { BlypEveOptions, BlypEveTurnResolver } from '@blyp/core/ai/eve';
const resolveTurn: BlypEveTurnResolver = async ({ sessionId }) => ({ metadata: { sessionId } });
const options: BlypEveOptions = { resolveTurn, capture: { output: true } };
const hook: HookDefinition = blypHook(options);
// @ts-expect-error Raw provider payloads are not available from Eve hooks.
blypHook({ capture: { rawProviderPayload: true } });
void hook;
