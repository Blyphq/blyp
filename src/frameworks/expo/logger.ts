import {
  type ClientLogEvent,
  createRandomId,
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
import {
  createErrorOnceLogger,
  createWarnOnceLogger,
} from '../../shared/once';
import { isAbsoluteHttpUrl } from '../../shared/validation';
import type {
  ExpoLogLevel,
  ExpoLogger,
  ExpoLoggerConfig,
  ExpoLoggerState,
} from '../../types/frameworks/expo';
import {
  getExpoNetworkSnapshot,
  loadExpoNetworkModule,
  subscribeToExpoNetworkState,
} from './network';

const expoSessionId = createRandomId();
const warnedMessages = new Set<string>();
const warnOnce = createWarnOnceLogger(warnedMessages);
const errorOnce = createErrorOnceLogger(warnedMessages);
const runtimeRedaction = resolveRedactionConfig();

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function resolveHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(headers ?? {}),
  };
}

function emitLocalConsole(level: ExpoLogLevel, message: unknown, args: unknown[]): void {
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

async function sendRemoteLog(
  config: {
    endpoint?: string;
    headers?: Record<string, string>;
    connector?: ExpoLoggerConfig['connector'];
    metadata?: ExpoLoggerConfig['metadata'];
  },
  event: ClientLogEvent
): Promise<DeliveryAttemptResult> {
  if (!isAbsoluteHttpUrl(config.endpoint)) {
    warnOnce(
      'invalid-endpoint',
      '[blyp/expo] `endpoint` must be an absolute http(s) URL. Remote sync skipped.'
    );
    return {
      outcome: 'failure',
      reason: 'invalid_endpoint',
      suppressWarning: true,
    };
  }

  const expoNetworkModule = await loadExpoNetworkModule();
  if (!expoNetworkModule) {
    warnOnce(
      'missing-expo-network',
      '[blyp/expo] Install `expo-network` to enable remote sync in Expo.'
    );
    return {
      outcome: 'failure',
      reason: 'missing_transport',
      suppressWarning: true,
    };
  }

  if (typeof fetch !== 'function') {
    return {
      outcome: 'failure',
      reason: 'missing_transport',
    };
  }

  const network = await getExpoNetworkSnapshot();
  if (network?.isConnected === false || network?.isInternetReachable === false) {
    return {
      outcome: 'retry',
      reason: 'offline',
    };
  }

  const payload: ClientLogEvent = {
    ...event,
    device: {
      runtime: 'expo',
      network,
    },
  };

  try {
    const response = await fetch(config.endpoint, {
      method: 'POST',
      headers: resolveHeaders(config.headers),
      body: JSON.stringify(sanitizeLogValue(payload, runtimeRedaction)),
    });

    if (response.ok) {
      if (config.connector === 'betterstack' && response.headers.get('x-blyp-betterstack-status') === 'missing') {
        errorOnce(
          'missing-betterstack-server-config',
          '[blyp/expo] Better Stack connector requested but not configured on the server. Continuing without Better Stack forwarding.'
        );
      }

      if (config.connector === 'databuddy' && response.headers.get('x-blyp-databuddy-status') === 'missing') {
        errorOnce(
          'missing-databuddy-server-config',
          '[blyp/expo] Databuddy connector requested but not configured on the server. Continuing without Databuddy forwarding.'
        );
      }

      if (config.connector === 'posthog' && response.headers.get('x-blyp-posthog-status') === 'missing') {
        errorOnce(
          'missing-posthog-server-config',
          '[blyp/expo] PostHog connector requested but not configured on the server. Continuing without PostHog forwarding.'
        );
      }

      if (config.connector === 'newrelic' && response.headers.get('x-blyp-newrelic-status') === 'missing') {
        errorOnce('newrelic-missing', '[Blyp] New Relic connector requested but not configured on the server.');
      }

      if (config.connector === 'sentry' && response.headers.get('x-blyp-sentry-status') === 'missing') {
        errorOnce(
          'missing-sentry-server-config',
          '[blyp/expo] Sentry not setup. Continuing without Sentry forwarding.'
        );
      }

      if (
        config.connector &&
        typeof config.connector === 'object' &&
        config.connector.type === 'http' &&
        response.headers.get('x-blyp-http-status') === 'missing'
      ) {
        errorOnce(
          `missing-http-server-config:${config.connector.name}`,
          `[blyp/expo] HTTP target "${config.connector.name}" was requested but not configured on the server. Continuing without HTTP forwarding.`
        );
      }

      if (
        config.connector &&
        typeof config.connector === 'object' &&
        config.connector.type === 'otlp' &&
        response.headers.get('x-blyp-otlp-status') === 'missing'
      ) {
        errorOnce(
          `missing-otlp-server-config:${config.connector.name}`,
          `[blyp/expo] OTLP target "${config.connector.name}" was requested but not configured on the server. Continuing without OTLP forwarding.`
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
    return {
      outcome: 'retry',
      reason: 'network_error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function buildExpoLogger(
  config: ExpoLoggerConfig | undefined,
  state: ExpoLoggerState
): ExpoLogger {
  const resolvedConfig = {
    endpoint: config?.endpoint,
    headers: config?.headers,
    localConsole: config?.localConsole ?? true,
    remoteSync: config?.remoteSync ?? true,
    connector: config?.connector,
    metadata: config?.metadata,
  };

  const delivery = state.delivery ??
    (
      resolvedConfig.remoteSync
        ? createRemoteDeliveryManager({
            runtime: 'expo',
            delivery: config?.delivery,
            send: (event) => sendRemoteLog(resolvedConfig, event),
            subscribeToResume: (resume) => {
              return subscribeToExpoNetworkState((network) => {
                if (network?.isConnected === false || network?.isInternetReachable === false) {
                  return;
                }

                resume();
              });
            },
          })
        : undefined
    );

  const writeLog = (level: ExpoLogLevel, message: unknown, args: unknown[]): void => {
    if (resolvedConfig.localConsole) {
      emitLocalConsole(level, message, args);
    }

    if (!resolvedConfig.remoteSync) {
      return;
    }

    const payload: ClientLogEvent = {
      type: 'client_log',
      source: 'client',
      id: createRandomId(),
      level: normalizeClientLogLevel(level),
      message: sanitizeLogMessage(serializeLogMessage(message), runtimeRedaction),
      connector: resolvedConfig.connector,
      data: sanitizeLogValue(normalizeClientPayloadData(message, args), runtimeRedaction),
      bindings: Object.keys(state.bindings).length > 0
        ? sanitizeLogValue(state.bindings, runtimeRedaction) as Record<string, unknown>
        : undefined,
      clientTimestamp: new Date().toISOString(),
      page: {},
      browser: {},
      device: {
        runtime: 'expo',
      },
      session: {
        pageId: state.pageId,
        sessionId: state.sessionId,
      },
      metadata: sanitizeLogValue(
        normalizeMetadata(resolvedConfig.metadata),
        runtimeRedaction
      ) as Record<string, unknown> | undefined,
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
      return buildExpoLogger(config, {
        ...state,
        bindings: {
          ...state.bindings,
          ...bindings,
        },
        delivery,
      });
    },
  };
}

export function createExpoLogger(config: ExpoLoggerConfig): ExpoLogger {
  return buildExpoLogger(config, {
    pageId: createRandomId(),
    sessionId: expoSessionId,
    bindings: {},
  });
}

export function resetExpoWarningsForTests(): void {
  warnedMessages.clear();
}
