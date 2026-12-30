import { describe, expect, it } from 'vitest';

import { limitMatches } from '../../../src/services/matchLimit';

describe('limitMatches', () => {
  const output = ['a.ts:1:one', 'a.ts-2-context', 'b.ts:3:two', 'c.ts:4:three'].join('\n');

  it('returns everything but the trailing newline when no limit is asked for', () => {
    expect(limitMatches(`${output}\n`, undefined)).toBe(output);
  });

  it('counts matches, not lines, and keeps the context lines', () => {
    expect(limitMatches(output, 2)).toBe(['a.ts:1:one', 'a.ts-2-context', 'b.ts:3:two'].join('\n'));
  });

  it('drops every match at a limit of zero', () => {
    expect(limitMatches(output, 0)).toBe('a.ts-2-context');
  });
});
