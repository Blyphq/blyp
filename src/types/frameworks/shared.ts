import type {
  BlypConfig,
  CloudDestinationConfig,
  BlypConnectorsConfig,
  BlypDestination,
  DatabaseLoggerConfig,
  LogFileConfig,
  RedactionConfig,
} from '../core/config';
import type { BetterAuthLogContext } from '../better-auth';
import type { ClerkLogContext, ClerkIntegrationConfig } from '../clerk';
import type {
  AuthConfig,
  AuthIntegrationConfig,
  AuthLogContext,
  LegacyServerAuthConfig,
  ResolvedAuthProvider,
} from '../auth';
import type { WorkOsLogContext } from '../workos';
import type { BlypLogger } from '../core/logger';
import type { ClientLogEvent } from '../shared/client-log';
import type { ConnectorMode } from '../connectors/mode';
import type { HttpRequestLog } from './http';

export interface ClientLogIngestionConfig<Ctx> {
  path?: string;
  validate?: (
    ctx: Ctx,
    payload: ClientLogEvent
  ) => boolean | Promise<boolean>;
  enrich?: (
    ctx: Ctx,
    payload: ClientLogEvent
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface ServerLoggerConfig<Ctx> {
  s3?: import('../s3').S3StorageConfig;
  studio?: { s3?: import('../s3').StudioS3Config };
  level?: string;
  pretty?: boolean;
  destination?: BlypDestination;
  cloud?: CloudDestinationConfig;
  logDir?: string;
  file?: LogFileConfig;
  database?: DatabaseLoggerConfig;
  autoLogging?: boolean | { ignore?: (ctx: Ctx) => boolean };
  customProps?: (ctx: Ctx) => Record<string, unknown>;
  /** Select top-level customProps keys for automatic HTTP console lines. Defaults to all. */
  consoleCustomProps?: readonly string[];
  /** Minimal keeps HTTP timing and custom props but skips client details and caller capture. */
  requestDetails?: 'full' | 'minimal';
  /** Probability of recording each automatic 2xx request, from 0 to 1. */
  requestSampleRate?: number;
  logErrors?: boolean;
  includePaths?: string[];
  ignorePaths?: string[];
  clientLogging?: boolean | ClientLogIngestionConfig<Ctx>;
  auth?: AuthConfig<Ctx>;
  redact?: RedactionConfig;
  connectors?: BlypConnectorsConfig;
}

export interface ResolvedPostHogConnector {
  enabled: boolean;
  ready: boolean;
  mode: ConnectorMode;
  serviceName: string;
  host: string;
  status: 'enabled' | 'missing';
  errorTracking: {
    enabled: boolean;
    ready: boolean;
    mode: ConnectorMode;
    status: 'enabled' | 'missing';
    enableExceptionAutocapture: boolean;
  };
  shouldAutoCaptureExceptions: () => boolean;
  send: (
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
  captureException: (
    error: unknown,
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
      distinctId?: string;
      properties?: Record<string, unknown>;
    }
  ) => void;
}

export interface ResolvedBetterStackConnector {
  enabled: boolean;
  ready: boolean;
  mode: ConnectorMode;
  serviceName: string;
  ingestingHost?: string;
  status: 'enabled' | 'missing';
  errorTracking: {
    enabled: boolean;
    ready: boolean;
    status: 'enabled' | 'missing';
    dsn?: string;
    tracesSampleRate: number;
    environment?: string;
    release?: string;
  };
  shouldAutoCaptureExceptions: () => boolean;
  send: (
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
  captureException: (
    error: unknown,
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
      context?: Record<string, unknown>;
    }
  ) => void;
}

export interface ResolvedDatabuddyConnector {
  enabled: boolean;
  ready: boolean;
  mode: ConnectorMode;
  status: 'enabled' | 'missing';
  shouldAutoCaptureExceptions: () => boolean;
  send: (
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
  captureException: (
    error: unknown,
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
      properties?: Record<string, unknown>;
      anonymousId?: string;
      sessionId?: string;
    }
  ) => void;
}

export interface ResolvedSentryConnector {
  enabled: boolean;
  ready: boolean;
  mode: ConnectorMode;
  status: 'enabled' | 'missing';
  send: (
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
}

export interface ResolvedOTLPConnector {
  name: string;
  enabled: boolean;
  ready: boolean;
  mode: ConnectorMode;
  serviceName: string;
  endpoint?: string;
  status: 'enabled' | 'missing';
  send: (
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
}

export interface ResolvedOTLPRegistry {
  get: (name: string) => ResolvedOTLPConnector;
  getAutoForwardTargets: () => ResolvedOTLPConnector[];
  send: (
    name: string,
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
  flush: () => Promise<void>;
}

export interface ResolvedHTTPConnector {
  name: string;
  enabled: boolean;
  ready: boolean;
  mode: ConnectorMode;
  serviceName: string;
  endpoint?: string;
  status: 'enabled' | 'missing';
  send: (
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
}

export interface ResolvedHTTPRegistry {
  get: (name: string) => ResolvedHTTPConnector;
  getAutoForwardTargets: () => ResolvedHTTPConnector[];
  send: (
    name: string,
    record: {
      timestamp: string;
      level: string;
      message: string;
      [key: string]: unknown;
    },
    options?: {
      source?: 'server' | 'client';
      warnIfUnavailable?: boolean;
    }
  ) => void;
  flush: () => Promise<void>;
}

export interface ResolvedServerLogger<Ctx> {
  logger: BlypLogger;
  betterstack: ResolvedBetterStackConnector;
  databuddy: ResolvedDatabuddyConnector;
  posthog: ResolvedPostHogConnector;
  sentry: ResolvedSentryConnector;
  http: ResolvedHTTPRegistry;
  otlp: ResolvedOTLPRegistry;
  resolvedConfig: BlypConfig;
  level: string;
  pretty: boolean;
  logDir?: string;
  file?: LogFileConfig;
  autoLogging: ServerLoggerConfig<Ctx>['autoLogging'];
  customProps?: (ctx: Ctx) => Record<string, unknown>;
  consoleCustomProps?: readonly string[];
  requestDetails?: ServerLoggerConfig<Ctx>['requestDetails'];
  requestSampleRate?: number;
  logErrors: boolean;
  resolvedIncludePaths?: string[];
  resolvedIgnorePaths?: string[];
  resolvedClientLogging: ClientLogIngestionConfig<Ctx> | null;
  ingestionPath: string;
  resolvedAuth: ResolvedAuthProvider<Ctx> | null;
}

export type { HttpRequestLog } from './http';
export type {
  AuthConfig,
  AuthIntegrationConfig,
  AuthLogContext,
  BetterAuthLogContext,
  ClerkIntegrationConfig,
  ClerkLogContext,
  LegacyServerAuthConfig,
  ResolvedAuthProvider,
};
export type { WorkOsLogContext };
