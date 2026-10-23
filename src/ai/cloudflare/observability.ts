import { genericObservability } from 'agents/observability';
import type { Observability } from 'agents/observability';
import { createStructuredLog } from '../../core/structured-log';
import { resolveRedactionConfig } from '../../shared/redaction';
import { eventLevel, normalizeEvent, ownValue } from './normalize';
import type { BlypCloudflareAgentsLogger, BlypCloudflareAgentsOptions } from './types';

/** Install on an Agent's observability property; native diagnostics are preserved by default. */
export function blypObservability(options: BlypCloudflareAgentsOptions = {}): Observability {
  const redact = resolveRedactionConfig(options.redact);
  const selected = options.events === undefined ? undefined : new Set(options.events || []);
  const excludedTools = new Set(options.exclude?.toolNames ?? []);
  const forward = options.forward === undefined ? genericObservability : options.forward;
  let warned = false;
  const warn = () => {
    if (warned) return;
    warned = true;
    try { console.warn('[Blyp] Cloudflare Agents observability failed.'); } catch { /* best effort */ }
  };
  const observeRejection = (result: unknown) => {
    // A void-returning observer can still be async in TypeScript or JavaScript.
    // Consume its rejection without extending the Worker invocation's lifetime.
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(warn);
    }
  };
  const logger: BlypCloudflareAgentsLogger = options.logger ?? {
    createStructuredLog(groupId, initial) {
      return createStructuredLog(groupId, {
        // Adapter redaction and byte limits have already been applied. Repeating
        // custom patterns can expand replacement text beyond the byte budget.
        initialFields: initial,
        write(payload, message) {
          const method = payload.level === 'error' ? 'error' : payload.level === 'warn' ? 'warn' : 'info';
          console[method](message, payload);
        },
      });
    },
  };

  return {
    emit(event) {
      try { if (forward) observeRejection(forward.emit(event)); } catch { warn(); }
      try {
        if (selected && !selected.has(event.type)) return;
        const toolName = ownValue(event.payload, 'toolName');
        if (typeof toolName === 'string' && excludedTools.has(toolName)) return;
        const fields = normalizeEvent(event, options, redact);
        const result = logger.createStructuredLog(`ai_${crypto.randomUUID().replace(/-/g, '')}`, fields)
          .emit({ message: 'ai_agent_event', level: eventLevel(event) });
        observeRejection(result);
      } catch { warn(); }
    },
  };
}
