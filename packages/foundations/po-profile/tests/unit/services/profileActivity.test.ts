import { describe, expect, it, vi } from 'vitest';

import { CALENDAR_CHECK_IN_SOURCE } from '../../../src/constants/profileActivity';
import { createProfileActivity, profileSessionStatus } from '../../../src/services/profileActivity';
import type { CalendarRootReader, WakeRootReader } from '../../../src/services/profileActivity/type';

function calendar(
  assistants: Record<
    string,
    | readonly { status: string; nextDueAt: number | null; source?: { packageName: string; externalId: string } }[]
    | 'unavailable'
  >,
): CalendarRootReader {
  return {
    forOwner: ({ sessionId }) => ({
      // po-assistant-terminology: ignore - restated shape of Calendar's root, owned by po-calendar
      botSession: () => (sessionId in assistants ? {} : undefined),
      ownedSchedule: vi.fn(async () => {
        const events = assistants[sessionId];
        return events === 'unavailable' || events === undefined
          ? { status: 'unavailable' as const, reason: 'down' }
          : { status: 'ok' as const, events };
      }),
    }),
  };
}

function wake(deadlines: Record<string, readonly { slot: string; at: number }[]>): WakeRootReader {
  return {
    deadlines: vi.fn(async ({ sessionId }) => deadlines[sessionId] ?? []),
  };
}

describe('profile session status', () => {
  it('reads assistants, their next check-in run from Wake apart from Calendar events, and plain chats', async () => {
    const activity = createProfileActivity();
    activity.set({ sessionId: 'assistant', workspaceId: 'ws' }, 'rhea');
    activity.set({ sessionId: 'chat', workspaceId: 'ws' }, 'rhea');
    activity.set({ sessionId: 'idle-assistant', workspaceId: 'ws' }, 'rhea');
    activity.set({ sessionId: 'down-assistant', workspaceId: 'ws' }, 'rhea');
    activity.set({ sessionId: 'other', workspaceId: 'ws' }, 'ada');
    const status = await profileSessionStatus(
      activity,
      calendar({
        assistant: [
          { status: 'active', nextDueAt: 300 },
          { status: 'paused', nextDueAt: 100 },
          { status: 'active', nextDueAt: 200 },
          { status: 'active', nextDueAt: null },
          { status: 'active', nextDueAt: 900, source: CALENDAR_CHECK_IN_SOURCE },
          { status: 'paused', nextDueAt: 400, source: CALENDAR_CHECK_IN_SOURCE },
        ],
        'idle-assistant': [],
        'down-assistant': 'unavailable',
      }),
      'rhea',
      undefined,
      undefined,
      wake({
        assistant: [
          { slot: 'reminder', at: 900 },
          { slot: 'routine', at: 750 },
        ],
        'idle-assistant': [],
      }),
    );
    expect(status).toEqual([
      { sessionId: 'assistant', workspaceId: 'ws', bot: true, nextCheckInAt: 750, nextEventAt: 200 },
      { sessionId: 'chat', workspaceId: 'ws', bot: false },
      { sessionId: 'idle-assistant', workspaceId: 'ws', bot: true },
      { sessionId: 'down-assistant', workspaceId: 'ws', bot: true },
    ]);
  });

  it('treats every session as a plain chat without Calendar, and forgets closed or switched sessions', async () => {
    const activity = createProfileActivity();
    activity.set({ sessionId: 'a', workspaceId: 'ws' }, 'rhea');
    activity.set({ sessionId: 'b' }, 'rhea');
    expect(await profileSessionStatus(activity, undefined, 'rhea')).toEqual([
      { sessionId: 'a', workspaceId: 'ws', bot: false },
      { sessionId: 'b', bot: false },
    ]);
    activity.set({ sessionId: 'a', workspaceId: 'ws' }, 'ada');
    activity.remove('b');
    expect(activity.sessions('rhea')).toEqual([]);
    expect(activity.sessions('ada')).toEqual([{ sessionId: 'a', workspaceId: 'ws' }]);
  });

  it('reads host trusted assistant status independently when Calendar is absent, leaving schedule fields unknown', async () => {
    const activity = createProfileActivity();
    activity.set({ sessionId: 'assistant-a', workspaceId: 'ws', isTrustedAssistant: async () => true }, 'rhea');
    activity.set({ sessionId: 'chat-a', workspaceId: 'ws', isTrustedAssistant: async () => false }, 'rhea');
    expect(await profileSessionStatus(activity, undefined, 'rhea')).toEqual([
      { sessionId: 'assistant-a', workspaceId: 'ws', bot: true },
      { sessionId: 'chat-a', workspaceId: 'ws', bot: false },
    ]);
    expect(
      await profileSessionStatus(activity, undefined, 'rhea', 'ws', {
        isTrustedAssistant: ({ sessionId }) => sessionId === 'chat-a',
      }),
    ).toEqual([
      { sessionId: 'assistant-a', workspaceId: 'ws', bot: false },
      { sessionId: 'chat-a', workspaceId: 'ws', bot: true },
    ]);
  });

  it('reads nextCheckInAt from Wake even when Calendar is absent', async () => {
    const activity = createProfileActivity();
    activity.set({ sessionId: 'assistant-a', workspaceId: 'ws', isTrustedAssistant: async () => true }, 'rhea');
    expect(
      await profileSessionStatus(
        activity,
        undefined,
        'rhea',
        undefined,
        undefined,
        wake({ 'assistant-a': [{ slot: 'reminder', at: 500 }] }),
      ),
    ).toEqual([{ sessionId: 'assistant-a', workspaceId: 'ws', bot: true, nextCheckInAt: 500 }]);
  });
});
