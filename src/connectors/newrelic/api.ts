import { NEW_RELIC_ENDPOINTS, isNewRelicEndpoint, normalizeNewRelicAccountId } from './config';
import type { NewRelicRegion } from '../../types/core/config';

export type NewRelicApiErrorKind = 'authentication' | 'permission' | 'http' | 'timeout' | 'network' | 'graphql' | 'account';
export class NewRelicApiError extends Error {
  constructor(public readonly kind: NewRelicApiErrorKind, public readonly status?: number) {
    super(`New Relic account API ${kind} error${status ? ` (${status})` : ''}`);
    this.name = 'NewRelicApiError';
  }
}
export interface NewRelicApiConfig {
  userApiKey: string;
  accountId?: string | number;
  region?: NewRelicRegion;
  endpoint?: string;
  timeoutMs?: number;
}
export interface NewRelicAccount { id: number; name: string }
export interface NewRelicEntity { guid: string; name: string; accountId: number; domain: string; type: string }
export function createNewRelicApiClient(config: NewRelicApiConfig) {
  if (typeof window !== 'undefined') throw new Error('Use New Relic user API keys only on the server');
  if (!config.userApiKey?.trim()) throw new TypeError('A New Relic user API key is required');
  const accountId = normalizeNewRelicAccountId(config.accountId);
  const region = config.region ?? 'us';
  if (!(region in NEW_RELIC_ENDPOINTS)) throw new TypeError('Unsupported New Relic region');
  const endpoint = config.endpoint ?? NEW_RELIC_ENDPOINTS[region].api;
  if (!isNewRelicEndpoint(endpoint)) throw new TypeError('Invalid NerdGraph endpoint');
  const timeoutMs = config.timeoutMs ?? 5000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be positive and finite');
  async function request<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'API-Key': config.userApiKey.trim() }, body: JSON.stringify({ query, variables }), signal: controller.signal });
      if (!response.ok) { await response.body?.cancel(); throw new NewRelicApiError(response.status === 401 ? 'authentication' : response.status === 403 ? 'permission' : 'http', response.status); }
      const payload = await response.json() as { data?: T; errors?: { extensions?: { code?: string; errorClass?: string } }[] };
      if (payload.errors?.length) {
        const codes = payload.errors.map(error => `${error.extensions?.code ?? ''} ${error.extensions?.errorClass ?? ''}`).join(' ');
        throw new NewRelicApiError(/UNAUTHENTICATED|INVALID_API_KEY/i.test(codes) ? 'authentication' : /FORBIDDEN|ACCESS_DENIED|UNAUTHORIZED/i.test(codes) ? 'permission' : 'graphql');
      }
      if (!payload.data) throw new NewRelicApiError('graphql');
      return payload.data;
    } catch (error) {
      if (error instanceof NewRelicApiError) throw error;
      throw new NewRelicApiError(controller.signal.aborted ? 'timeout' : 'network');
    } finally { clearTimeout(timer); }
  }
  async function listAccounts(): Promise<NewRelicAccount[]> {
    const data = await request<{ actor: { accounts: NewRelicAccount[] } }>('query BlypAccounts { actor { accounts { id name } } }');
    return data.actor.accounts;
  }
  return {
    listAccounts,
    async queryNrql<T extends Record<string, unknown> = Record<string, unknown>>(nrql: string, options: { accountId?: string | number; timeoutSeconds?: number } = {}): Promise<T[]> {
      const target = normalizeNewRelicAccountId(options.accountId) ?? accountId;
      if (!target || (accountId && target !== accountId)) throw new NewRelicApiError('account');
      if (!nrql.trim()) throw new TypeError('NRQL query must not be empty');
      const timeout = options.timeoutSeconds ?? 5;
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600) throw new RangeError('timeoutSeconds must be between 1 and 600');
      const data = await request<{ actor: { account: { nrql: { results: T[] } } | null } }>(
        'query BlypNrql($accountId: Int!, $nrql: Nrql!, $timeout: Int!) { actor { account(id: $accountId) { nrql(query: $nrql, timeout: $timeout) { results } } } }', { accountId: target, nrql, timeout });
      if (!data.actor.account) throw new NewRelicApiError('account');
      return data.actor.account.nrql.results;
    },
    async getEntity(guid: string): Promise<NewRelicEntity | null> {
      if (!guid.trim()) throw new TypeError('Entity guid must not be empty');
      const data = await request<{ actor: { entity: NewRelicEntity | null } }>('query BlypEntity($guid: EntityGuid!) { actor { entity(guid: $guid) { guid name accountId domain type } } }', { guid });
      const entity = data.actor.entity;
      if (entity && accountId && entity.accountId !== accountId) throw new NewRelicApiError('account');
      return entity;
    },
    async checkConnection() {
      const accounts = await listAccounts();
      if (accountId && !accounts.some(account => account.id === accountId)) throw new NewRelicApiError('account');
      return { connected: true as const, accounts, accountId, region };
    },
  };
}
