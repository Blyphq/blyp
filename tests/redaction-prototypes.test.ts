import { describe, expect, it } from 'bun:test';
import { normalizeLogValue } from '../src/shared/log-value';
import { resolveRedactionConfig, sanitizeHeaders, sanitizeLogValue } from '../src/shared/redaction';

describe('redaction of normalized log data', () => {
  it('keeps all token, card and custom pattern replacements on the quick path', () => {
    const config = resolveRedactionConfig({ patterns: [/XX/] });
    const value = 'Bearer abcdefghijklmnopqrst eyJa.b.c sk-12345678901234567890 pk_test_1234567890123456 4111 1111 1111 1111 XX';
    expect(sanitizeLogValue([value, value, 'XX', '4111111111111111'], config)).toEqual([
      ...Array(2).fill('[REDACTED:bearer] [REDACTED:jwt] [REDACTED:api_key] [REDACTED:api_key] [REDACTED:card] [REDACTED:pattern]'),
      '[REDACTED:pattern]', '[REDACTED:card]',
    ]);
  });

  it('refreshes both lookups when redaction keys change in place or are replaced', () => {
    const config = resolveRedactionConfig({ keys: ['custom'] });
    const input = { custom: 'one', changed: 'two', added: 'three', 'x-auth-token': 'four' };
    const check = (field: keyof typeof input) => {
      expect(sanitizeLogValue(input, config)).toHaveProperty(field, '[REDACTED]');
      expect(sanitizeHeaders(input, config)).toHaveProperty(field, '[REDACTED]');
    };
    check('custom');
    expect(sanitizeLogValue(input, config)).toHaveProperty('x-auth-token', 'four');
    expect(sanitizeHeaders(input, config)).toHaveProperty('x-auth-token', '[REDACTED]');
    config.keys[config.keys.indexOf('custom')] = 'ChAnGeD';
    check('changed');
    config.keys.push('added');
    check('added');
    config.keys = resolveRedactionConfig({ keys: ['custom'] }).keys;
    check('custom');
    expect(sanitizeHeaders(input, config)).toHaveProperty('added', 'three');
  });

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
