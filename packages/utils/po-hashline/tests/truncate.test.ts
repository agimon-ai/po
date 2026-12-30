import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  truncateHead,
  truncateLine,
} from '../src/services/truncate';

describe('formatSize', () => {
  it.each([
    [0, '0B'],
    [1023, '1023B'],
    [1024, '1.0KB'],
    [1536, '1.5KB'],
    [1024 * 1024 - 1, '1024.0KB'],
    [1024 * 1024, '1.0MB'],
    [5.5 * 1024 * 1024, '5.5MB'],
  ])('formats %d bytes as %s', (bytes, expected) => {
    expect(formatSize(bytes)).toBe(expected);
  });
});

describe('truncateLine', () => {
  it('keeps a line within the limit untouched', () => {
    expect(truncateLine('short')).toEqual({ text: 'short', wasTruncated: false });
    const exact = 'x'.repeat(GREP_MAX_LINE_LENGTH);
    expect(truncateLine(exact)).toEqual({ text: exact, wasTruncated: false });
  });

  it('cuts a longer line and marks it', () => {
    const result = truncateLine('x'.repeat(GREP_MAX_LINE_LENGTH + 1));
    expect(result.wasTruncated).toBe(true);
    expect(result.text).toBe(`${'x'.repeat(GREP_MAX_LINE_LENGTH)}... [truncated]`);
  });

  it('honours a custom limit', () => {
    expect(truncateLine('abcdef', 3)).toEqual({ text: 'abc... [truncated]', wasTruncated: true });
  });
});

describe('truncateHead', () => {
  it('exposes the default limits', () => {
    expect(DEFAULT_MAX_LINES).toBe(2000);
    expect(DEFAULT_MAX_BYTES).toBe(50 * 1024);
  });

  it('returns content that fits unchanged with its counts', () => {
    expect(truncateHead('one\ntwo\nthree')).toEqual({
      content: 'one\ntwo\nthree',
      truncated: false,
      truncatedBy: null,
      totalLines: 3,
      totalBytes: 13,
      outputLines: 3,
      outputBytes: 13,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    });
  });

  it('counts no lines for empty content and ignores one trailing newline', () => {
    expect(truncateHead('').totalLines).toBe(0);
    expect(truncateHead('one\ntwo\n').totalLines).toBe(2);
  });

  it('stops at the line limit and reports it', () => {
    const content = Array.from({ length: 2005 }, (_, index) => `line ${index + 1}`).join('\n');
    const result = truncateHead(content);
    expect(result).toMatchObject({ truncated: true, truncatedBy: 'lines', totalLines: 2005, outputLines: 2000 });
    expect(result.content.split('\n')).toHaveLength(2000);
    expect(result.content.endsWith('line 2000')).toBe(true);
  });

  it('stops before the line that would cross the byte limit and never returns a partial line', () => {
    const line = 'y'.repeat(99);
    const content = Array.from({ length: 1000 }, () => line).join('\n');
    const result = truncateHead(content);
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe('bytes');
    expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(result.content.split('\n').every((candidate) => candidate === line)).toBe(true);
    expect(result.outputLines).toBe(result.content.split('\n').length);
  });

  it('returns nothing when the first line alone exceeds the byte limit', () => {
    const result = truncateHead('z'.repeat(DEFAULT_MAX_BYTES + 1));
    expect(result).toMatchObject({
      content: '',
      truncated: true,
      truncatedBy: 'bytes',
      outputLines: 0,
      outputBytes: 0,
      firstLineExceedsLimit: true,
    });
  });

  it('measures bytes, not characters', () => {
    const result = truncateHead('éé\nab', { maxBytes: 5 });
    expect(result).toMatchObject({ truncated: true, truncatedBy: 'bytes', content: 'éé', outputBytes: 4 });
  });

  it('labels a trailing newline that alone crosses the byte cap as a line cut, as Pi does', () => {
    // Checked against Pi's real output and 40,000 random cases: the kept text lost only its final newline.
    expect(truncateHead('a\n', { maxBytes: 1 })).toMatchObject({
      content: 'a',
      truncated: true,
      truncatedBy: 'lines',
      totalBytes: 2,
      outputBytes: 1,
    });
  });

  it('honours custom limits', () => {
    expect(truncateHead('a\nb\nc', { maxLines: 2 })).toMatchObject({
      content: 'a\nb',
      truncatedBy: 'lines',
      maxLines: 2,
    });
  });
});
