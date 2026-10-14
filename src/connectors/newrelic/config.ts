import type { NewRelicConnectorConfig, ResolvedNewRelicConnectorConfig, NewRelicRegion } from '../../types/core/config';

export const NEW_RELIC_TARGET_NAME = 'newrelic';
export const NEW_RELIC_ENDPOINTS = {
  us: { otlp: 'https://otlp.nr-data.net', logs: 'https://log-api.newrelic.com/log/v1', metrics: 'https://metric-api.newrelic.com/metric/v1', events: 'https://insights-collector.newrelic.com/v1/accounts', api: 'https://api.newrelic.com/graphql' },
  eu: { otlp: 'https://otlp.eu01.nr-data.net', logs: 'https://log-api.eu.newrelic.com/log/v1', metrics: 'https://metric-api.eu.newrelic.com/metric/v1', events: 'https://insights-collector.eu01.nr-data.net/v1/accounts', api: 'https://api.eu.newrelic.com/graphql' },
  jp: { otlp: 'https://otlp.jp.nr-data.net', logs: 'https://log-api.jp.nr-data.net/log/v1', metrics: 'https://metric-api.jp.nr-data.net/metric/v1', events: 'https://insights-collector.jp.nr-data.net/v1/accounts', api: 'https://api.jp.newrelic.com/graphql' },
} as const;

export function normalizeNewRelicAccountId(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') throw new TypeError('New Relic accountId must be a positive safe integer');
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) throw new TypeError('New Relic accountId must be a positive safe integer');
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError('New Relic accountId must be a positive safe integer');
  return id;
}
export function isNewRelicEndpoint(value: string | undefined): boolean {
  try { const url = new URL(value ?? ''); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
}

/** Isolate-safe. No implicit environment reads or network activity. */
export function resolveNewRelicConnector(config: NewRelicConnectorConfig, defaultServiceName: string): ResolvedNewRelicConnectorConfig {
  const region = config.region ?? 'us';
  if (!(region in NEW_RELIC_ENDPOINTS)) throw new TypeError('Unsupported New Relic region');
  if (config.logs?.transport !== undefined && !['otlp', 'log-api'].includes(config.logs.transport)) throw new TypeError('Unsupported New Relic log transport');
  if (config.logs?.protocol !== undefined && !['http/json', 'http/protobuf'].includes(config.logs.protocol)) throw new TypeError('Unsupported New Relic log protocol');
  if (config.logs?.batchSize !== undefined && (!Number.isSafeInteger(config.logs.batchSize) || config.logs.batchSize < 1)) throw new RangeError('New Relic batchSize must be a positive integer');
  if (config.logs?.timeoutMs !== undefined && (!Number.isFinite(config.logs.timeoutMs) || config.logs.timeoutMs <= 0)) throw new RangeError('New Relic timeoutMs must be positive and finite');
  if (config.logs?.exportIntervalMs !== undefined && (!Number.isFinite(config.logs.exportIntervalMs) || config.logs.exportIntervalMs < 0)) throw new RangeError('New Relic exportIntervalMs must be non-negative and finite');
  const routes = NEW_RELIC_ENDPOINTS[region];
  const endpoint = config.logs?.endpoint ?? (config.logs?.transport === 'log-api' ? routes.logs : config.endpoint ?? `${routes.otlp}/v1/logs`);
  const enabled = config.enabled ?? false;
  const licenseKey = config.licenseKey?.trim();
  const accountId = normalizeNewRelicAccountId(config.accountId);
  const ingestReady = enabled && Boolean(licenseKey);
  const ready = ingestReady && config.logs?.enabled !== false && isNewRelicEndpoint(endpoint);
  const resourceAttributes = {
    ...config.resourceAttributes,
    ...(config.environment ? { 'deployment.environment.name': config.environment } : {}),
    ...(config.serviceVersion ? { 'service.version': config.serviceVersion } : {}),
    ...(config.serviceNamespace ? { 'service.namespace': config.serviceNamespace } : {}),
    'service.name': config.serviceName ?? defaultServiceName,
  };
  return {
    ...config, name: NEW_RELIC_TARGET_NAME, enabled, mode: config.mode ?? 'auto', licenseKey,
    accountId, region, endpoint, headers: licenseKey ? { 'api-key': licenseKey } : {},
    serviceName: config.serviceName ?? defaultServiceName, resourceAttributes,
    logOptions: config.logs, getLinkingMetadata: config.getLinkingMetadata, newRelic: true,
    ready, status: ready ? 'enabled' : 'missing',
    capabilities: {
      logs: ready,
      events: ingestReady && config.events?.enabled === true && accountId !== undefined && isNewRelicEndpoint(config.events.endpoint ?? `${routes.events}/${accountId}/events`),
      traces: ingestReady && config.telemetry?.traces === true && isNewRelicEndpoint(config.telemetry.tracesEndpoint ?? `${routes.otlp}/v1/traces`),
      metrics: ingestReady && config.telemetry?.metrics === true && isNewRelicEndpoint(config.telemetry.metricsEndpoint ?? `${routes.otlp}/v1/metrics`),
    },
  };
}

export function newRelicConfigFromEnv(env: Record<string, string | undefined>): NewRelicConnectorConfig {
  const region = env.NEW_RELIC_REGION?.trim() as NewRelicRegion | undefined;
  return {
    enabled: env.NEW_RELIC_ENABLED === 'true', licenseKey: env.NEW_RELIC_LICENSE_KEY,
    accountId: env.NEW_RELIC_ACCOUNT_ID, region, serviceName: env.NEW_RELIC_APP_NAME ?? env.OTEL_SERVICE_NAME,
    environment: env.NEW_RELIC_ENVIRONMENT, serviceVersion: env.NEW_RELIC_SERVICE_VERSION,
    serviceNamespace: env.NEW_RELIC_SERVICE_NAMESPACE, endpoint: env.NEW_RELIC_LOGS_ENDPOINT,
    events: { enabled: env.NEW_RELIC_EVENTS_ENABLED === 'true' },
    telemetry: {
      traces: env.NEW_RELIC_TRACES_ENABLED === 'true', metrics: env.NEW_RELIC_METRICS_ENABLED === 'true',
      requestTracing: env.NEW_RELIC_REQUEST_TRACING === 'true', requestMetrics: env.NEW_RELIC_REQUEST_METRICS === 'true',
      tracesEndpoint: env.NEW_RELIC_TRACES_ENDPOINT, metricsEndpoint: env.NEW_RELIC_METRICS_ENDPOINT,
    },
  };
}
