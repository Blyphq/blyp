import { boundedFlush, type FlushOptions, type ConnectorFlushResult, type TelemetryFlushResult } from '../connectors/flush';
import pino from 'pino';
import { createConsoleOutput } from './console-output';
import { loadOptionalModule } from './optional-module';
import { loadPinoPretty } from './pino-pretty-loader';
import { shouldDropRootLogWrite } from '../frameworks/shared/request-context';
import { httpLogOptions } from '../shared/http-log-options';
import { sanitizeLogValue } from '../shared/redaction';
import { type BlypConfig, resolveConfig } from './config';
import {
  buildRecord,
  buildStructuredRecord,
  serializeMessage,
  stripAnsi,
  resolveStructuredWriteLevel,
} from './log-record';
import type { LogRecord } from './file-logger';
import type { LogMethodName } from '../types/core/log-record';
import { createPrimarySink } from './primary-sink';
import type { BlypPrimarySink } from './primary-sink';
import { getRecordType } from '../connectors/shared';
import { ConnectorDeliveryManager } from '../connectors/delivery/manager';
import type { ConnectorBatchDispatchTarget } from '../connectors/delivery/types';
import type { BetterStackSender } from '../types/connectors/betterstack';
import type { DatabuddySender } from '../types/connectors/databuddy';
import type { PostHogSender } from '../types/connectors/posthog';
import type { SentrySender } from '../types/connectors/sentry';
import type { HTTPRegistry } from '../types/connectors/http';
import type { OTLPRegistry } from '../types/connectors/otlp';
import type { ResolvedRedactionConfig } from '../types/core/config';
import { runtime } from './runtime';
import {
  createStructuredLog as createStructuredLogCollector,
} from './structured-log';
import type { StructuredLog, StructuredLogPayload } from '../types/core/structured-log';
import type {
  BlypLogger,
  InternalBlypLogger,
  InternalLoggerSource,
  LoggerFactoryHandle,
  StructuredLogFactoryOptions,
} from '../types/core/logger';

export type { BlypLogger } from '../types/core/logger';

const LOGGER_FACTORY = Symbol('blyp.logger.factory');

export const CUSTOM_LEVELS: Record<string, number> = {
  success: 25,
  info: 30,
  debug: 35,
  table: 37,
  warning: 40,
  error: 50,
  critical: 60,
};

const CONSOLE_LEVELS: Record<LogMethodName, string> = {
  success: 'success',
  critical: 'critical',
  warning: 'warning',
  info: 'info',
  debug: 'debug',
  error: 'error',
  warn: 'warn',
  table: 'debug',
};

const MAGENTA = '\x1b[35m';
const RESET = '\x1b[0m';

interface BetterStackSenderModule {
  createBetterStackSender: (config: BlypConfig) => BetterStackSender;
}

interface DatabuddySenderModule {
  createDatabuddySender: (config: BlypConfig) => DatabuddySender;
}

interface PostHogSenderModule {
  createPostHogSender: (config: BlypConfig) => PostHogSender;
}

interface SentrySenderModule {
  createSentrySender: (config: BlypConfig) => SentrySender;
}

interface HTTPSenderModule {
  createHTTPRegistry: (config: BlypConfig) => HTTPRegistry;
}

interface OTLPSenderModule {
  createOTLPRegistry: (config: BlypConfig) => OTLPRegistry;
}

function isClientLogRecord(record: LogRecord): boolean {
  return getRecordType(record) === 'client_log';
}

function createBetterStackSenderStub(): BetterStackSender {
  return {
    enabled: false,
    ready: false,
    mode: 'auto',
    serviceName: 'blyp-app',
    ingestingHost: undefined,
    status: 'missing',
    errorTracking: {
      enabled: false,
      ready: false,
      status: 'missing',
      dsn: undefined,
      tracesSampleRate: 1,
      environment: undefined,
      release: undefined,
    },
    shouldAutoForwardServerLogs: () => false,
    shouldAutoCaptureExceptions: () => false,
    send: () => {},
    captureException: () => {},
    flush: async () => {},
  };
}

function createDatabuddySenderStub(): DatabuddySender {
  return {
    enabled: false,
    ready: false,
    mode: 'auto',
    status: 'missing',
    shouldAutoForwardServerLogs: () => false,
    shouldAutoCaptureExceptions: () => false,
    send: () => {},
    captureException: () => {},
    flush: async () => {},
  };
}

function createPostHogSenderStub(): PostHogSender {
  return {
    enabled: false,
    ready: false,
    mode: 'auto',
    serviceName: 'blyp-app',
    host: 'https://us.i.posthog.com',
    status: 'missing',
    errorTracking: {
      enabled: false,
      ready: false,
      mode: 'auto',
      status: 'missing',
      enableExceptionAutocapture: false,
    },
    shouldAutoForwardServerLogs: () => false,
    shouldAutoCaptureExceptions: () => false,
    send: () => {},
    captureException: () => {},
    flush: async () => {},
  };
}

function createSentrySenderStub(): SentrySender {
  return {
    enabled: false,
    ready: false,
    mode: 'auto',
    status: 'missing',
    shouldAutoForwardServerLogs: () => false,
    send: () => {},
    flush: async () => {},
  };
}

function createOtlpSenderStub(name: string): import('../types/connectors/otlp').OTLPSender {
  return {
    name,
    enabled: false,
    ready: false,
    mode: 'auto',
    serviceName: 'blyp-app',
    endpoint: undefined,
    status: 'missing',
    send: () => {},
    flush: async () => {},
  };
}

function createHttpSenderStub(name: string): import('../types/connectors/http').HTTPSender {
  return {
    name,
    enabled: false,
    ready: false,
    mode: 'auto',
    serviceName: 'blyp-app',
    endpoint: undefined,
    status: 'missing',
    send: () => {},
    flush: async () => {},
  };
}

function createHTTPRegistryStub(): HTTPRegistry {
  return {
    get: (name: string) => createHttpSenderStub(name),
    getAutoForwardTargets: () => [],
    send: () => {},
    flush: async () => {},
  };
}

function createOTLPRegistryStub(): OTLPRegistry {
  return {
    get: (name: string) => createOtlpSenderStub(name),
    getAutoForwardTargets: () => [],
    send: () => {},
    flush: async () => {},
  };
}

function createBetterStackSenderForConfig(config: BlypConfig): BetterStackSender {
  if (!config.connectors?.betterstack?.enabled) {
    return createBetterStackSenderStub();
  }

  return loadOptionalModule<BetterStackSenderModule>(
    'betterstack',
    ['@logtail/node', '@sentry/node'],
    '@blyp/core/betterstack',
    '../connectors/betterstack'
  ).createBetterStackSender(config);
}

function createDatabuddySenderForConfig(config: BlypConfig): DatabuddySender {
  if (!config.connectors?.databuddy?.enabled) {
    return createDatabuddySenderStub();
  }

  return loadOptionalModule<DatabuddySenderModule>(
    'databuddy',
    ['@databuddy/sdk'],
    '@blyp/core/databuddy',
    '../connectors/databuddy'
  ).createDatabuddySender(config);
}

function createPostHogSenderForConfig(config: BlypConfig): PostHogSender {
  if (!config.connectors?.posthog?.enabled || !config.connectors.posthog.projectKey?.trim()) {
    return createPostHogSenderStub();
  }

  return loadOptionalModule<PostHogSenderModule>(
    'posthog',
    [
      'posthog-node',
      '@opentelemetry/api-logs',
      '@opentelemetry/exporter-logs-otlp-http',
      '@opentelemetry/resources',
      '@opentelemetry/sdk-logs',
    ],
    '@blyp/core/posthog',
    '../connectors/posthog/sender'
  ).createPostHogSender(config);
}

function createSentrySenderForConfig(config: BlypConfig): SentrySender {
  if (!config.connectors?.sentry?.enabled) {
    return createSentrySenderStub();
  }

  try {
    return loadOptionalModule<SentrySenderModule>(
      'sentry',
      ['@sentry/node'],
      '@blyp/core/sentry',
      '../connectors/sentry/sender'
    ).createSentrySender(config);
  } catch (error) {
    if (!config.connectors.sentry.dsn?.trim() && error instanceof Error &&
        error.message.startsWith('[Blyp] Optional connector dependencies missing')) {
      return createSentrySenderStub();
    }
    throw error;
  }
}

function createHTTPRegistryForConfig(config: BlypConfig): HTTPRegistry {
  if (!config.connectors?.http?.some((connector) => connector.enabled)) {
    return createHTTPRegistryStub();
  }

  return loadOptionalModule<HTTPSenderModule>(
    'http',
    [],
    '@blyp/core/http',
    '../connectors/http'
  ).createHTTPRegistry(config);
}

function createOTLPRegistryForConfig(config: BlypConfig): OTLPRegistry {
  if (!config.connectors?.otlp?.some((connector) => connector.enabled)) {
    return createOTLPRegistryStub();
  }

  return loadOptionalModule<OTLPSenderModule>(
    'otlp',
    [
      '@opentelemetry/api-logs',
      '@opentelemetry/exporter-logs-otlp-http',
      '@opentelemetry/resources',
      '@opentelemetry/sdk-logs',
    ],
    '@blyp/core/otlp',
    '../connectors/otlp'
  ).createOTLPRegistry(config);
}

function summarizeClientConsoleData(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }

  const record = data as {
    data?: unknown;
    metadata?: unknown;
    page?: { pathname?: unknown; url?: unknown };
  };
  const summary: Record<string, unknown> = {};

  if (record.data !== undefined) {
    summary.data = record.data;
  }

  const pathname = typeof record.page?.pathname === 'string'
    ? record.page.pathname
    : undefined;
  const url = typeof record.page?.url === 'string'
    ? record.page.url
    : undefined;

  if (pathname || url) {
    summary.page = pathname ?? url;
  }

  if (record.metadata !== undefined) {
    summary.metadata = record.metadata;
  }

  return Object.keys(summary).length > 0 ? summary : null;
}

function getConsoleDataPayload(data: unknown): { hidden: boolean; value?: unknown } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { hidden: false, value: data };
  }

  const record = data as { type?: unknown };
  if (record.type === 'http_request' || record.type === 'http_error') {
    return { hidden: true };
  }

  if (record.type === 'client_log') {
    const summary = summarizeClientConsoleData(data);
    if (!summary) {
      return { hidden: true };
    }

    return {
      hidden: false,
      value: summary,
    };
  }

  return { hidden: false, value: data };
}

function createPinoLogger(config: BlypConfig, output: ReturnType<typeof createConsoleOutput>) {
  if (config.pretty) {
    const pinoPretty = loadPinoPretty();
    // Format synchronously so the final write is part of the same flush
    // barrier as JSON, even when the transport is backpressured.
    const pretty = pinoPretty.prettyFactory({
      customLevels: { ...pino.levels.values, ...CUSTOM_LEVELS },
      colorize: true,
      translateTime: 'SYS:HH:MM:ss',
      ignore: 'pid,hostname,caller',
      customColors: {
        success: 'green',
        critical: 'red bold',
        info: 'blue',
        warning: 'yellow',
        error: 'red',
        debug: 'cyan',
        table: 'cyan',
      },
      messageFormat: (log: Record<string, unknown>, messageKey: string) => {
        const message = String(log[messageKey] ?? '');
        const caller = typeof log.caller === 'string' ? log.caller.trim() : '';

        if (!caller) {
          return message;
        }

        return `${message} ${MAGENTA}${caller}${RESET}`;
      },
    });
    return pino(
      {
        level: config.level,
        customLevels: CUSTOM_LEVELS,
      },
      {
        write(line: string) {
          const formatted = pretty(line);
          if (formatted) output.write(formatted);
        },
      }
    );
  }

  return pino({
    level: config.level,
    customLevels: CUSTOM_LEVELS,
  }, output);
}

function getLoggerFactory(logger: BlypLogger): LoggerFactoryHandle {
  const factory = (logger as InternalBlypLogger)[LOGGER_FACTORY];
  if (!factory) {
    throw new Error('Unsupported Blyp logger instance');
  }

  return factory;
}

export function beforeLoggerShutdown(logger: BlypLogger, wait: () => Promise<void>): void {
  getLoggerFactory(logger).beforeShutdown(wait);
}

export function getPostHogSender(logger: BlypLogger): PostHogSender {
  return getLoggerFactory(logger).posthog;
}

export function getBetterStackSender(logger: BlypLogger): BetterStackSender {
  return getLoggerFactory(logger).betterstack;
}

export function getDatabuddySender(logger: BlypLogger): DatabuddySender {
  return getLoggerFactory(logger).databuddy;
}

export function tryGetPostHogSender(logger: unknown): PostHogSender | null {
  try {
    return getPostHogSender(logger as BlypLogger);
  } catch {
    return null;
  }
}

export function tryGetBetterStackSender(logger: unknown): BetterStackSender | null {
  try {
    return getBetterStackSender(logger as BlypLogger);
  } catch {
    return null;
  }
}

export function tryGetDatabuddySender(logger: unknown): DatabuddySender | null {
  try {
    return getDatabuddySender(logger as BlypLogger);
  } catch {
    return null;
  }
}

export function getSentrySender(logger: BlypLogger): SentrySender {
  return getLoggerFactory(logger).sentry;
}

export function getHttpRegistry(logger: BlypLogger): HTTPRegistry {
  return getLoggerFactory(logger).http;
}

export function getOtlpRegistry(logger: BlypLogger): OTLPRegistry {
  return getLoggerFactory(logger).otlp;
}

export function getRedactionConfig(logger: BlypLogger): ResolvedRedactionConfig {
  try {
    return getLoggerFactory(logger).redact;
  } catch {
    return resolveConfig().redact;
  }
}

export function attachLoggerInternals<T extends BlypLogger>(target: T, source: BlypLogger): T {
  const factory = getLoggerFactory(source);
  Object.defineProperty(target, LOGGER_FACTORY, {
    value: factory,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return target;
}

export function createLoggerWithSource(
  logger: BlypLogger,
  source: InternalLoggerSource
): BlypLogger {
  const factory = getLoggerFactory(logger);
  return factory.create(source, factory.bindings);
}

export function createStructuredLogForLogger(
  logger: BlypLogger,
  groupId: string,
  options: StructuredLogFactoryOptions = {}
): StructuredLog {
  const factory = getLoggerFactory(logger);

  return createStructuredLogCollector(groupId, {
    initialFields: options.initialFields,
    resolveDefaultFields: () => ({
      ...factory.bindings,
      ...(options.resolveDefaultFields?.() ?? {}),
    }),
    write: (payload, message) => {
      factory.writeStructured(payload, message, 'structured-flush');
    },
    onCreate: options.onCreate,
    onEmit: options.onEmit,
    redact: options.redact ?? factory.redact,
  });
}

function maybeSendToPostHog(
  posthog: PostHogSender,
  record: ReturnType<typeof buildRecord> | ReturnType<typeof buildStructuredRecord>
): void {
  if (isClientLogRecord(record)) {
    return;
  }

  if (!posthog.shouldAutoForwardServerLogs()) {
    if (posthog.enabled && !posthog.ready) {
      posthog.send(record, { source: 'server', warnIfUnavailable: true });
    }
    return;
  }

  posthog.send(record, { source: 'server', warnIfUnavailable: true });
}

function maybeSendToBetterStack(
  betterstack: BetterStackSender,
  record: ReturnType<typeof buildRecord> | ReturnType<typeof buildStructuredRecord>
): void {
  if (isClientLogRecord(record)) {
    return;
  }

  if (!betterstack.shouldAutoForwardServerLogs()) {
    if (betterstack.enabled && !betterstack.ready) {
      betterstack.send(record, { source: 'server', warnIfUnavailable: true });
    }
    return;
  }

  betterstack.send(record, { source: 'server', warnIfUnavailable: true });
}

function maybeSendToDatabuddy(
  databuddy: DatabuddySender,
  record: ReturnType<typeof buildRecord> | ReturnType<typeof buildStructuredRecord>
): void {
  if (isClientLogRecord(record)) {
    return;
  }

  if (!databuddy.shouldAutoForwardServerLogs()) {
    if (databuddy.enabled && !databuddy.ready) {
      databuddy.send(record, { source: 'server', warnIfUnavailable: true });
    }
    return;
  }

  databuddy.send(record, { source: 'server', warnIfUnavailable: true });
}

function maybeSendToSentry(
  sentry: SentrySender,
  record: ReturnType<typeof buildRecord> | ReturnType<typeof buildStructuredRecord>
): void {
  if (isClientLogRecord(record)) {
    return;
  }

  if (!sentry.shouldAutoForwardServerLogs()) {
    if (sentry.enabled && !sentry.ready) {
      sentry.send(record, { source: 'server', warnIfUnavailable: true });
    }
    return;
  }

  sentry.send(record, { source: 'server', warnIfUnavailable: true });
}

function maybeSendToOTLP(
  otlp: OTLPRegistry,
  record: ReturnType<typeof buildRecord> | ReturnType<typeof buildStructuredRecord>
): void {
  if (isClientLogRecord(record)) {
    return;
  }

  for (const sender of otlp.getAutoForwardTargets()) {
    sender.send(record, { source: 'server', warnIfUnavailable: true });
  }
}

function maybeSendToHTTP(
  http: HTTPRegistry,
  record: ReturnType<typeof buildRecord> | ReturnType<typeof buildStructuredRecord>
): void {
  if (isClientLogRecord(record)) {
    return;
  }

  for (const sender of http.getAutoForwardTargets()) {
    sender.send(record, { source: 'server', warnIfUnavailable: true });
  }
}

function createLoggerInstance(
  rootRawLogger: any,
  sink: BlypPrimarySink,
  connectorDelivery: ConnectorDeliveryManager | null,
  betterstack: BetterStackSender,
  databuddy: DatabuddySender,
  posthog: PostHogSender,
  sentry: SentrySender,
  http: HTTPRegistry,
  otlp: OTLPRegistry,
  redact: ResolvedRedactionConfig,
  pretty: boolean,
  bindings: Record<string, unknown>,
  source: InternalLoggerSource,
  lifecycle: {
    consoleOnly: boolean;
    output: ReturnType<typeof createConsoleOutput>;
    beforeShutdown?: () => Promise<void>;
    shutdown?: Promise<TelemetryFlushResult>;
  }
): BlypLogger {
  const rawLogger = Object.keys(bindings).length > 0
    ? rootRawLogger.child(bindings)
    : rootRawLogger;

  const writeRecord = (
    level: LogMethodName,
    message: unknown,
    args: unknown[],
    writeSource: InternalLoggerSource = source
  ): void => {
    if (writeSource === 'root' && shouldDropRootLogWrite()) {
      return;
    }

    const request = httpLogOptions(args[0]);
    // Minimal access lines need no timestamp, caller, auth or span snapshot when
    // there is no record consumer. Error and manual logs keep the normal path.
    const consoleOnly = lifecycle.consoleOnly && request?.minimal && level === 'info' && args.length === 1;
    const record = consoleOnly ? undefined : buildRecord(level, message, args, bindings, redact, !request?.minimal);
    let consoleMessage = record ? record.message : stripAnsi(serializeMessage(message, redact));
    const payload: Record<string, unknown> = { caller: record?.caller };
    if (request) {
      const data = (record ? record.data : args[0]) as Record<string, unknown>;
      if (request.consoleKeys.length && data && typeof data === 'object') {
        const keys = request.consoleKeys;
        const selected = keys.length === 1 && Object.hasOwn(data, keys[0]!)
          ? { [keys[0]!]: data[keys[0]!] }
          : Object.fromEntries(keys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
        // Preserve top-level keys for path redaction. Persisted records are already sanitized.
        const props = record ? selected : sanitizeLogValue(selected, redact);
        if (pretty) {
          consoleMessage += ` ${JSON.stringify(props, (_, value) => typeof value === 'bigint' ? String(value) : value)}`;
        } else {
          payload.data = props;
        }
      }
    } else {
      const consoleData = getConsoleDataPayload(record?.data);
      if (!consoleData.hidden && consoleData.value !== undefined) {
        payload.data = consoleData.value;
      }
    }

    // Blyp's custom debug threshold is above info. Keep the request visible
    // there without changing the record level in files or connectors.
    const consoleMethod = request && level === 'info' && rawLogger.level === 'debug'
      ? 'debug'
      : CONSOLE_LEVELS[level];
    const boundLogger = rawLogger as Record<string, (payload: unknown, message: string) => void>;
    const logMethod =
      boundLogger[consoleMethod] ??
      boundLogger.info ??
      ((_payload: unknown, _message: string) => {});

    (logMethod as (this: unknown, payload: unknown, message: string) => void).call(
      rawLogger,
      payload,
      consoleMessage
    );
    if (!record) return;
    sink.write(record);
    maybeSendToBetterStack(betterstack, record);
    maybeSendToDatabuddy(databuddy, record);
    maybeSendToPostHog(posthog, record);
    maybeSendToSentry(sentry, record);
    maybeSendToHTTP(http, record);
    maybeSendToOTLP(otlp, record);
  };

  const writeStructuredRecord = (
    payload: StructuredLogPayload,
    message: string,
    writeSource: InternalLoggerSource = 'structured-flush'
  ): void => {
    const level = resolveStructuredWriteLevel(payload.level);
    const record = buildStructuredRecord(level, message, payload, bindings, redact);
    const consoleMethod = CONSOLE_LEVELS[level];
    const boundLogger = rawLogger as Record<string, (payload: unknown, message: string) => void>;
    const logMethod =
      boundLogger[consoleMethod] ??
      boundLogger.info ??
      ((_payload: unknown, _message: string) => {});

    (logMethod as (this: unknown, payload: unknown, message: string) => void).call(
      rawLogger,
      {
        caller: record.caller,
        ...record,
      },
      record.message
    );

    if (writeSource !== 'root' || !shouldDropRootLogWrite()) {
      sink.write(record);
    }

    maybeSendToBetterStack(betterstack, record);
    maybeSendToDatabuddy(databuddy, record);
    maybeSendToPostHog(posthog, record);
    maybeSendToSentry(sentry, record);
    maybeSendToHTTP(http, record);
    maybeSendToOTLP(otlp, record);
  };

  const flushAll = async (options: FlushOptions = {}): Promise<TelemetryFlushResult> => {
    // Start every barrier before awaiting sinks, so pre-existing connector work is included.
    const destinations: Record<string, ConnectorFlushResult> = {};
    const deliveryBarrier = Promise.resolve().then(() => connectorDelivery?.flush());
    const tasks = {
      console: () => lifecycle.output.flush(),
      sink: () => sink.flush(),
      delivery: () => deliveryBarrier,
      betterstack: () => betterstack.flush(),
      databuddy: () => databuddy.flush(),
      posthog: () => posthog.flush(options),
      sentry: () => sentry.flush(options),
      http: () => http.flush(),
      otlp: async () => { await deliveryBarrier; await otlp.flush(); },
    };
    await Promise.all(Object.entries(tasks).map(async ([name, task]) => {
      const report: { value?: ConnectorFlushResult } = {};
      const bounded = await boundedFlush(async () => { const result = await task(); if (result) report.value = result; }, options);
      destinations[name] = report.value ?? bounded;
    }));
    const statuses = Object.values(destinations).map(value => value.status);
    return { status: statuses.includes('timed_out') ? 'timed_out' : statuses.includes('failed') ? 'failed' : 'delivered', destinations };
  };

  const logger: InternalBlypLogger = {
    success: (message: unknown, ...args: unknown[]) => {
      writeRecord('success', message, args);
    },

    critical: (message: unknown, ...args: unknown[]) => {
      writeRecord('critical', message, args);
    },

    warning: (message: unknown, ...args: unknown[]) => {
      writeRecord('warning', message, args);
    },

    info: (message: unknown, ...args: unknown[]) => {
      writeRecord('info', message, args);
    },

    debug: (message: unknown, ...args: unknown[]) => {
      writeRecord('debug', message, args);
    },

    error: (message: unknown, ...args: unknown[]) => {
      writeRecord('error', message, args);
    },

    warn: (message: unknown, ...args: unknown[]) => {
      writeRecord('warn', message, args);
    },

    table: (message: string, data?: unknown) => {
      if (data && typeof data === 'object' && runtime.env.get('NODE_ENV') !== 'production') {
        console.log('TABLE:', message);
        console.table(sanitizeLogValue(data, redact));
      }
      writeRecord('table', message, data === undefined ? [] : [data]);
    },

    flush: options => flushAll(options),
    shutdown: (options = {}) => lifecycle.shutdown ??= (async () => {
      const start = Date.now();
      const budget = () => ({ timeoutMs: Math.max(0, (options.timeoutMs ?? 5000) - (Date.now() - start)) });
      const requests = lifecycle.beforeShutdown && await boundedFlush(lifecycle.beforeShutdown, options);
      const result = await flushAll(requests ? budget() : options);
      if (requests) result.destinations.requests = requests;
      const remaining = budget();
      const teardown = await boundedFlush(async () => {
        const closed = await Promise.allSettled([
          () => sink.shutdown(), () => connectorDelivery?.shutdown(), () => otlp.shutdown?.(),
          () => posthog.shutdown?.(remaining), () => sentry.shutdown?.(remaining),
        ].map(close => Promise.resolve().then(close)));
        for (const [index, value] of closed.entries()) {
          if (index >= 3 && value.status === 'fulfilled' && value.value) {
            const destination = index === 3 ? 'posthog' : 'sentry';
            if (result.destinations[destination]?.status === 'delivered' || value.value.status === 'timed_out') result.destinations[destination] = value.value as ConnectorFlushResult;
          }
        }
        const rejected = closed.find(value => value.status === 'rejected');
        if (rejected?.status === 'rejected') throw rejected.reason;
      }, remaining);
      result.destinations.shutdown = teardown;
      const statuses = Object.values(result.destinations).map(value => value.status);
      result.status = statuses.includes('timed_out') ? 'timed_out' : statuses.includes('failed') ? 'failed' : 'delivered';
      return result;
    })(),

    createStructuredLog: (
      groupId: string,
      initial?: Record<string, unknown>
    ): StructuredLog => {
      return createStructuredLogForLogger(logger, groupId, {
        initialFields: initial,
      });
    },

    child: (childBindings: Record<string, unknown>) => {
      const mergedBindings = { ...bindings, ...childBindings };
      return createLoggerInstance(
        rootRawLogger,
        sink,
        connectorDelivery,
        betterstack,
        databuddy,
        posthog,
        sentry,
        http,
        otlp,
        redact,
        pretty,
        mergedBindings,
        source,
        lifecycle
      );
    },

    [LOGGER_FACTORY]: {
      bindings,
      beforeShutdown: wait => { lifecycle.beforeShutdown = wait; },
      betterstack,
      databuddy,
      posthog,
      sentry,
      http,
      otlp,
      redact,
      sink,
      create: (
        nextSource: InternalLoggerSource,
        nextBindings: Record<string, unknown> = bindings
      ) => {
        return createLoggerInstance(
          rootRawLogger,
          sink,
          connectorDelivery,
          betterstack,
          databuddy,
          posthog,
          sentry,
          http,
          otlp,
          redact,
          pretty,
          nextBindings,
          nextSource,
          lifecycle
        );
      },
      writeStructured: (
        payload: StructuredLogPayload,
        message: string,
        nextSource: InternalLoggerSource = 'structured-flush'
      ) => {
        writeStructuredRecord(payload, message, nextSource);
      },
    },
  };

  return logger;
}

let loggerInstance: BlypLogger | null = null;

export function createBaseLogger(config?: Partial<BlypConfig>): BlypLogger {
  if (config === undefined && loggerInstance) {
    return loggerInstance;
  }

  const resolvedConfig = resolveConfig(config);
  const output = createConsoleOutput();
  const rawLogger = createPinoLogger(resolvedConfig, output);
  const sink = createPrimarySink(resolvedConfig);
  const betterstack = createBetterStackSenderForConfig(resolvedConfig);
  const databuddy = createDatabuddySenderForConfig(resolvedConfig);
  const posthog = createPostHogSenderForConfig(resolvedConfig);
  const sentry = createSentrySenderForConfig(resolvedConfig);
  const http = createHTTPRegistryForConfig(resolvedConfig);
  const otlp = createOTLPRegistryForConfig(resolvedConfig);
  const connectorDelivery = resolvedConfig.connectors.delivery.enabled
    ? new ConnectorDeliveryManager(resolvedConfig.connectors.delivery)
    : null;

  if (connectorDelivery) {
    connectorDelivery.bindTarget(betterstack as unknown as ConnectorBatchDispatchTarget);
    connectorDelivery.bindTarget(databuddy as unknown as ConnectorBatchDispatchTarget);
    connectorDelivery.bindTarget(posthog as unknown as ConnectorBatchDispatchTarget);
    connectorDelivery.bindTarget(sentry as unknown as ConnectorBatchDispatchTarget);

    for (const sender of http.getAutoForwardTargets()) {
      connectorDelivery.bindTarget(sender as unknown as ConnectorBatchDispatchTarget);
    }

    for (const sender of otlp.getAutoForwardTargets()) {
      connectorDelivery.bindTarget(sender as unknown as ConnectorBatchDispatchTarget);
    }
  }

  const instance = createLoggerInstance(
    rawLogger,
    sink,
    connectorDelivery,
    betterstack,
    databuddy,
    posthog,
    sentry,
    http,
    otlp,
    resolvedConfig.redact,
    resolvedConfig.pretty,
    {},
    'root',
    {
      output,
      consoleOnly: (resolvedConfig.destination === 'none' ||
        (resolvedConfig.destination === 'file' && resolvedConfig.file?.enabled === false)) &&
        !betterstack.enabled && !databuddy.enabled && !posthog.enabled && !sentry.enabled &&
        !resolvedConfig.connectors.http?.some(target => target.enabled) &&
        !resolvedConfig.connectors.otlp?.some(target => target.enabled),
    }
  );

  if (config === undefined) {
    loggerInstance = instance;
  }

  return instance;
}

/** Keep entrypoint imports and module introspection free of logger side effects. */
export function createLazyLogger<T extends BlypLogger>(resolve: () => T): T {
  const methods = new Set(['debug', 'info', 'error', 'warn', 'warning', 'success', 'critical', 'table', 'flush', 'shutdown', 'createStructuredLog', 'child']);
  return new Proxy({} as T, {
    get(_target, key) {
      if (key !== LOGGER_FACTORY && (typeof key !== 'string' || !methods.has(key))) return undefined;
      const instance = resolve();
      const value = Reflect.get(instance, key);
      return typeof value === 'function' ? value.bind(instance) : value;
    },
  });
}

export const logger = createLazyLogger(() => createBaseLogger());
