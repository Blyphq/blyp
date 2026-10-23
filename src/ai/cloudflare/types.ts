import type { Observability, ObservabilityEvent } from 'agents/observability';
import type { RedactionConfig } from '../../types/core/config';
import type { WorkersRequestLogger } from '../../types/frameworks/workers';

export type BlypCloudflareAgentsLogger = Pick<WorkersRequestLogger, 'createStructuredLog'>;

export type BlypCloudflareAgentsOptions = {
  /** Defaults to structured Workers console output; no Node logger is loaded. */
  logger?: BlypCloudflareAgentsLogger;
  operation?: string;
  metadata?: Record<string, unknown>;
  /** Omit to log all native events. false or [] disables Blyp records only. */
  events?: false | readonly ObservabilityEvent['type'][];
  /** Detailed native payloads can include application content. Disabled by default. */
  capture?: { payload?: boolean };
  exclude?: {
    /** Dot paths relative to the native payload; also applies to safe attributes. */
    payloadPaths?: string[];
    metadataPaths?: string[];
    toolNames?: string[];
  };
  /** Each optional attributes/payload/metadata value is omitted if it exceeds this byte budget. */
  limits?: { maxContentBytes?: number };
  redact?: RedactionConfig;
  /** Defaults to Cloudflare's genericObservability. false disables forwarding. */
  forward?: Observability | false;
};
