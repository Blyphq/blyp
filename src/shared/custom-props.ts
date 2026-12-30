import { normalizeLogValue } from './log-value';
import { createWarnOnceLogger } from './once';

const warnOnce = createWarnOnceLogger();

function warn() {
  // Callback errors can contain request data. Keep them out of stderr.
  warnOnce('customProps', '[Blyp] customProps failed. Logging without custom properties.');
}

export function readCustomProps<Ctx>(
  callback: ((ctx: Ctx) => Record<string, unknown>) | undefined,
  ctx: Ctx
): Record<string, unknown> {
  if (!callback) return {};
  try {
    const props = callback(ctx);
    // This hook is synchronous. Handle accidental async callbacks from JS too.
    if (props instanceof Promise) {
      void props.catch(warn);
      warn();
      return {};
    }
    // Snapshot nested getters here too, before redaction and serialization.
    const fields = { ...props };
    for (const key of Object.keys(fields)) {
      const value = fields[key];
      if (value && typeof value === 'object') fields[key] = normalizeLogValue(value);
    }
    return fields;
  } catch {
    warn();
    return {};
  }
}
