import { describe, expect, it } from 'vitest';

import { isContinuation, senderHeaders, senderKey } from '../../src/web/lib/senderGroups';
import type { TimelineEntry } from '../../src/web/lib/sessionModel';

const assistant = (id: string, timestamp: number, turnId = 't1'): TimelineEntry => ({
  kind: 'assistant',
  id,
  text: id,
  thinking: '',
  streaming: false,
  timestamp,
  turnId,
});
const user = (id: string, timestamp: number): TimelineEntry => ({
  kind: 'user',
  id,
  text: id,
  timestamp,
  turnId: 't1',
});
const tool = (id: string, timestamp: number): TimelineEntry => ({
  kind: 'tool',
  id,
  toolCallId: id,
  name: 'read',
  args: {},
  argSummary: '',
  result: null,
  output: '',
  isError: false,
  running: false,
  timestamp,
  turnId: 't1',
});

describe('senderGroups', () => {
  it('keys senders and skips non-message rows', () => {
    expect(senderKey(user('u', 0))).toBe('user:self');
    expect(senderKey(tool('x', 0))).toBeUndefined();
  });

  it('shows a header on the first of a run within five minutes, same sender, same turn', () => {
    const entries = [
      user('u1', 0),
      assistant('a1', 1000),
      assistant('a2', 2000),
      assistant('a3', 2000 + 6 * 60 * 1000),
      assistant('a4', 2000 + 6 * 60 * 1000 + 1, 't2'),
      tool('x', 2000 + 6 * 60 * 1000 + 2),
      assistant('a5', 2000 + 6 * 60 * 1000 + 3, 't2'),
    ];
    expect(senderHeaders(entries)).toEqual([true, true, false, true, true, false, true]);
    expect(isContinuation(undefined, entries[0]!)).toBe(false);
  });

  it('keeps the anchored page-boundary header when an older page is prepended', () => {
    const page2 = [assistant('a2', 2000), assistant('a3', 3000)];
    expect(senderHeaders(page2)).toEqual([true, false]);
    const merged = [assistant('a1', 1000), ...page2];
    expect(senderHeaders(merged, new Set(['a2']))).toEqual([true, true, false]);
    expect(senderHeaders(merged)).toEqual([true, false, false]);
  });
});
