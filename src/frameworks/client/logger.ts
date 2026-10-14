/// <reference lib="dom" />

import {
  type ClientLogEvent,
  DEFAULT_CLIENT_LOG_ENDPOINT,
  createRandomId,
  getBrowserContext,
  getBrowserPageContext,
  getClientSessionId,
  normalizeClientLogLevel,
  normalizeClientPayloadData,
  normalizeLogValue,
  normalizeMetadata,
  serializeLogMessage,
} from '../../shared/client-log';
import {
  createRemoteDeliveryManager,
  type DeliveryAttemptResult,
} from '../../shared/remote-delivery';
import {
  resolveRedactionConfig,
  sanitizeLogMessage,
  sanitizeLogValue,
} from '../../shared/redaction';
import { createErrorOnceLogger } from '../../shared/once';
import type {
  ClientLogger,
  ClientLoggerConfig,
  ClientLoggerState,
} from '../../types/frameworks/client';

const warnedMessages = new Set<string>();
const errorOnce = createErrorOnceLogger(warnedMessages);
const runtimeRedaction = resolveRedactionConfig();

function resolveHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(headers ?? {}),
  };
}

function shouldUseBeaconFallback(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).length === 0;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isBrowserRuntime(): boolean {
  return typeof navigator !== 'undefined' && typeof location !== 'undefined';
}

async function sendRemoteLog(
  config: Required<Pick<ClientLoggerConfig, 'endpoint' | 'credentials'>> & {
    headers?: Record<string, string>;
    connector?: ClientLoggerConfig['connector'];
  },
  payload: ClientLogEvent
): Promise<DeliveryAttemptResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      outcome: 'retry',
      reason: 'offline',
    };
  }

  if (typeof fetch !== 'function') {
    return {
      outcome: 'failure',
      reason: 'missing_transport',
      suppressWarning: true,
    };
  }

  const body = JSON.stringify(payload);
  const headers = resolveHeaders(config.headers);
  const canUseBeacon = shouldUseBeaconFallback(config.headers) &&
    typeof navigator !== 'undefined' &&
    typeof navigator.sendBeacon === 'function' &&
    typeof Blob !== 'undefined';

  try {
    const response = await fetch(config.endpoint, {
      method: 'POST',
      keepalive: true,
      credentials: config.credentials,
      headers,
      body,
    });

    if (response.ok) {
      if (config.connector === 'betterstack' && response.headers.get('x-blyp-betterstack-status') === 'missing') {
        errorOnce(
          'betterstack-missing',
          '[blyp/client] Better Stack connector requested but not configured on the server. Continuing without Better Stack forwarding.'
        );
      }

      if (config.connector === 'databuddy' && response.headers.get('x-blyp-databuddy-status') === 'missing') {
        errorOnce(
          'databuddy-missing',
          '[blyp/client] Databuddy connector requested but not configured on the server. Continuing without Databuddy forwarding.'
        );
      }

      if (config.connector === 'posthog' && response.headers.get('x-blyp-posthog-status') === 'missing') {
        errorOnce(
          'posthog-missing',
          '[blyp/client] PostHog connector requested but not configured on the server. Continuing without PostHog forwarding.'
        );
      }

      if (config.connector === 'newrelic' && response.headers.get('x-blyp-newrelic-status') === 'missing') {
        errorOnce('newrelic-missing', '[Blyp] New Relic connector requested but not configured on the server.');
      }

      if (config.connector === 'sentry' && response.headers.get('x-blyp-sentry-status') === 'missing') {
        errorOnce(
          'sentry-missing',
          '[blyp/client] Sentry not setup. Continuing without Sentry forwarding.'
        );
      }

      if (
        config.connector &&
        typeof config.connector === 'object' &&
        config.connector.type === 'http' &&
        response.headers.get('x-blyp-http-status') === 'missing'
      ) {
        errorOnce(
          `http-missing:${config.connector.name}`,
          `[blyp/client] HTTP target "${config.connector.name}" was requested but not configured on the server. Continuing without HTTP forwarding.`
        );
      }

      if (
        config.connector &&
        typeof config.connector === 'object' &&
        config.connector.type === 'otlp' &&
        response.headers.get('x-blyp-otlp-status') === 'missing'
      ) {
        errorOnce(
          `otlp-missing:${config.connector.name}`,
          `[blyp/client] OTLP target "${config.connector.name}" was requested but not configured on the server. Continuing without OTLP forwarding.`
        );
      }

      return {
        outcome: 'success',
        transport: 'fetch',
        status: response.status,
      };
    }

    if (isRetryableStatus(response.status)) {
      return {
        outcome: 'retry',
        reason: 'response_status',
        status: response.status,
      };
    }

    return {
      outcome: 'failure',
      reason: 'response_status',
      status: response.status,
    };
  } catch (error) {
    if (canUseBeacon) {
      try {
        if (
          navigator.sendBeacon(
            config.endpoint,
            new Blob([body], { type: 'application/json' })
          )
        ) {
          return {
            outcome: 'success',
            transport: 'beacon',
          };
        }
      } catch {}
    }

    return {
      outcome: 'retry',
      reason: 'network_error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function emitLocalConsole(
  level: 'warn' | 'debug' | 'info' | 'warning' | 'error' | 'critical' | 'success' | 'table',
  message: unknown,
  args: unknown[]
): void {
  if (typeof console === 'undefined') {
    return;
  }

  const normalizedArgs = args.map((entry) => normalizeLogValue(entry));
  const sanitizedArgs = normalizedArgs.map((entry) => sanitizeLogValue(entry, runtimeRedaction));
  const text = sanitizeLogMessage(serializeLogMessage(message), runtimeRedaction);

  switch (level) {
    case 'table':
      console.log(text);
      if (normalizedArgs.length > 0 && typeof console.table === 'function') {
        console.table(sanitizedArgs[0]);
      }
      return;
    case 'warning':
    case 'warn':
      console.warn(text, ...sanitizedArgs);
      return;
    case 'error':
    case 'critical':
      console.error(text, ...sanitizedArgs);
      return;
    case 'debug':
      console.debug(text, ...sanitizedArgs);
      return;
    case 'success':
      console.log(text, ...sanitizedArgs);
      return;
    case 'info':
    default:
      console.info(text, ...sanitizedArgs);
  }
}

function buildClientLogger(config: ClientLoggerConfig, state: ClientLoggerState): ClientLogger {
  const resolvedConfig = {
    endpoint: config.endpoint ?? DEFAULT_CLIENT_LOG_ENDPOINT,
    headers: config.headers,
    credentials: config.credentials ?? 'same-origin',
    transport: config.transport,
    localConsole: config.localConsole ?? true,
    remoteSync: config.remoteSync ?? true,
    connector: config.connector,
    metadata: config.metadata,
    pageContext: config.pageContext ?? 'full',
  };

  const delivery = state.delivery ??
    (
      resolvedConfig.remoteSync &&
      isBrowserRuntime() &&
      typeof fetch === 'function'
        ? createRemoteDeliveryManager({
            runtime: 'browser',
            delivery: config.delivery,
            send: async (event) => {
              if (resolvedConfig.transport) {
                try {
                  return await resolvedConfig.transport(event);
                } catch (error) {
                  return {
                    outcome: 'failure',
                    reason: 'network_error',
                    error: error instanceof Error ? error.message : String(error),
                  };
                }
              }

              return sendRemoteLog(resolvedConfig, event);
            },
            subscribeToResume: (resume) => {
              if (typeof globalThis.addEventListener !== 'function') {
                return;
              }

              const listener = () => {
                resume();
              };

              globalThis.addEventListener('online', listener);

              return () => {
                if (typeof globalThis.removeEventListener === 'function') {
                  globalThis.removeEventListener('online', listener);
                }
              };
            },
          })
        : undefined
    );

  const writeLog = (
    level: 'warn' | 'debug' | 'info' | 'warning' | 'error' | 'critical' | 'success' | 'table',
    message: unknown,
    args: unknown[]
  ): void => {
    if (resolvedConfig.localConsole) {
      emitLocalConsole(level, message, args);
    }

    if (!resolvedConfig.remoteSync) {
      return;
    }

    const normalizedLevel = normalizeClientLogLevel(level);
    const normalizedMessage = sanitizeLogMessage(serializeLogMessage(message), runtimeRedaction);
    const normalizedData = sanitizeLogValue(
      normalizeClientPayloadData(message, args),
      runtimeRedaction
    );
    const metadata = sanitizeLogValue(
      normalizeMetadata(resolvedConfig.metadata),
      runtimeRedaction
    ) as Record<string, unknown> | undefined;
    const pageContext = getBrowserPageContext();
    const payload: ClientLogEvent = {
      type: 'client_log',
      source: 'client',
      id: createRandomId(),
      traceId: state.traceId,
      level: normalizedLevel,
      message: normalizedMessage,
      connector: resolvedConfig.connector,
      data: normalizedData,
      bindings: Object.keys(state.bindings).length > 0
        ? sanitizeLogValue(state.bindings, runtimeRedaction) as Record<string, unknown>
        : undefined,
      clientTimestamp: new Date().toISOString(),
      page: resolvedConfig.pageContext === 'path-only'
        ? { pathname: pageContext.pathname }
        : pageContext,
      browser: getBrowserContext(),
      session: {
        pageId: state.pageId,
        sessionId: state.sessionId,
      },
      metadata,
    };

    delivery?.enqueue(sanitizeLogValue(payload, runtimeRedaction) as ClientLogEvent);
  };

  return {
    debug: (message: unknown, ...args: unknown[]) => {
      writeLog('debug', message, args);
    },
    info: (message: unknown, ...args: unknown[]) => {
      writeLog('info', message, args);
    },
    error: (message: unknown, ...args: unknown[]) => {
      writeLog('error', message, args);
    },
    warn: (message: unknown, ...args: unknown[]) => {
      writeLog('warn', message, args);
    },
    warning: (message: unknown, ...args: unknown[]) => {
      writeLog('warning', message, args);
    },
    success: (message: unknown, ...args: unknown[]) => {
      writeLog('success', message, args);
    },
    critical: (message: unknown, ...args: unknown[]) => {
      writeLog('critical', message, args);
    },
    table: (message: string, data?: unknown) => {
      writeLog('table', message, data === undefined ? [] : [data]);
    },
    child: (bindings: Record<string, unknown>) => {
      return buildClientLogger(config, {
        ...state,
        bindings: {
          ...state.bindings,
          ...bindings,
        },
        traceId: state.traceId,
        delivery,
      });
    },
  };
}

export function createClientLogger(config: ClientLoggerConfig = {}): ClientLogger {
  return buildClientLogger(config, {
    pageId: createRandomId(),
    sessionId: getClientSessionId(),
    bindings: {},
    traceId: config.traceId,
  });
}

export const logger = createClientLogger();

export function resetClientWarningsForTests(): void {
  warnedMessages.clear();
}
