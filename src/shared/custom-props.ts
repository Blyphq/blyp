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
    if (typeof props?.then === 'function') {
      void Promise.resolve(props).catch(warn);
      warn();
      return {};
    }
    // Read enumerable getters inside the error boundary.
    return { ...props };
  } catch {
    warn();
    return {};
  }
}
