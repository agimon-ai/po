import { describe, expect, it, vi } from 'vitest';

import {
  applyFieldAliases,
  createArgumentWarningReporter,
  formatArgumentWarning,
  stripUnknownReadKeys,
  trimTrailingUndefinedArgs,
} from '../../../src/services/argumentRecovery';

describe('argumentRecovery', () => {
  it('formats concise bounded warnings without leaking newlines', () => {
    const warning = formatArgumentWarning({
      member: 'history.read',
      detail: 'uses "lineLimit", not "limit" (applied lineLimit).',
      signature: 'history.read({ entryId, lineOffset?, lineLimit? })',
    });
    expect(warning).toBe(
      'Warning: history.read uses "lineLimit", not "limit" (applied lineLimit). Use history.read({ entryId, lineOffset?, lineLimit? }).',
    );
  });

  it('deduplicates repeated warnings per run and enforces upper bound', () => {
    const seen: string[] = [];
    const reporter = createArgumentWarningReporter((msg) => seen.push(msg), 2);
    reporter.warn({
      member: 'files.find',
      detail: 'requires "pattern" (defaulted to "**/*")',
      signature: 'files.find({ pattern: string; path?: string; limit?: number })',
    });
    reporter.warn({
      member: 'files.find',
      detail: 'requires "pattern" (defaulted to "**/*")',
      signature: 'files.find({ pattern: string; path?: string; limit?: number })',
    });
    reporter.emit('Warning: second distinct note');
    reporter.emit('Warning: third distinct note should be dropped by cap');
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('files.find');
    expect(seen[1]).toBe('Warning: second distinct note');
  });

  it('trims only trailing undefined positional arguments beyond maxArity', () => {
    expect(trimTrailingUndefinedArgs(['a', undefined, undefined], 1)).toEqual({ args: ['a'], trimmed: 2 });
    expect(trimTrailingUndefinedArgs(['a', 'b', undefined], 1)).toEqual({ args: ['a', 'b'], trimmed: 1 });
    expect(trimTrailingUndefinedArgs([undefined], 1)).toEqual({ args: [undefined], trimmed: 0 });
  });

  it('normalizes unambiguous aliases, warns on identical duplicates, and rejects conflicts', () => {
    const rules = [
      {
        alias: 'limit',
        canonical: 'lineLimit',
        normalizeValue: (value: unknown) =>
          typeof value === 'number' && Number.isInteger(value) && value >= 1
            ? ({ ok: true, value } as const)
            : ({ ok: false, reason: 'history.read: limit must be a positive integer.' } as const),
      },
    ];

    const mapped = applyFieldAliases(
      { entryId: 1, limit: 50 },
      rules,
      'history.read',
      'history.read({ entryId, lineLimit? })',
    );
    expect(mapped.ok).toBe(true);
    if (mapped.ok) {
      expect(mapped.record).toEqual({ entryId: 1, lineLimit: 50 });
      expect(mapped.warnings).toHaveLength(1);
    }

    const redundant = applyFieldAliases(
      { entryId: 1, lineLimit: 50, limit: 50 },
      rules,
      'history.read',
      'history.read({ entryId, lineLimit? })',
    );
    expect(redundant.ok).toBe(true);
    if (redundant.ok) {
      expect(redundant.record).toEqual({ entryId: 1, lineLimit: 50 });
      expect(redundant.warnings).toHaveLength(1);
    }

    const conflict = applyFieldAliases(
      { entryId: 1, lineLimit: 50, limit: 100 },
      rules,
      'history.read',
      'history.read({ entryId, lineLimit? })',
    );
    expect(conflict).toEqual({
      ok: false,
      reason: 'history.read: conflicting "lineLimit" and "limit" arguments.',
    });

    const invalid = applyFieldAliases(
      { entryId: 1, limit: -5 },
      rules,
      'history.read',
      'history.read({ entryId, lineLimit? })',
    );
    expect(invalid).toEqual({
      ok: false,
      reason: 'history.read: limit must be a positive integer.',
    });
  });

  it('strips harmless unknown read keys while rejecting explicitly ambiguous keys', () => {
    const allowed = new Set(['path', 'offset', 'limit']);
    const rejected = new Map([
      ['start', 'files.read uses offset/limit, not start/end.'],
      ['end', 'files.read uses offset/limit, not start/end.'],
    ]);

    const stripped = stripUnknownReadKeys({ path: 'a.ts', extraFlag: true }, allowed, rejected);
    expect(stripped).toEqual({
      ok: true,
      record: { path: 'a.ts' },
      ignoredKeys: ['extraFlag'],
    });

    const ambiguous = stripUnknownReadKeys({ path: 'a.ts', start: 1, end: 10 }, allowed, rejected);
    expect(ambiguous).toEqual({
      ok: false,
      reason: 'files.read uses offset/limit, not start/end.',
    });
  });

  it('is a no-op when run.note is absent', () => {
    const fn = vi.fn();
    const reporter = createArgumentWarningReporter(undefined);
    reporter.emit('ignored');
    expect(fn).not.toHaveBeenCalled();
  });
});
