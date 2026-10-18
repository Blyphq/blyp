import { defineState } from 'eve/context';
import type { SDKTraceSnapshot } from '../shared/trace';
import type { EveTurnIdentity } from './types';

export type EveBlock = { key: string; text: string; completed: boolean };
export type EveTurnState = {
  identity: EveTurnIdentity;
  snapshot: SDKTraceSnapshot;
  modelResolved: boolean;
  incompleteStart: boolean;
  stepCount: number;
  failedSteps: number;
  costUsd?: number;
  cacheWriteTokens?: number;
  waitingCount: number;
  waitingOn?: string;
  messages: EveBlock[];
  reasoning: EveBlock[];
  children: Array<{ sessionId: string; callId: string; taskId?: string }>;
  tasks: string[];
  structuredResult?: unknown;
  lastEventId?: string;
};

export type EveState = {
  version: 1;
  turn?: EveTurnState;
  finalizedTurnId?: string;
};

export function createEveState(key: string) {
  return defineState<EveState>(key, () => ({ version: 1 }));
}
