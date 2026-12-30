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
  const handlers = new WeakMap<object, ReturnType<typeof start>>();

  function start(args: HyperLogContext) {
    const { req } = args;
    const startTime = performance.now();
    const path = extractPathname(req.url);
    const telemetry = startRequestTelemetry(shared, req);
    return telemetry.run(() => runWithRequestContext(() => {
      const traceId = createRequestTraceId();
      setActiveRequestTraceId(traceId);
      const run = AsyncLocalStorage.snapshot();
      const state = { context: { ...args }, startTime, path, traceId, telemetry, run, streaming: false };
      requests.set(req, state);
      return state;
    }));
  }

  // Hyper's onResponse observes the final response but cannot replace it.
  // Wrap streamed handler results here only when a telemetry runtime is active.
  function observeBody<T>(state: ReturnType<typeof start>, value: T): T {
    const response = value instanceof ReadableStream ? new Response(value) : value;
    if (!(response instanceof Response) || !response.body || response.bodyUsed || response.body.locked) return value;
    const wrapped = state.telemetry.response(response, state.context.route?.path);
    state.streaming = true;
    return (value instanceof ReadableStream ? wrapped.body : wrapped) as T;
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
          const state = handlers.get(input.ctx);
          if (!state) return route.handler(input);
          return state.run(() => {
            const result = route.handler(input);
            if (state.context.req.method === 'HEAD' || !state.telemetry.context()) return result;
            return result instanceof Promise
              ? result.then(value => observeBody(state, value)) as typeof result
              : observeBody(state, result);
          });
        },
      };
    },
    request: {
      before(args) {
        const { req, ctx } = args;
        const state = start(args);
        const { context, run, traceId, startTime, path } = state;
        handlers.set(ctx, state);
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
          try {
            res.headers.set(BLYP_TRACE_HEADER, traceId);
          } catch {
            // A read-only response from another plugin must still be logged.
          }
          run(() => {
            if (hasStructuredLogBeenEmitted()) return;
            if (error !== undefined || isErrorStatus(res.status)) {
              if (!shouldSkipErrorLogging(shared, path)) {
                emitHttpErrorLog(shared.logger, shared.level, req, path, res.status, duration,
                  toErrorLike(error, res.status), resolveAdditionalProps(shared, context), { error });
              }
            } else if (!shouldSkipAutoLogging(shared, context, path, res.status)) {
              emitHttpRequestLog(shared.logger, shared.level, req, path, res.status, duration,
                resolveAdditionalProps(shared, context));
            }
          });
        } finally {
          if (!state.streaming || error !== undefined || !res.body) {
            telemetry.finish(res.status, route?.path, error);
          }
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
