import type { Observability } from 'agents/observability';
import type { Agent } from 'agents';
import { blypObservability } from '../src/ai/cloudflare';
import type { BlypCloudflareAgentsOptions, BlypCloudflareAgentsLogger } from '../src/ai/cloudflare';
import type { BlypLogger } from '../src/core/logger';
import type { WorkersRequestLogger } from '../src/frameworks/workers';

declare const nodeLogger: BlypLogger;
declare const workersLogger: WorkersRequestLogger;
const logger: BlypCloudflareAgentsLogger = workersLogger;
const options: BlypCloudflareAgentsOptions = {
  logger: nodeLogger, events: ['rpc', 'tool:result'], capture: { payload: true },
  forward: false, exclude: { payloadPaths: ['private'], metadataPaths: ['private'], toolNames: ['hidden'] },
  redact: { keys: ['private'] }, limits: { maxContentBytes: 1024 },
};
const observer: Observability = blypObservability(options);
const property: Agent['observability'] = observer;
// @ts-expect-error Native event names are checked against the Agents SDK.
const invalidEvent: BlypCloudflareAgentsOptions = { events: ['turn.invented'] };
// @ts-expect-error This adapter has no model-input capture option.
const invalidCapture: BlypCloudflareAgentsOptions = { capture: { input: true } };
void logger; void property; void invalidEvent; void invalidCapture;
