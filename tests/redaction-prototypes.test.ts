import { describe, expect, it } from 'bun:test';
import { normalizeLogValue } from '../src/shared/log-value';
import { resolveRedactionConfig, sanitizeLogValue } from '../src/shared/redaction';

describe('redaction of normalized log data', () => {
  it('redacts nested values without mutating application data', () => {
    const item = Object.freeze({ password: 'original', detail: 'file-only', count: 1 });
    const input = Object.freeze({ rows: Object.freeze([item]), copy: item });
    const config = resolveRedactionConfig({ paths: ['rows.*.detail'] });
    expect(sanitizeLogValue(input, config)).toEqual({
      rows: [{ password: '[REDACTED]', detail: '[REDACTED]', count: 1 }],
      copy: { password: '[REDACTED]', detail: 'file-only', count: 1 },
    });
    expect(input.rows[0]).toEqual({ password: 'original', detail: 'file-only', count: 1 });
  });

  it('preserves ordinary object prototypes while normalizing a literal __proto__ field', () => {
    const input = JSON.parse('{"__proto__":{"password":"PRIVATE"},"value":"ok"}');
    const normalized = normalizeLogValue(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.hasOwn(normalized, '__proto__')).toBe(true);
    expect(normalized).toHaveProperty('value', 'ok');
    expect(normalized).toEqual(input);
  });

  it('applies key, path, and pattern redaction to objects containing __proto__', () => {
    const input = JSON.parse('{"__proto__":{"password":"PRIVATE"},"email":"PRIVATE","nested":{"__proto__":{},"address":"PRIVATE"},"text":"PRIVATE"}');
    const safe = sanitizeLogValue(input, resolveRedactionConfig({ keys: ['email'],
      paths: ['nested.address'], patterns: [/PRIVATE/g],
    })) as Record<string, unknown>;
    expect(Object.getPrototypeOf(safe)).toBe(Object.prototype);
    expect(Object.hasOwn(safe, '__proto__')).toBe(true);
    expect(JSON.stringify(safe)).not.toContain('PRIVATE');
    expect(safe.email).toBe('[REDACTED]');
    expect((safe.nested as Record<string, unknown>).address).toBe('[REDACTED]');
    expect(safe.text).toBe('[REDACTED:pattern]');
    expect(input.email).toBe('PRIVATE');
  });
});
