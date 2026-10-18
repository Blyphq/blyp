import { defineHook } from 'eve/hooks';
import { blypHook } from '@blyp/core/ai/eve';
import { createStandaloneLogger } from '@blyp/core/standalone';

const logger = createStandaloneLogger({
  pretty: false,
  logDir: process.env.BLYP_EVE_LOG_DIR!,
  clientLogging: { enabled: false },
  connectors: { delivery: { enabled: false } },
});
const hook = blypHook({ logger, capture: { output: true, toolInputs: true, toolOutputs: true } });
export default defineHook({ events: { '*': async (event, ctx) => {
  await hook.events?.['*']?.(event, ctx);
  await logger.flush();
} } });
