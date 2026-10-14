import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import {
  BLYP_TRACE_HEADER,
  startRequestTelemetry,
  createRequestTraceId,
  createRequestScopedLogger,
  handleClientLogIngestion,
  enterRequestContext,
  resolveAdditionalProps,
  resolveRequestAuthContext,
  setActiveRequestTraceId,
} from '../shared';
import { BLYP_NEST_LOGGER } from './constants';
import {
  attachNestRequestLogger,
  attachNestRequestTraceId,
  buildNestRequestLike,
  createNestLoggerContext,
  getNestRequestMethod,
  getNestRequestPath,
  readNestRequestBody,
  setNestResponseHeaders,
  sendNestStatusResponse,
  setNestStructuredLogEmitted,
  setNestRequestStartTime,
} from './helpers';
import type { NestLoggerState } from '../../types/frameworks/nestjs';

@Injectable()
export class BlypNestMiddleware implements NestMiddleware {
  constructor(
    @Inject(BLYP_NEST_LOGGER)
    private readonly state: NestLoggerState
  ) {}

  use(
    request: unknown,
    response: unknown,
    next: (error?: unknown) => void
  ): void {
    const telemetry = startRequestTelemetry(this.state, buildNestRequestLike(request));
    const req = request as { route?: { path?: string } };
    const res = response as { raw?: unknown; statusCode?: number; writableFinished?: boolean; once?: (event: string, callback: () => void) => void };
    const raw = (res.raw ?? res) as typeof res;
    raw.once?.('finish', () => telemetry.finish(res.statusCode ?? raw.statusCode ?? 200, req.route?.path));
    raw.once?.('close', () => telemetry.finish(raw.writableFinished ? res.statusCode ?? raw.statusCode ?? 200 : 499, req.route?.path));
    void telemetry.run(async () => {
      enterRequestContext();
      const traceId = createRequestTraceId();
      const path = getNestRequestPath(request);
      const method = getNestRequestMethod(request).toUpperCase();
      setActiveRequestTraceId(traceId);
      setNestStructuredLogEmitted(request, false);
      attachNestRequestTraceId(request, traceId);
      setNestResponseHeaders(response, {
        [BLYP_TRACE_HEADER]: traceId,
      });

      if (
        this.state.resolvedClientLogging &&
        method === 'POST' &&
        path === this.state.ingestionPath
      ) {
        await this.handleClientLogRequest(request, response, next);
        return;
      }

      await resolveRequestAuthContext({
        config: this.state,
        ctx: createNestLoggerContext({
          request,
          response,
        }),
        request: buildNestRequestLike(request),
        source: 'request',
      });
      attachNestRequestLogger(
        request,
        createRequestScopedLogger(this.state.logger, {
          resolveStructuredFields: () => {
            const loggerContext = createNestLoggerContext({
              request,
              response,
            });

            return {
              method: buildNestRequestLike(request).method,
              path: getNestRequestPath(request),
              ...resolveAdditionalProps(this.state, loggerContext),
            };
          },
          onStructuredEmit: () => {
            setNestStructuredLogEmitted(request, true);
          },
        })
      );
      setNestRequestStartTime(request, performance.now());

      next();
    }).catch(error => { telemetry.finish(500, req.route?.path, error); next(error); });
  }

  private async handleClientLogRequest(
    request: unknown,
    response: unknown,
    next: (error?: unknown) => void
  ): Promise<void> {
    try {
      const body = await readNestRequestBody(request);
      const result = await handleClientLogIngestion({
        config: this.state,
        ctx: createNestLoggerContext({
          request,
          response,
        }),
        request: buildNestRequestLike(request),
        body,
        deliveryPath: this.state.ingestionPath,
      });

      if (result.headers) {
        setNestResponseHeaders(response, result.headers);
      }
      sendNestStatusResponse(response, result.status);
    } catch (error) {
      next(error);
    }
  }
}
