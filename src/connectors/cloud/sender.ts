import { version as DEFAULT_SDK_VERSION } from '../../../package.json';
import type { BlypUserConfig } from '../../core/config';
import type { LogRecord } from '../../core/file-logger';
import { captureLogSource, stackLocations } from '../../shared/source-location';
import { createErrorOnceLogger } from '../../shared/once';
import { hasNonEmptyString } from '../../shared/validation';
import {
  getField,
  getRecordType,
} from '../shared';
import type {
  CloudIngestBatch,
  CloudIngestEvent,
  CloudSender,
} from '../../types/connectors/cloud';

const warnedKeys = new Set<string>();
const warnOnce = createErrorOnceLogger(warnedKeys);
const DEFAULT_CLOUD_HOST = 'https://api.blyp.dev';
const DEFAULT_BATCH_SIZE = 25;

// Keep the Cloud subpath usable in Workers without importing Node filesystem adapters.
function envValue(name: string): string | undefined {
  return typeof process === 'undefined' ? undefined : process.env?.[name];
}

function runtimeName(): string {
  if (globalThis.navigator?.userAgent === 'Cloudflare-Workers') return 'cloudflare-workers';
  return typeof Bun !== 'undefined' ? 'bun' : 'node';
}

function normalizeCloudHost(host: string | undefined): string {
  const base = hasNonEmptyString(host) ? host.trim() : DEFAULT_CLOUD_HOST;
  return base.replace(/\/+$/, '');
}

function normalizeLevel(
  level: string
): CloudIngestEvent['level'] {
  if (level === 'warning') {
    return 'warn';
  }
  if (level === 'success' || level === 'table') {
    return 'info';
  }
  if (
    level === 'debug' ||
    level === 'info' ||
    level === 'warn' ||
    level === 'error' ||
    level === 'critical'
  ) {
    return level;
  }
  return 'info';
}

function normalizeTimestamp(timestamp: unknown): string {
  if (typeof timestamp === 'string' && timestamp.trim().length > 0) {
    return timestamp;
  }
  return new Date().toISOString();
}

function extractFields(record: LogRecord): Record<string, unknown> {
  const { timestamp, level, message, caller, callerFunction, sourceLocation, bindings, data, ...fields } = record;
  const payload = data && typeof data === 'object' && !Array.isArray(data)
    ? data : data === undefined ? {} : { data };
  const result: Record<string, unknown> = { ...bindings, ...fields, ...payload };
  const rawPath = result.path ?? result.url;
  if (!result.http && typeof result.method === 'string' && typeof rawPath === 'string') {
    const path = rawPath.split(/[?#]/, 1)[0]!;
    if (typeof result.url === 'string') result.url = result.url.split(/[?#]/, 1)[0];
    if (typeof result.path === 'string') result.path = path;
    if (path.startsWith('/')) {
      result.http = {
        method: result.method, path, route: result.route ?? path,
        status: result.statusCode ?? result.status,
        durationMs: result.responseTime ?? result.duration,
      };
    }
  }
  return result;
}

function getGitMeta(): CloudIngestBatch['meta']['git'] {
  const gitlabRepo = envValue('CI_PROJECT_PATH');
  const gitlabBranch = envValue('CI_COMMIT_REF_NAME');
  const gitlabSha = envValue('CI_COMMIT_SHA');
  if (hasNonEmptyString(gitlabRepo) && hasNonEmptyString(gitlabBranch)) {
    return {
      provider: 'gitlab',
      repositoryFullName: gitlabRepo,
      branch: gitlabBranch,
      ...(hasNonEmptyString(gitlabSha) ? { commitSha: gitlabSha } : {}),
    };
  }

  const owner = envValue('VERCEL_GIT_REPO_OWNER');
  const slug = envValue('VERCEL_GIT_REPO_SLUG');
  const githubRepo = envValue('BLYP_GIT_REPOSITORY') || envValue('GITHUB_REPOSITORY') ||
    (owner && slug ? `${owner}/${slug}` : undefined);
  const githubBranch = envValue('BLYP_GIT_BRANCH') || envValue('GITHUB_HEAD_REF') ||
    envValue('GITHUB_REF_NAME') || envValue('VERCEL_GIT_COMMIT_REF') || envValue('CF_PAGES_BRANCH');
  const githubSha = envValue('BLYP_GIT_COMMIT') || envValue('GITHUB_SHA') ||
    envValue('VERCEL_GIT_COMMIT_SHA') || envValue('CF_PAGES_COMMIT_SHA');
  if (hasNonEmptyString(githubRepo) && hasNonEmptyString(githubBranch)) {
    return {
      provider: 'github',
      repositoryFullName: githubRepo,
      branch: githubBranch,
      ...(hasNonEmptyString(githubSha) ? { commitSha: githubSha } : {}),
    };
  }

  return {
    provider: 'github',
    repositoryFullName: 'local/local',
    branch: 'local',
  };
}

function getFramework(record: LogRecord): string | undefined {
  const framework = getField<string>(record, 'framework');
  return hasNonEmptyString(framework) ? framework : undefined;
}

function toIngestEvent(record: LogRecord): CloudIngestEvent {
  const caller = record.caller?.match(/^(.+):(\d+)$/);
  const fields = extractFields(record);
  const errors = [record.error, fields.error, ...(Array.isArray(record.data) ? record.data : [record.data])];
  const stack = [fields.stack, ...errors.map(error => (error as { stack?: unknown } | undefined)?.stack)]
    .find(hasNonEmptyString);
  const frames = stackLocations(stack);
  const origin = frames[0];
  if (origin && (!origin.function || origin.function === 'anonymous')) {
    origin.function = frames.find(frame => frame.file === origin.file && frame.line === origin.line &&
      frame.function && frame.function !== 'anonymous')?.function;
  }
  const source = origin ?? record.sourceLocation ?? (caller ? {
    file: caller[1]!, line: Number(caller[2]), function: record.callerFunction,
  } : undefined);
  const traceId = record.traceId ?? record.otelContext?.traceId ?? getField(record, 'traceId');
  return {
    ...(source ? { source } : {}),
    ...(stack ? { stack } : {}),
    ...(hasNonEmptyString(traceId) ? { traceId } : {}),
    level: normalizeLevel(record.level),
    message: typeof record.message === 'string' ? record.message : String(record.message),
    timestamp: normalizeTimestamp(record.timestamp),
    fields,
  };
}

function buildIngestBatch(records: LogRecord[], git?: CloudIngestBatch['meta']['git']): CloudIngestBatch {
  const framework = records.map(getFramework).find((value) => hasNonEmptyString(value));

  return {
    events: records.map(toIngestEvent),
    meta: {
      sdk: '@blyp/core',
      sdkVersion: DEFAULT_SDK_VERSION,
      runtime: runtimeName(),
      ...(framework ? { framework } : {}),
      git: git ?? getGitMeta(),
    },
  };
}

export function createCloudSender(config: BlypUserConfig): CloudSender {
  const cloud = config.cloud ?? {};
  const projectKey = (cloud.projectKey ?? envValue('BLYP_PROJECT_KEY') ?? envValue('BLYP_PROJECT_ID'))?.trim();
  const apiKey = (cloud.apiKey ?? envValue('BLYP_CLOUD_API_KEY'))?.trim();
  if (!projectKey || !/^blyp_proj_[a-zA-Z0-9_-]+$/.test(projectKey)) {
    throw new Error('[Blyp] Set cloud.projectKey or BLYP_PROJECT_KEY to your blyp_proj_ project key.');
  }
  if (!apiKey) throw new Error('[Blyp] Set BLYP_CLOUD_API_KEY or cloud.apiKey on the server.');

  const host = new URL(normalizeCloudHost(cloud.host ?? envValue('BLYP_CLOUD_URL')));
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(host.hostname);
  if ((host.protocol !== 'https:' && !(local && host.protocol === 'http:')) ||
      host.username || host.password || host.search || host.hash) {
    throw new Error('[Blyp] Cloud requires an HTTPS base URL or local HTTP.');
  }
  const endpoint = normalizeCloudHost(host.href) + '/ingest';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + apiKey,
    'X-Blyp-Project-Id': projectKey,
  };
  if (cloud.region !== undefined && cloud.region !== 'us' && cloud.region !== 'eu') {
    throw new Error('[Blyp] cloud.region must be us or eu.');
  }
  if (cloud.region) headers['X-Blyp-Region'] = cloud.region;
  const size = cloud.batchSize ?? DEFAULT_BATCH_SIZE;
  const interval = cloud.flushIntervalMs ?? 2000;
  if (!Number.isInteger(size) || size < 1 || size > 500 ||
      !Number.isInteger(interval) || interval < 1 || interval > 2147483647) {
    throw new Error('[Blyp] Set cloud.batchSize to 1–500 and flushIntervalMs to a positive timer interval.');
  }

  const queue: LogRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = Promise.resolve();
  let outstanding = 0;
  let failure: Error | undefined;

  function report(error: Error) {
    failure ??= error;
    warnOnce(error.message, '[Blyp] ' + error.message);
  }

  async function deliver(records: LogRecord[]) {
    // Serialize once so retries replay the same batch. Split batches each get a new key.
    const body = JSON.stringify(buildIngestBatch(records, cloud.git));
    const key = globalThis.crypto?.randomUUID?.();
    const signal = AbortSignal.timeout(4500);
    const post = () => fetch(endpoint, {
      method: 'POST',
      redirect: 'manual', // Workers support manual redirects. Never forward credentials.
      signal,
      headers: key ? { ...headers, 'Idempotency-Key': key } : headers,
      body,
    });
    // Keep the original timeout budget. Older runtimes without Web Crypto send once.
    async function deliverOnceOrRetry() {
      try {
        const response = await post();
        if (!key || ![502, 503, 504].includes(response.status) || response.headers.has('Retry-After')) {
          return response;
        }
        await response.body?.cancel();
      } catch (error) {
        if (!key || signal.aborted) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100 + Math.random() * 100));
      return post();
    }
    const result = await deliverOnceOrRetry();
    if (result.ok) {
      const receipt = await result.json() as { accepted?: number };
      if (receipt?.accepted !== records.length) report(new Error('Cloud did not acknowledge every event'));
      return;
    }
    await result.body?.cancel();
    if (result.status === 413 && records.length > 1) {
      const middle = Math.floor(records.length / 2);
      await deliver(records.slice(0, middle));
      await deliver(records.slice(middle));
    } else {
      report(new Error(`Cloud ingest failed (HTTP ${result.status})`));
    }
  }

  function dispatch() {
    clearTimeout(timer);
    timer = undefined;
    if (!queue.length) return;
    const records = queue.splice(0);
    pending = pending.then(() => deliver(records))
      .catch(() => report(new Error('Cloud ingest failed')))
      .finally(() => { outstanding -= records.length; });
  }

  const sender: CloudSender = {
    send(record) {
      if (getRecordType(record) === 'client_log') return;
      if (outstanding >= 10000) {
        report(new Error('Cloud queue full, dropping logs'));
        return;
      }
      outstanding++;
      queue.push(record.sourceLocation || record.caller ? record :
        { ...record, sourceLocation: captureLogSource(sender.send) });
      if (queue.length >= size) dispatch();
      else timer ??= setTimeout(dispatch, interval);
    },
    async flush() {
      dispatch();
      await pending;
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
    },
  };
  return sender;
}
