import { describe, expect, it, vi } from 'vitest';

import type { PoHeadlessExecutionContext } from '../../../src/schemas/headlessSession';
import { boundToolText, forModel, trimToolText, utf8Length } from '../../../src/services/toolOutput';

const lines = (count: number, width = 20) =>
  Array.from({ length: count }, (_, index) => `line-${String(index).padStart(5, '0')}`.padEnd(width, 'x') + '\n').join(
    '',
  );

describe('forModel', () => {
  it('is true without a host stamp and false only for the code-mode stamp', () => {
    expect(forModel()).toBe(true);
    expect(forModel({})).toBe(true);
    expect(forModel({ invocation: { surface: 'codemode' } })).toBe(false);
  });

  it('reads a host-stamped invocation without mutating the source context', () => {
    const base = { sessionId: 's', cwd: '/', repoRoot: '/', environment: {} } as PoHeadlessExecutionContext;
    const stamped = { ...base, invocation: Object.freeze({ surface: 'codemode' as const }) };
    expect(forModel(stamped)).toBe(false);
    expect(base.invocation).toBeUndefined();
    expect(forModel(base)).toBe(true);
  });
});

describe('trimToolText', () => {
  it('returns text within the limits unchanged', () => {
    const result = trimToolText({ text: 'a\nb\n', maxChars: 100, maxBytes: 100, maxLines: 5, retain: 'head-tail' });
    expect(result).toMatchObject({ text: 'a\nb\n', truncated: false, omittedBytes: 0 });
  });

  it.each(['head', 'tail', 'head-tail'] as const)('keeps whole lines within maxChars for %s', (retain) => {
    const text = lines(2000);
    const result = trimToolText({ text, maxChars: 4096, retain });
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(4096);
    expect(result.text).toMatch(/\[\.\.\. \d+ lines \(\d+ bytes\) omitted \.\.\.\]/u);
    const kept = result.text.split('\n').filter((line) => line.startsWith('line-'));
    for (const line of kept) expect(line).toHaveLength(20);
    if (retain !== 'tail') expect(result.text.startsWith('line-00000')).toBe(true);
    if (retain !== 'head') expect(result.text.trimEnd().endsWith('line-01999'.padEnd(20, 'x'))).toBe(true);
    if (retain === 'head') expect(result.text).not.toContain('line-01999');
    if (retain === 'tail') expect(result.text).not.toContain('line-00000');
    expect(result.omittedChars + result.text.length).toBeGreaterThanOrEqual(text.length);
  });

  it('honors maxLines including the marker line', () => {
    const result = trimToolText({ text: lines(100), maxLines: 11, retain: 'head-tail' });
    expect(result.text.split('\n').filter(Boolean)).toHaveLength(11);
    expect(result.omittedLines).toBe(90);
  });

  it('honors maxBytes on multibyte text without splitting characters', () => {
    const text = '\u{1F600}é漢'.repeat(5000);
    const result = trimToolText({ text, maxBytes: 1000, retain: 'head-tail' });
    expect(utf8Length(result.text)).toBeLessThanOrEqual(1000);
    expect(result.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u);
    expect(new TextEncoder().encode(result.text).length).toBe(utf8Length(result.text));
    expect(result.originalBytes).toBe(new TextEncoder().encode(text).length);
  });

  it('respects headRatio', () => {
    const result = trimToolText({ text: lines(1000), maxChars: 2096, retain: 'head-tail', headRatio: 0.75 });
    const [head = '', tail = ''] = result.text.split(/\[\.\.\. .* omitted \.\.\.\]/u);
    expect(head.length).toBeGreaterThan(tail.length * 2);
  });
});

describe('boundToolText', () => {
  it('spills the full text once, only when trimmed', async () => {
    const spill = vi.fn(async () => '/logs/full.log');
    const text = lines(500);
    const trimmed = await boundToolText({ text, maxChars: 1000, retain: 'head-tail', spill });
    expect(spill).toHaveBeenCalledTimes(1);
    expect(spill).toHaveBeenCalledWith(text);
    expect(trimmed.spillPath).toBe('/logs/full.log');
    const small = await boundToolText({ text: 'ok', maxChars: 1000, retain: 'head-tail', spill });
    expect(spill).toHaveBeenCalledTimes(1);
    expect(small.spillPath).toBeUndefined();
  });

  it('keeps the trimmed text when spill fails', async () => {
    const result = await boundToolText({
      text: lines(500),
      maxChars: 1000,
      retain: 'tail',
      spill: async () => {
        throw new Error('disk full');
      },
    });
    expect(result.truncated).toBe(true);
    expect(result.spillPath).toBeUndefined();
  });
});
