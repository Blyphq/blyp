import { resolveRedactionConfig, sanitizeLogValue } from '../../shared/redaction';
import type { NewRelicAttributes, ResolvedRedactionConfig } from '../../types/core/config';

/** Redact before applying destination limits. Correlation fields should be inserted first. */
export function limitNewRelicAttributes(input: Record<string, unknown>, count = 128, redaction: ResolvedRedactionConfig = resolveRedactionConfig()): Record<string, unknown> {
  const safe = sanitizeLogValue(input, redaction) as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  let truncated = false;
  for (const [key, value] of Object.entries(safe)) {
    if (value == null) continue;
    if (Object.keys(output).length >= count - 1 || key.length > 255) { truncated = true; continue; }
    if (typeof value === 'string' && value.length > 4095) {
      output[key] = value.slice(0, 4095); truncated = true;
    } else if (Array.isArray(value) && value.length > 64) {
      output[key] = value.slice(0, 64); truncated = true;
    } else output[key] = value;
  }
  if (truncated) output['blyp.truncated'] = true;
  return output;
}

export function primitiveAttributes(input: NewRelicAttributes = {}, reserved: readonly string[] = []): NewRelicAttributes {
  const result: NewRelicAttributes = {};
  for (const [key, value] of Object.entries(input)) {
    if (reserved.includes(key) || key.startsWith('entity.') || key.startsWith('newrelic.')) throw new TypeError(`Reserved New Relic attribute: ${key}`);
    if (key.length === 0 || key.length > 255 || !['string', 'number', 'boolean'].includes(typeof value) || (typeof value === 'number' && !Number.isFinite(value))) {
      throw new TypeError('New Relic attributes must have bounded keys and finite primitive values');
    }
    result[key] = value;
  }
  return limitNewRelicAttributes(result) as NewRelicAttributes;
}

/** Keep useful exception details while applying the same redaction and string limits. */
export function sanitizeNewRelicException(error: unknown): { name: string; message: string; stack?: string } {
  const source = error instanceof Error ? error : new Error(String(error));
  const safe = limitNewRelicAttributes({ name: source.name, message: source.message, stack: source.stack });
  return { name: String(safe.name ?? 'Error'), message: String(safe.message ?? 'Application error'), ...(typeof safe.stack === 'string' ? { stack: safe.stack } : {}) };
}
