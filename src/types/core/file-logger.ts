import type { AuthLogContext } from '../auth';

export interface LogRecord {
  newRelicPayload?: import('../../connectors/newrelic/http').NewRelicQueuedPayload;
  otelContext?: { traceId: string; spanId: string; traceFlags: number };
  linkingMetadata?: Record<string, string>;
  timestamp: string;
  level: string;
  message: string;
  caller?: string;
  callerFunction?: string;
  sourceLocation?: import('../../shared/source-location').LogSource;
  data?: unknown;
  bindings?: Record<string, unknown>;
  auth?: AuthLogContext;
  [key: string]: unknown;
}

export interface StreamState {
  activePath: string;
  archivePrefix: string;
  bytes: number;
  queue: string[];
  processing: boolean;
}

export interface FileLoggerDependencies {
  gzip?: (input: Buffer) => Buffer;
  warn?: (message: string, error?: unknown) => void;
}

export interface ResolvedFileLoggerConfig {
  enabled: boolean;
  dir: string;
  archiveDir: string;
  rotationEnabled: boolean;
  maxSizeBytes: number;
  maxArchives: number;
  compress: boolean;
}
