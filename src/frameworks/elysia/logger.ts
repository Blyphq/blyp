import { Elysia } from 'elysia';
import { beforeLoggerShutdown } from '../../core/logger';
import type {
  ClientLogIngestionConfig,
  ElysiaContext,
  ElysiaLoggerConfig,
  ElysiaLoggerPlugin,
} from '../../types/frameworks/elysia';
import {
  BLYP_TRACE_HEADER,
  withRequestTelemetry,
  createRequestTraceId,
  createRequestScopedLogger,
  createRequestLike,
  enterRequestContext,
  emitHttpErrorLog,
  emitHttpRequestLog,
  extractPathname,
  flushServerLoggerSafely,
  handleClientLogIngestion,
  isErrorStatus,
  markRequestAuthResolved,
  resolveAdditionalProps,
  resolveRequestAuthContext,
  resolveRequestStatus,
  resolveServerLogger,
  runWithRequestContext,
  setActiveRequestTraceId,
  shouldAutoFlushServerLogger,
  shouldSkipAutoLogging,
  shouldSkipErrorLogging,
} from '../shared';

export function createElysiaLogger(
  config: ElysiaLoggerConfig = {}
): ElysiaLoggerPlugin {
  const shared = resolveServerLogger(config);

  type LogContext = ElysiaContext & { blypStructuredLogEmitted?: boolean };
  type RequestState = {
    route?: string;
    status?: number;
    earlyContext?: LogContext;
    pending?: boolean;
  };
  const requests = new WeakMap<Request, RequestState>();
  const autoFlush = shouldAutoFlushServerLogger(shared);

  // Elysia returns the response before its deferred afterResponse hooks.
  // Count both compiled and dynamic handlers from onRequest until the log
  // finishes. Child loggers share this barrier.
  let scheduled = 0;
  let drained: (() => void) | undefined;
  beforeLoggerShutdown(shared.logger, async () => {
    if (scheduled) await new Promise<void>(resolve => { drained = resolve; });
  });

  function finishRequest(state?: RequestState) {
    if (!state?.pending) return;
    state.pending = false;
    if (--scheduled === 0) drained?.();
  }

  async function logResponse(ctx: LogContext, state?: RequestState) {
    try {
      emitResponse(ctx, state?.status);
      if (autoFlush) await flushServerLoggerSafely(shared);
    } finally {
      finishRequest(state);
    }
  }

  function emitResponse(ctx: LogContext, finalStatus?: number) {
    const path = ctx.path || extractPathname(ctx.request.url);
    const response = ctx.responseValue ?? ctx.response;
    const statusCode = finalStatus ?? (response instanceof Response
      ? response.status
      : resolveRequestStatus(ctx, 200, 500));
    const isError = isErrorStatus(statusCode);
    // Thrown errors follow logErrors independently of autoLogging.
    const error = typeof ctx.error === 'function' ? undefined : ctx.error;
    if (
      ctx.blypStructuredLogEmitted ||
      (!(isError && error) && shouldSkipAutoLogging(shared, ctx, path, statusCode)) ||
      (isError && shouldSkipErrorLogging(shared, path))
    ) {
      return;
    }

    const responseTime = Math.round(performance.now() - (ctx.startTime ?? performance.now()));
    const request = createRequestLike(ctx.request.method, ctx.request.url, ctx.request.headers);
    const props = resolveAdditionalProps(shared, ctx);
    if (isError) {
      emitHttpErrorLog(
        shared.logger, shared.level, request, path, statusCode, responseTime,
        error, props, { error }
      );
    } else {
      emitHttpRequestLog(shared.logger, shared.level, request, path, statusCode, responseTime, props);
    }
  }

  function prepareRoute(requestContext: LogContext) {
    const state = requests.get(requestContext.request);
    if (state) {
      state.earlyContext = undefined;
      if (typeof requestContext.route === 'string') state.route = requestContext.route;
    }
    requestContext.blypStructuredLogEmitted = false;
  }

  function routeFields(requestContext: LogContext) {
    return {
      // Keep the existing timing boundary for matched routes.
      startTime: performance.now(),
      log: createRequestScopedLogger(shared.logger, {
        resolveStructuredFields: () => ({
          method: requestContext.request.method,
          path: requestContext.path || extractPathname(requestContext.request.url),
          ...resolveAdditionalProps(shared, requestContext),
        }),
        onStructuredEmit: () => {
          requestContext.blypStructuredLogEmitted = true;
        },
      }),
    };
  }

  const plugin = new Elysia({ name: 'logger' })
    .wrap((handler, request) => (...args: unknown[]) => withRequestTelemetry(
      shared,
      request,
      () => runWithRequestContext(async () => {
        const state: RequestState = {};
        requests.set(request, state);
        let response;
        try {
          response = await handler(...args);
        } catch (error) {
          finishRequest(state);
          throw error;
        }
        // set.status can still be 200 for a refused sign-in. Application error
        // handlers may also replace the response without updating the context.
        if (response instanceof Response) state.status = response.status;
        const early = state.earlyContext;
        if (early) {
          // An onRequest rejection skips derive and may skip afterResponse.
          setImmediate(() => {
            void logResponse(early, state).catch(() => {
              console.warn('[Blyp] Failed to log an early Elysia response.');
            });
          });
        }
        return response;
      }),
      () => requests.get(request)?.route
    ))
    .decorate('log', shared.logger)
    .onRequest(({ request }) => {
      // Dynamic Elysia skips wrap. Yield once so the next hook can enter its
      // own async context without leaking the ID back to the caller.
      if (!requests.has(request)) return Promise.resolve();
    })
    .onRequest((ctx) => {
      const requestContext = ctx as unknown as LogContext;
      let state = requests.get(requestContext.request);
      if (state) {
        state.earlyContext = requestContext;
      } else {
        enterRequestContext();
        state = {};
        requests.set(requestContext.request, state);
      }
      state.pending = true;
      scheduled++;
      // Bun lazily exposes incoming headers. Materialize them before it
      // releases the HTTP request, while leaving customProps deferred.
      if (shared.customProps || shared.requestDetails !== 'minimal') void requestContext.request.headers;
      const traceId = createRequestTraceId();
      requestContext.startTime = performance.now();
      requestContext.blypTraceId = traceId;
      requestContext.set.headers ??= {};
      requestContext.set.headers[BLYP_TRACE_HEADER] = traceId;
      setActiveRequestTraceId(traceId);
    })
    .derive({ as: 'scoped' }, shared.resolvedAuth
      ? async (ctx) => {
          const requestContext = ctx as unknown as LogContext;
          prepareRoute(requestContext);
          await resolveRequestAuthContext({
            config: shared, ctx: requestContext, request: requestContext.request, source: 'request',
          });
          return routeFields(requestContext);
        }
      : (ctx) => {
          const requestContext = ctx as unknown as LogContext;
          prepareRoute(requestContext);
          markRequestAuthResolved();
          return routeFields(requestContext);
        })
    .onAfterResponse({ as: 'scoped' }, async (ctx) => {
      const requestContext = ctx as unknown as LogContext;
      const state = requests.get(requestContext.request);
      if (state?.earlyContext) return;
      await logResponse(requestContext, state);
    });

  if (shared.resolvedClientLogging) {
    plugin.post(shared.ingestionPath, async (ctx) => {
      const requestContext = ctx as unknown as ElysiaContext;
      const result = await handleClientLogIngestion({
        config: shared,
        ctx: requestContext,
        request: requestContext.request,
        body: requestContext.body,
        deliveryPath: shared.ingestionPath,
      });
      await flushServerLoggerSafely(shared);

      return new Response(null, {
        status: result.status,
        headers: {
          ...result.headers,
          [BLYP_TRACE_HEADER]: requestContext.blypTraceId ?? createRequestTraceId(),
        },
      });
    });
  }

  return plugin as unknown as ElysiaLoggerPlugin;
}
