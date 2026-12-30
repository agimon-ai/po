import { describe, expect, it } from 'vitest';

import { catchUpIsFresh, transcriptCatchUp, unreadAfter } from '../../src/web/lib/transcriptCatchUp';

const base = {
  entryIds: ['a', 'b', 'c'],
  lastSeenEntryId: 'c',
  following: false,
  hasNewerHistory: false,
  newerActivityWhileDetached: false,
  streaming: false,
  distanceFromBottom: 0,
  viewportHeight: 600,
};

describe('transcriptCatchUp', () => {
  it('is live at the tail, even with entries after the last seen one', () => {
    expect(transcriptCatchUp({ ...base, following: true, lastSeenEntryId: 'a' })).toEqual({ kind: 'live' });
  });

  it('counts unread entries and names the first one', () => {
    expect(transcriptCatchUp({ ...base, lastSeenEntryId: 'a' })).toEqual({
      kind: 'unread',
      count: 2,
      firstUnreadEntryId: 'b',
    });
    expect(transcriptCatchUp({ ...base, lastSeenEntryId: 'b' })).toMatchObject({ kind: 'unread', count: 1 });
  });

  it('never invents unread work from a missing baseline', () => {
    expect(unreadAfter(['a', 'b'], null)).toEqual({ count: 0, firstUnreadEntryId: null });
    expect(unreadAfter(['a', 'b'], 'gone')).toEqual({ count: 0, firstUnreadEntryId: null });
  });

  it('shows streaming when Po works below with nothing new landed', () => {
    const state = transcriptCatchUp({ ...base, streaming: true });
    expect(state).toEqual({ kind: 'streaming' });
    expect(catchUpIsFresh(state)).toBe(true);
  });

  it('reports a detached window, fresh only with newer activity', () => {
    const calm = transcriptCatchUp({ ...base, following: true, hasNewerHistory: true });
    expect(calm).toEqual({ kind: 'detached', newerActivity: false });
    expect(catchUpIsFresh(calm)).toBe(false);
    const fresh = transcriptCatchUp({ ...base, hasNewerHistory: true, newerActivityWhileDetached: true });
    expect(fresh).toEqual({ kind: 'detached', newerActivity: true });
    expect(catchUpIsFresh(fresh)).toBe(true);
  });

  it('is away only beyond one viewport up', () => {
    expect(transcriptCatchUp({ ...base, distanceFromBottom: 400 })).toEqual({ kind: 'live' });
    const away = transcriptCatchUp({ ...base, distanceFromBottom: 900 });
    expect(away).toEqual({ kind: 'away' });
    expect(catchUpIsFresh(away)).toBe(false);
  });

  it('keeps viewports independent: each derives from its own last seen entry', () => {
    const entryIds = ['a', 'b', 'c', 'd'];
    const caughtUp = transcriptCatchUp({ ...base, entryIds, lastSeenEntryId: 'd' });
    const behind = transcriptCatchUp({ ...base, entryIds, lastSeenEntryId: 'b' });
    expect(caughtUp.kind).toBe('live');
    expect(behind).toMatchObject({ kind: 'unread', count: 2, firstUnreadEntryId: 'c' });
  });
});
