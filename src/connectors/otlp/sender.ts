import { context, trace } from '@opentelemetry/api';
import { loadOptionalModule } from '../../core/optional-module';
import { validOtelContext } from '../newrelic/context';
import { limitNewRelicAttributes } from '../newrelic/attributes';
import { createNewRelicLogTransport } from '../newrelic/log-transport';
import { NewRelicDeliveryError } from '../newrelic/http-transport';
import { sanitizeLogValue, resolveRedactionConfig } from '../../shared/redaction';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
import type {
  BlypConfig,
  OTLPConnectorConfig,
  ResolvedOTLPConnectorConfig,
} from '../../core/config';
import type { LogRecord } from '../../core/file-logger';
import { serializeLogRecord } from '../../core/file-logger';
import type {
  ConnectorBatchDispatchTarget,
  ConnectorDeliveryBinder,
} from '../delivery/types';
import {
  CONNECTOR_BATCH_DISPATCH,
  CONNECTOR_DELIVERY_BINDER,
  type ConnectorDispatchResult,
} from '../delivery/types';
import { createErrorOnceLogger } from '../../shared/once';
import { isAbsoluteHttpUrl } from '../../shared/validation';
import type {
  OTLPLogSource,
  OTLPNormalizedRecord,
  OTLPRegistry,
  OTLPSendOptions,
  OTLPSender,
  OTLPTestHooks,
  OTLPTransport,
} from '../../types/connectors/otlp';
import {
  getClientPageField,
  getClientSessionField,
  getField,
  getRecordType,
  isBlypConfig,
} from '../shared';

const warnedKeys = new Set<string>();
let testHooks: OTLPTestHooks = {};
const warnOnce = createErrorOnceLogger(warnedKeys);

export function normalizeOTLPRecord(
  record: LogRecord,
  connector: ResolvedOTLPConnectorConfig,
  source: OTLPLogSource = 'server',
  linkingMetadata?: Record<string, string>
): OTLPNormalizedRecord {
  if (connector.newRelic) record = sanitizeLogValue(record, connector.redaction ?? resolveRedactionConfig()) as LogRecord;
  const severity = resolveSeverity(record.level);
  const body = typeof record.message === 'string' ? record.message : String(record.message);
  const recordType = getRecordType(record);
  const caller = typeof record.caller === 'string' ? record.caller : undefined;
  const groupId = getField<string>(record, 'groupId');
  const traceId = getField<string>(record, 'traceId');
  const method = getField<string>(record, 'method');
  const path = getField<string>(record, 'path');
  const status = getField<number>(record, 'status');
  const duration = getField<number>(record, 'duration');
  const pagePath = getClientPageField(record, 'pathname');
  const pageUrl = getClientPageField(record, 'url');
  const sessionId = getClientSessionField(record, 'sessionId');
  const pageId = getClientSessionField(record, 'pageId');

  const attributes: Record<string, unknown> = {
    'blyp.level': record.level,
    'blyp.source': source,
    'blyp.payload': serializeLogRecord(record),
  };

  const ifTruthy: Array<[string, unknown]> = [
    ['blyp.type', recordType],
    ['blyp.caller', caller],
    ['blyp.group_id', groupId],
    ['blyp.trace_id', traceId],
    ['http.method', method],
    ['url.path', path],
    ['client.page_path', pagePath],
    ['client.page_url', pageUrl],
    ['client.session_id', sessionId],
    ['client.page_id', pageId],
  ];
  const ifDefined: Array<[string, unknown]> = [
    ['http.status_code', status],
    ['blyp.duration_ms', duration],
  ];
  for (const [k, v] of ifTruthy) if (v) attributes[k] = v;
  for (const [k, v] of ifDefined) if (v !== undefined) attributes[k] = v;

  const error = getRecordError(record);
  if (error) {
    if (error.name) attributes['error.class'] = error.name;
    if (error.message) attributes['error.message'] = error.message;
    if (error.stack) attributes['error.stack'] = error.stack;
  }
  const spanContext = validOtelContext(record.otelContext) ? record.otelContext : undefined;
  return {
    timestamp: record.timestamp, spanContext,
    body,
    severityText: severity.text,
    severityNumber: severity.number,
    attributes: connector.newRelic ? limitNewRelicAttributes({ ...linkingMetadata, ...attributes }, 128, connector.redaction) : attributes,
    resourceAttributes: {
      ...(connector.newRelic ? limitNewRelicAttributes(connector.resourceAttributes ?? {}, 64, connector.redaction) : connector.resourceAttributes),
      'service.name': connector.serviceName,
    },
  };
}

function resolveSeverity(level: string): { text: string; number: SeverityNumber } {
  switch (level) {
    case 'debug':
      return { text: 'debug', number: SeverityNumber.DEBUG };
    case 'warning':
    case 'warn':
      return { text: 'warn', number: SeverityNumber.WARN };
    case 'error':
      return { text: 'error', number: SeverityNumber.ERROR };
    case 'critical':
      return { text: 'fatal', number: SeverityNumber.FATAL };
    case 'success':
    case 'table':
    case 'info':
    default:
      return { text: 'info', number: SeverityNumber.INFO };
  }
}

function getRecordError(record: LogRecord): { name?: string; message?: string; stack?: string } | undefined {
  const error = record.error ?? (record.data as { error?: unknown } | undefined)?.error;
  return error && typeof error === 'object' ? error as { name?: string; message?: string; stack?: string } : undefined;
}

function resolveTransportHeaders(
  connector: ResolvedOTLPConnectorConfig
): Record<string, string> {
  const headers = {
    ...(connector.headers ?? {}),
  };

  if (headers.Authorization === undefined && connector.auth) {
    headers.Authorization = connector.auth;
  }

  return headers;
}

function createDefaultTransport(
  connector: ResolvedOTLPConnectorConfig
): OTLPTransport {
  if (connector.newRelic) {
    if (connector.logOptions?.protocol !== 'http/protobuf' || connector.logOptions.transport === 'log-api') return createNewRelicLogTransport(connector);
    const { ProtobufLogsSerializer } = loadOptionalModule<typeof import('@opentelemetry/otlp-transformer')>('otel-transformer', ['@opentelemetry/otlp-transformer'], '@opentelemetry/otlp-transformer');
    const hrTime = (timestamp: number): [number, number] => [Math.floor(timestamp / 1000), Math.round((timestamp % 1000) * 1_000_000)];
    return createNewRelicLogTransport(connector, {
      contentType: 'application/x-protobuf',
      encode(records) {
        return ProtobufLogsSerializer.serializeRequest(records.map(record => ({
          hrTime: hrTime(Date.parse(record.timestamp ?? '') || Date.now()), hrTimeObserved: hrTime(Date.now()),
          spanContext: record.spanContext, body: record.body, severityNumber: record.severityNumber, severityText: record.severityText,
          attributes: record.attributes as never, resource: resourceFromAttributes(record.resourceAttributes as never),
          instrumentationScope: { name: 'blyp.newrelic' }, droppedAttributesCount: 0,
        })))!;
      },
      validateResponse(bytes) {
        if (!bytes.length) return;
        const response = ProtobufLogsSerializer.deserializeResponse(bytes);
        if (Number(response.partialSuccess?.rejectedLogRecords ?? 0) > 0) throw new NewRelicDeliveryError(200);
      },
    });
  }
  const Exporter = OTLPLogExporter;
  const exporter = new Exporter({
    url: connector.endpoint,
    headers: resolveTransportHeaders(connector),
    timeoutMillis: connector.logOptions?.timeoutMs ?? 5000,
    compression: 'gzip' as never,
  });
  const provider = new LoggerProvider({
    resource: resourceFromAttributes({
      ...connector.resourceAttributes,
      'service.name': connector.serviceName,
    }),
    processors: [new BatchLogRecordProcessor(exporter)],
  });
  const logger = provider.getLogger(`blyp-otlp:${connector.name}`);

  return {
    emit(payload: OTLPNormalizedRecord) {
      logger.emit({
        timestamp: payload.timestamp ? new Date(payload.timestamp) : undefined,
        context: payload.spanContext ? trace.setSpanContext(context.active(), payload.spanContext) : undefined,
        body: payload.body,
        severityText: payload.severityText,
        severityNumber: payload.severityNumber,
        attributes: payload.attributes as never,
      });
    },
    flush() {
      return provider.forceFlush();
    },
    shutdown() {
      return provider.shutdown();
    },
  };
}

function resolveConnectors(
  config: BlypConfig | ResolvedOTLPConnectorConfig[] | OTLPConnectorConfig[]
): ResolvedOTLPConnectorConfig[] {
  const connectors = isBlypConfig(config)
    ? (config.connectors?.otlp ?? [])
    : config;

  return connectors.map((connector) => {
    const headers = {
      ...(connector.headers ?? {}),
    };
    const enabled = connector.enabled ?? false;
    const endpoint = connector.endpoint;
    const explicitReady =
      'ready' in connector && typeof connector.ready === 'boolean'
        ? connector.ready
        : undefined;
    const ready =
      (explicitReady ?? (enabled && isAbsoluteHttpUrl(endpoint))) &&
      isAbsoluteHttpUrl(endpoint);

    return {
      redaction: isBlypConfig(config) ? resolveRedactionConfig(config.redact) : undefined,
      resourceAttributes: connector.resourceAttributes, logOptions: connector.logOptions,
      getLinkingMetadata: connector.getLinkingMetadata, newRelic: connector.newRelic,
      name: connector.name,
      enabled,
      mode: connector.mode ?? 'auto',
      endpoint,
      headers,
      auth: connector.auth,
      serviceName: connector.serviceName ?? 'blyp-app',
      ready,
      status: ready ? 'enabled' : 'missing',
    };
  });
}

function createUnavailableSender(
  name: string,
  connector?: Partial<ResolvedOTLPConnectorConfig>
): OTLPSender {
  const senderName = name || connector?.name || 'otlp';
  const key = `${senderName}:${connector?.serviceName ?? 'blyp-app'}:${connector?.endpoint ?? 'missing'}`;

  const emitUnavailableWarning = (): void => {
    warnOnce(
      `otlp-unavailable:${key}`,
      `[Blyp] OTLP target "${senderName}" is not configured or not ready. Skipping OTLP delivery.`
    );
  };

  const sender = {
    name: senderName,
    enabled: connector?.enabled ?? false,
    ready: false,
    mode: connector?.mode ?? 'auto',
    serviceName: connector?.serviceName ?? 'blyp-app',
    endpoint: connector?.endpoint,
    status: 'missing',
    send(_record: LogRecord, options: OTLPSendOptions = {}) {
      if (options.warnIfUnavailable) {
        emitUnavailableWarning();
      }
    },
    async flush() {},
    [CONNECTOR_BATCH_DISPATCH]: {
      dispatchKey: `otlp:${senderName}`,
      dispatch: async () => ({
        ok: false,
        retryable: false,
        error: `OTLP target "${senderName}" is unavailable.`,
      }),
    },
    [CONNECTOR_DELIVERY_BINDER](_binder: ConnectorDeliveryBinder | null) {},
  } as OTLPSender & ConnectorBatchDispatchTarget;

  return sender;
}

function createSender(connector: ResolvedOTLPConnectorConfig): OTLPSender {
  if (!connector.ready || !connector.endpoint) {
    return createUnavailableSender(connector.name, connector);
  }

  const key = `${connector.name}:${connector.serviceName}:${connector.endpoint}:${connector.mode}`;
  const transportConnector: ResolvedOTLPConnectorConfig = {
    ...connector,
    headers: resolveTransportHeaders(connector),
  };
  const transport =
    testHooks.createTransport?.(transportConnector) ??
    createDefaultTransport(transportConnector);

  let deliveryBinder: ConnectorDeliveryBinder | null = null;
  let droppedError: Error | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const dispatchBatch = async (records: LogRecord[]): Promise<ConnectorDispatchResult> => {
    try {
      await Promise.all(records.map((record) => {
        return Promise.resolve(transport.emit(normalizeOTLPRecord(record, connector, 'server', record.linkingMetadata)));
      }));
      if (transport.flush) {
        await transport.flush();
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        retryable: error instanceof NewRelicDeliveryError ? error.retryable : true,
        error: connector.newRelic ? 'New Relic log export failed' : error instanceof Error ? error.message : String(error),
      };
    }
  };

  const sender = {
    name: connector.name,
    enabled: connector.enabled,
    ready: connector.ready,
    mode: connector.mode,
    serviceName: connector.serviceName,
    endpoint: connector.endpoint,
    status: connector.status,
    send(record: LogRecord, options: OTLPSendOptions = {}) {
      // Only the explicit APM callback can populate reserved linking fields.
      record = { ...record };
      delete record.linkingMetadata;
      let linkingMetadata: Record<string, string> | undefined;
      if (connector.getLinkingMetadata) {
        try {
          const metadata = connector.getLinkingMetadata();
          const allowed = ['trace.id', 'span.id', 'entity.guid', 'entity.name', 'entity.type', 'hostname'];
          linkingMetadata = Object.fromEntries(Object.entries(metadata).filter(([key, value]) => allowed.includes(key) && typeof value === 'string'));
        } catch { warnOnce(`${key}:metadata`, '[Blyp] New Relic linking metadata callback failed'); }
      }
      if (connector.logOptions?.filter) {
        const filtered = connector.logOptions.filter(record);
        if (!filtered) return;
        record = sanitizeLogValue(filtered, connector.redaction ?? resolveRedactionConfig()) as LogRecord;
      }
      delete record.linkingMetadata;
      if (linkingMetadata) record.linkingMetadata = linkingMetadata;
      if ((options.source ?? 'server') !== 'client' && deliveryBinder) {
        deliveryBinder.enqueue('otlp', record, sender[CONNECTOR_BATCH_DISPATCH]!, connector.name);
        return;
      }

      const source = options.source ?? 'server';
      const normalized = normalizeOTLPRecord(record, connector, source, linkingMetadata);

      try {
        const result = transport.emit(normalized);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch((error) => {
            warnOnce(
              `otlp-emit:${key}`,
              `[Blyp] Failed to deliver log to OTLP target "${connector.name}".`,
              error
            );
          });
        }
      } catch (error) {
        warnOnce(
          `otlp-emit:${key}`,
          `[Blyp] Failed to deliver log to OTLP target "${connector.name}".`,
          error
        );
      }
    },
    async flush() {
      if (droppedError) throw droppedError;
      try {
        if (transport.flush) {
          await transport.flush();
        }
      } catch (error) {
        if (connector.newRelic) throw error;
        warnOnce(
          `otlp-flush:${key}`,
          `[Blyp] Failed to flush OTLP logs for target "${connector.name}".`,
          error
        );
      }
    },
    shutdown: () => shutdownPromise ??= Promise.resolve().then(() => transport.shutdown ? transport.shutdown() : transport.flush?.()),
    [CONNECTOR_BATCH_DISPATCH]: {
      dispatchKey: `otlp:${connector.name}`,
      onDrop: () => { if (connector.newRelic) droppedError = new Error('New Relic log delivery exhausted retries'); },
      dispatch: (records) => dispatchBatch(records),
    },
    [CONNECTOR_DELIVERY_BINDER](binder: ConnectorDeliveryBinder | null) {
      deliveryBinder = binder;
    },
  } as OTLPSender & ConnectorBatchDispatchTarget;

  return sender;
}

export function createOTLPRegistry(
  config: BlypConfig | ResolvedOTLPConnectorConfig[] | OTLPConnectorConfig[]
): OTLPRegistry {
  const senders = new Map<string, OTLPSender>();

  for (const connector of resolveConnectors(config)) {
    senders.set(connector.name, createSender(connector));
  }

  const registry: OTLPRegistry = {
    get(name: string) {
      return senders.get(name) ?? createUnavailableSender(name);
    },
    getAutoForwardTargets() {
      return Array.from(senders.values()).filter((sender) => sender.ready && sender.mode === 'auto');
    },
    send(name, record, options = {}) {
      const sender = senders.get(name) ?? createUnavailableSender(name);
      sender.send(record, options);
    },
    async flush() {
      await Promise.all(Array.from(senders.values()).map((sender) => sender.flush()));
    },
    async shutdown() {
      await Promise.all(Array.from(senders.values()).map((sender) => sender.shutdown?.()));
    },
  };


  return registry;
}

export function setOTLPTestHooks(hooks: OTLPTestHooks): void {
  testHooks = hooks;
}

export function resetOTLPTestHooks(): void {
  testHooks = {};
  warnedKeys.clear();
}
