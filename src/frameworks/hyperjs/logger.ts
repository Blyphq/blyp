import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  HyperLogContext,
  HyperLoggerConfig,
  HyperLoggerContext,
  HyperLoggerPlugin,
} from '../../types/frameworks/hyperjs';
import {
  BLYP_TRACE_HEADER,
  createRequestScopedLogger,
  createRequestTraceId,
  emitHttpErrorLog,
  emitHttpRequestLog,
  extractPathname,
  flushServerLoggerSafely,
  handleClientLogIngestion,
  hasStructuredLogBeenEmitted,
  isErrorStatus,
  resolveAdditionalProps,
  resolveRequestAuthContext,
  resolveServerLogger,
  runWithRequestContext,
  setActiveRequestTraceId,
  shouldSkipAutoLogging,
  shouldSkipErrorLogging,
  startRequestTelemetry,
  toErrorLike,
} from '../shared';

export function createHyperLogger(config: HyperLoggerConfig = {}): HyperLoggerPlugin {
  const shared = resolveServerLogger(config);
  const requests = new WeakMap<Request, ReturnType<typeof start>>();
  const handlers = new WeakMap<object, ReturnType<typeof AsyncLocalStorage.snapshot>>();

  function start(args: HyperLogContext) {
    const { req } = args;
    const startTime = performance.now();
    const path = extractPathname(req.url);
    const telemetry = startRequestTelemetry(shared, req);
    return telemetry.run(() => runWithRequestContext(() => {
      const traceId = createRequestTraceId();
      setActiveRequestTraceId(traceId);
      const run = AsyncLocalStorage.snapshot();
      const state = { context: { ...args }, startTime, path, traceId, telemetry, run };
      requests.set(req, state);
      return state;
    }));
  }

  return {
    name: 'blyp',
    reportsErrors: shared.logErrors,
    // Hyper invokes each hook separately. Restore the request scope around
    // middleware and the handler, including raw-body routes that replace req.
    transformRoute(route) {
      return {
        ...route,
        handler(input) {
          const run = handlers.get(input.ctx);
          return run ? run(() => route.handler(input)) : route.handler(input);
        },
      };
    },
    request: {
      before(args) {
        const { req, ctx } = args;
        const { context, run, traceId, startTime, path } = start(args);
        handlers.set(ctx, run);
        return run(() => {
          Object.assign(ctx, {
            blypTraceId: traceId,
            blypStartTime: startTime,
            blypLog: createRequestScopedLogger(shared.logger, {
              resolveStructuredFields: () => ({
                method: req.method,
                path,
                ...resolveAdditionalProps(shared, context),
              }),
            }),
          } satisfies HyperLoggerContext);
          if (shared.resolvedAuth) {
            return resolveRequestAuthContext({
              config: shared,
              ctx: context,
              request: req,
              source: 'request',
            }).then(() => undefined);
          }
        });
      },
      onError(context) {
        const state = requests.get(context.req) ?? start(context);
        state.context.error = context.error;
      },
      // A preRoute hook disables Hyper's native Bun routes. Only intercept
      // unmatched POSTs so application routes retain priority.
      onNotFound({ req }) {
        if (
          !shared.resolvedClientLogging ||
          req.method !== 'POST' ||
          extractPathname(req.url) !== shared.ingestionPath
        ) return;
        const { context, run } = start({ req, ctx: {} });
        return run(async () => {
          const result = await handleClientLogIngestion({
            config: shared,
            ctx: context,
            request: req,
            deliveryPath: shared.ingestionPath,
          });
          return new Response(null, result);
        });
      },
      async onResponse({ req, res }) {
        // Unmatched requests and early responses can skip before entirely.
        const state = requests.get(req) ?? start({ req, ctx: {} });
        requests.delete(req);
        const { context, startTime, path, traceId, telemetry, run } = state;
        handlers.delete(context.ctx);
        context.res = res;
        const { error, route } = context;
        const duration = Math.round(performance.now() - startTime);
        try {
          res.headers.set(BLYP_TRACE_HEADER, traceId);
          run(() => {
            if (hasStructuredLogBeenEmitted()) return;
            if (error !== undefined || isErrorStatus(res.status)) {
              if (!shouldSkipErrorLogging(shared, path)) {
                emitHttpErrorLog(shared.logger, shared.level, req, path, res.status, duration,
                  toErrorLike(error, res.status), resolveAdditionalProps(shared, context), { error });
              }
            } else if (!shouldSkipAutoLogging(shared, context, path)) {
              emitHttpRequestLog(shared.logger, shared.level, req, path, res.status, duration,
                resolveAdditionalProps(shared, context));
            }
          });
        } finally {
          telemetry.finish(res.status, route?.path, error);
          await flushServerLoggerSafely(shared);
        }
      },
    },
    async dispose() {
      await shared.logger.shutdown();
    },
  };
}

export const createLogger = createHyperLogger;
