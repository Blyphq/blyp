import { Agent } from 'agents';
import type { Observability } from 'agents/observability';
import { blypObservability } from '@blyp/core/ai/cloudflare';
import type { BlypCloudflareAgentsLogger, BlypCloudflareAgentsOptions } from '@blyp/core/ai/cloudflare';
import type { BlypLogger } from '@blyp/core';
import type { WorkersRequestLogger } from '@blyp/core/workers';

declare const nodeLogger: BlypLogger;
declare const workerLogger: WorkersRequestLogger;
const compatible: BlypCloudflareAgentsLogger = nodeLogger;
const options: BlypCloudflareAgentsOptions = {
  logger: workerLogger, events: ['rpc', 'chat:turn:finish'], capture: { payload: true },
  exclude: { payloadPaths: ['private'], metadataPaths: ['private'], toolNames: ['hidden'] },
  limits: { maxContentBytes: 1024 }, redact: { keys: ['private'] }, forward: false,
};
const observer: Observability = blypObservability(options);
export class TypedAgent extends Agent {
  override observability = observer;
}
// @ts-expect-error Unknown events are rejected by the published declaration.
const invalid: BlypCloudflareAgentsOptions = { events: ['invented'] };
// @ts-expect-error The native-events adapter has no model-input capture option.
const invalidCapture: BlypCloudflareAgentsOptions = { capture: { input: true } };
void compatible; void invalid; void invalidCapture;
