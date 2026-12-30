import { describe, expect, it } from 'vitest';

import {
  QUICK_CHAT_RECENT_MS,
  quickChatAwaitsApproval,
  quickChatSessions,
} from '../../src/web/features/session/QuickChat';
import type { SessionMeta } from '../../src/web/stores/sessionsStore';

const NOW = Date.parse('2026-09-01T10:00:00.000Z');

function meta(id: string, minutesAgo: number, patch: Partial<SessionMeta['summary']> = {}): SessionMeta {
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    summary: {
      id,
      name: id,
      cwd: '/w',
      createdAt: at,
      updatedAt: at,
      phase: 'idle',
      phaseSince: at,
      attach: 'attached',
      pendingMessageCount: 0,
      everPrompted: true,
      awaitingInput: false,
      ...patch,
    },
    attach: 'attached',
    reason: '',
    replayed: 0,
    dropped: 0,
  };
}

describe('quickChatSessions', () => {
  it('lists working, waiting, background and recent sessions newest first', () => {
    const byId = {
      old: meta('old', 60),
      edge: meta('edge', QUICK_CHAT_RECENT_MS / 60_000),
      recent: meta('recent', 1),
      working: meta('working', 90, { phase: 'turn' }),
      waiting: meta('waiting', 120, { awaitingInput: true }),
      background: meta('background', 200, { backgroundWorkActive: true }),
      unknown: meta('unknown', 0, { backgroundWorkActive: null, updatedAt: 'not a date' }),
    };
    expect(quickChatSessions(byId, Object.keys(byId), NOW)).toEqual([
      'recent',
      'edge',
      'working',
      'waiting',
      'background',
    ]);
  });

  it('keeps the selected session listed after it ages out, and skips ids the rail no longer has', () => {
    const byId = { stale: meta('stale', 60), recent: meta('recent', 2) };
    expect(quickChatSessions(byId, ['gone', 'stale', 'recent'], NOW, 'stale')).toEqual(['recent', 'stale']);
  });

  it('notes a pending approval only on a live session that has one', () => {
    expect(quickChatAwaitsApproval(meta('ask', 1, { pendingApprovalCount: 1 }))).toBe(true);
    expect(quickChatAwaitsApproval(meta('none', 1, { pendingApprovalCount: 0 }))).toBe(false);
    expect(quickChatAwaitsApproval(meta('unknown', 1))).toBe(false);
    expect(quickChatAwaitsApproval(meta('asleep', 1, { pendingApprovalCount: 1, dormant: true }))).toBe(false);
    expect(quickChatAwaitsApproval(undefined)).toBe(false);
  });
});
