import type { BlypAIProvider, BlypProviderOptions } from '../shared/types';

/** Identity only; credentials and channel continuation addresses are never exposed. */
export type EveTurnIdentity = {
  sessionId: string;
  turnId: string;
  agentName: string;
  channelKind?: string;
  parentSessionId?: string;
  parentTurnId?: string;
  parentCallId?: string;
  rootSessionId?: string;
};

export type BlypEveTurnResolver = (identity: Readonly<EveTurnIdentity>) =>
  | EveTurnResolution | undefined | Promise<EveTurnResolution | undefined>;

type EveTurnResolution = {
  provider?: BlypAIProvider;
  model?: string;
  operation?: string;
  metadata?: Record<string, unknown>;
};

export type BlypEveOptions = Omit<BlypProviderOptions, 'capture'> & {
  capture?: Omit<NonNullable<BlypProviderOptions['capture']>, 'rawProviderPayload'>;
  model?: string;
  /** Use a different key for each independently installed hook. */
  stateKey?: string;
  resolveTurn?: BlypEveTurnResolver;
};
