import type { PostHogOptions } from 'posthog-node';
import type { ConnectorMode } from '../connectors/mode';
import type { S3StorageConfig, StudioS3Config } from '../s3';
export type { S3StorageConfig, S3DeliveryConfig, StudioS3Config, S3Credentials, ResolvedS3StorageConfig } from '../s3';
import type {
  BlypDestination,
  DatabaseLoggerConfig,
  ResolvedDatabaseLoggerConfig,
} from '../database';

export type { ConnectorMode } from '../connectors/mode';
export type {
  BlypDestination,
  DatabaseAdapterConfig,
  DatabaseAdapterKind,
  DatabaseDeliveryConfig,
  DatabaseDialect,
  DatabaseLoggerConfig,
  DatabaseRetryConfig,
  DrizzleDatabaseAdapterConfig,
  MongooseDatabaseAdapterConfig,
  PrismaDatabaseAdapterConfig,
  ResolvedDatabaseDeliveryConfig,
  ResolvedDatabaseLoggerConfig,
  ResolvedDatabaseRetryConfig,
} from '../database';

export interface LogRotationConfig {
  enabled?: boolean;
  maxSizeBytes?: number;
  maxArchives?: number;
  compress?: boolean;
}

export interface LogFileConfig {
  enabled?: boolean;
  dir?: string;
  archiveDir?: string;
  /** Maximum queued NDJSON bytes per stream before new writes are dropped. */
  maxPendingBytes?: number;
  /** Unique, stable name for an isolated worker directory. Empty uses shared files. */
  workerId?: string;
  /** Reuse file handles until rotation or shutdown. */
  persistent?: boolean;
  /** Experimental dedicated file writer thread. */
  worker?: boolean;
  format?: 'ndjson';
  rotation?: LogRotationConfig;
}

export interface ClientLoggingConfig {
  enabled?: boolean;
  path?: string;
}

export interface CloudDestinationConfig {
  /** Build metadata for runtimes without CI environment variables. */
  git?: import('../connectors/cloud').CloudGitMeta;
  /** Project key from Cloud Studio — blyp_proj_xxxx */
  projectKey?: string;
  /** API key used as Bearer token for POST /ingest. */
  apiKey?: string;
  /** Optional region check against the Cloud project. */
  region?: 'us' | 'eu';
  /** Override the ingest base URL. Defaults to https://api.blyp.dev */
  host?: string;
  /** Batch up to this many events per HTTP request. Default: 25 */
  batchSize?: number;
  /** Flush interval in milliseconds. Default: 2000 */
  flushIntervalMs?: number;
}

export interface RedactionConfig {
  keys?: string[];
  paths?: string[];
  patterns?: RegExp[];
  disablePatternScanning?: boolean;
}

export interface ResolvedRedactionConfig {
  keys: string[];
  paths: string[];
  patterns: RegExp[];
  disablePatternScanning: boolean;
}

export interface ConnectorRetryConfig {
  maxAttempts?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  multiplier?: number;
  jitter?: boolean;
}

export interface ResolvedConnectorRetryConfig {
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  multiplier: number;
  jitter: boolean;
}

export interface ConnectorDeliveryConfig {
  enabled?: boolean;
  memoryBufferSize?: number;
  durableQueuePath?: string;
  durableSpillStrategy?: 'after-first-failure';
  memoryBatchSize?: number;
  sqliteWriteBatchSize?: number;
  sqliteReadBatchSize?: number;
  dispatchConcurrency?: number;
  pollIntervalMs?: number;
  overflowStrategy?: 'drop-oldest' | 'drop-new';
  retry?: ConnectorRetryConfig;
}

export interface ResolvedConnectorDeliveryConfig {
  enabled: boolean;
  memoryBufferSize: number;
  durableQueuePath: string;
  durableSpillStrategy: 'after-first-failure';
  memoryBatchSize: number;
  sqliteWriteBatchSize: number;
  sqliteReadBatchSize: number;
  dispatchConcurrency: number;
  pollIntervalMs: number;
  overflowStrategy: 'drop-oldest' | 'drop-new';
  retry: ResolvedConnectorRetryConfig;
  durableReady: boolean;
}

export interface PostHogConnectorConfig {
  enabled?: boolean;
  mode?: ConnectorMode;
  projectKey?: string;
  host?: string;
  serviceName?: string;
  errorTracking?: PostHogErrorTrackingConfig;
}

export interface DatabuddyConnectorConfig {
  enabled?: boolean;
  mode?: ConnectorMode;
  apiKey?: string;
  websiteId?: string;
  namespace?: string;
  source?: string;
  apiUrl?: string;
  debug?: boolean;
  enableBatching?: boolean;
  batchSize?: number;
  batchTimeout?: number;
  maxQueueSize?: number;
}

export interface BetterStackConnectorConfig {
  enabled?: boolean;
  mode?: ConnectorMode;
  sourceToken?: string;
  ingestingHost?: string;
  serviceName?: string;
  errorTracking?: BetterStackErrorTrackingConfig;
}

export interface BetterStackErrorTrackingConfig {
  enabled?: boolean;
  dsn?: string;
  tracesSampleRate?: number;
  environment?: string;
  release?: string;
}

export interface PostHogErrorTrackingConfig {
  /** Applied after SDK enrichment. SDK hooks run in order; null drops an event. */
  beforeSend?: PostHogOptions['before_send'];
  /** Defaults to false to avoid transmitting local source lines. */
  includeSourceContext?: boolean;
  requestTimeoutMs?: number;
  enabled?: boolean;
  mode?: ConnectorMode;
  enableExceptionAutocapture?: boolean;
}

export interface ResolvedPostHogErrorTrackingConfig {
  beforeSend?: PostHogOptions['before_send'];
  includeSourceContext?: boolean;
  requestTimeoutMs?: number;
  enabled: boolean;
  mode: ConnectorMode;
  enableExceptionAutocapture: boolean;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export interface ResolvedPostHogConnectorConfig {
  enabled: boolean;
  mode: ConnectorMode;
  projectKey?: string;
  host: string;
  serviceName: string;
  errorTracking: ResolvedPostHogErrorTrackingConfig;
}

export interface ResolvedDatabuddyConnectorConfig {
  enabled: boolean;
  mode: ConnectorMode;
  apiKey?: string;
  websiteId?: string;
  namespace?: string;
  source?: string;
  apiUrl?: string;
  debug: boolean;
  enableBatching: boolean;
  batchSize?: number;
  batchTimeout?: number;
  maxQueueSize?: number;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export interface ResolvedBetterStackConnectorConfig {
  enabled: boolean;
  mode: ConnectorMode;
  sourceToken?: string;
  ingestingHost?: string;
  serviceName: string;
  errorTracking: ResolvedBetterStackErrorTrackingConfig;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export interface ResolvedBetterStackErrorTrackingConfig {
  enabled: boolean;
  dsn?: string;
  tracesSampleRate: number;
  environment?: string;
  release?: string;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export interface SentryConnectorConfig {
  /** Runs on Blyp envelope payloads after SDK/app enrichment. null drops the item. */
  finalPayloadFilter?: (payload: Record<string, unknown>, kind: 'log' | 'exception') => Record<string, unknown> | null;
  includeSourceContext?: boolean;
  enabled?: boolean;
  mode?: ConnectorMode;
  dsn?: string;
  environment?: string;
  release?: string;
}

export interface ResolvedSentryConnectorConfig {
  /** Runs on Blyp envelope payloads after SDK/app enrichment. null drops the item. */
  finalPayloadFilter?: (payload: Record<string, unknown>, kind: 'log' | 'exception') => Record<string, unknown> | null;
  includeSourceContext?: boolean;
  enabled: boolean;
  mode: ConnectorMode;
  dsn?: string;
  environment?: string;
  release?: string;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export type NewRelicRegion = 'us' | 'eu' | 'jp';
export type NewRelicAttributes = Record<string, string | number | boolean>;

export interface NewRelicLogOptions {
  enabled?: boolean;
  transport?: 'otlp' | 'log-api';
  protocol?: 'http/json' | 'http/protobuf';
  endpoint?: string;
  /** Receives a redacted record. Return null to drop it. Output is redacted again. */
  filter?: (record: import('./file-logger').LogRecord) => import('./file-logger').LogRecord | null;
  batchSize?: number;
  exportIntervalMs?: number;
  timeoutMs?: number;
}

export interface NewRelicTelemetryOptions {
  traces?: boolean;
  metrics?: boolean;
  providerMode?: 'owned' | 'external';
  sampleRate?: number;
  tracesEndpoint?: string;
  metricsEndpoint?: string;
  requestTracing?: boolean;
  requestMetrics?: boolean;
  exportIntervalMs?: number;
  timeoutMs?: number;
}

/** Server ingest configuration. Browser keys, mobile tokens and user keys use separate APIs. */
export interface NewRelicConnectorConfig {
  enabled?: boolean;
  mode?: ConnectorMode;
  licenseKey?: string;
  accountId?: string | number;
  region?: NewRelicRegion;
  /** Legacy full OTLP logs URL. Never used to derive other signal endpoints. */
  endpoint?: string;
  serviceName?: string;
  environment?: string;
  serviceVersion?: string;
  serviceNamespace?: string;
  resourceAttributes?: NewRelicAttributes;
  logs?: NewRelicLogOptions;
  events?: { enabled?: boolean; endpoint?: string };
  telemetry?: NewRelicTelemetryOptions;
  getLinkingMetadata?: () => Record<string, string>;
}

export interface ResolvedNewRelicConnectorConfig extends ResolvedOTLPConnectorConfig {
  licenseKey?: string;
  accountId?: number;
  region: NewRelicRegion;
  environment?: string;
  serviceVersion?: string;
  serviceNamespace?: string;
  logs?: NewRelicLogOptions;
  events?: { enabled?: boolean; endpoint?: string };
  telemetry?: NewRelicTelemetryOptions;
  capabilities: { logs: boolean; events: boolean; traces: boolean; metrics: boolean };
}

export interface OTLPConnectorConfig {
  resourceAttributes?: NewRelicAttributes;
  logOptions?: NewRelicLogOptions;
  getLinkingMetadata?: () => Record<string, string>;
  newRelic?: boolean;
  name: string;
  enabled?: boolean;
  mode?: ConnectorMode;
  endpoint?: string;
  headers?: Record<string, string>;
  auth?: string;
  serviceName?: string;
}

export interface ResolvedOTLPConnectorConfig {
  redaction?: ResolvedRedactionConfig;
  resourceAttributes?: NewRelicAttributes;
  logOptions?: NewRelicLogOptions;
  getLinkingMetadata?: () => Record<string, string>;
  newRelic?: boolean;
  name: string;
  enabled: boolean;
  mode: ConnectorMode;
  endpoint?: string;
  headers: Record<string, string>;
  auth?: string;
  serviceName: string;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export interface HTTPConnectorConfig {
  name: string;
  enabled?: boolean;
  mode?: ConnectorMode;
  endpoint?: string;
  headers?: Record<string, string>;
  auth?: string;
  serviceName?: string;
}

export interface ResolvedHTTPConnectorConfig {
  name: string;
  enabled: boolean;
  mode: ConnectorMode;
  endpoint?: string;
  headers: Record<string, string>;
  auth?: string;
  serviceName: string;
  ready: boolean;
  status: 'enabled' | 'missing';
}

export interface BlypConnectorsConfig {
  betterstack?: BetterStackConnectorConfig;
  databuddy?: DatabuddyConnectorConfig;
  posthog?: PostHogConnectorConfig;
  sentry?: SentryConnectorConfig;
  newrelic?: NewRelicConnectorConfig;
  http?: HTTPConnectorConfig[];
  otlp?: OTLPConnectorConfig[];
  delivery?: ConnectorDeliveryConfig;
}

export interface BlypConfig {
  pretty: boolean;
  level: string;
  /** Use 'none' for connector-only delivery without local files, databases, or disk queues. */
  destination?: BlypDestination;
  logDir?: string;
  file?: LogFileConfig;
  database?: DatabaseLoggerConfig;
  s3?: S3StorageConfig;
  studio?: { s3?: StudioS3Config };
  cloud?: CloudDestinationConfig;
  clientLogging?: ClientLoggingConfig;
  redact?: RedactionConfig;
  connectors?: BlypConnectorsConfig;
}

export type BlypUserConfig = Partial<BlypConfig>;

export interface ResolvedBlypConnectorsConfig {
  betterstack: ResolvedBetterStackConnectorConfig;
  databuddy: ResolvedDatabuddyConnectorConfig;
  posthog: ResolvedPostHogConnectorConfig;
  sentry: ResolvedSentryConnectorConfig;
  newrelic?: ResolvedNewRelicConnectorConfig;
  http: ResolvedHTTPConnectorConfig[];
  otlp: ResolvedOTLPConnectorConfig[];
  delivery: ResolvedConnectorDeliveryConfig;
}

export interface ResolvedBlypConfig extends BlypConfig {
  destination: BlypDestination;
  file: Required<LogFileConfig>;
  database?: ResolvedDatabaseLoggerConfig;
  cloud?: CloudDestinationConfig;
  clientLogging: Required<ClientLoggingConfig>;
  redact: ResolvedRedactionConfig;
  connectors: ResolvedBlypConnectorsConfig;
}

export interface ConfigFileMatch {
  path: string;
  type: 'json' | 'jiti';
}
