// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { MessageLanding } from '../../src/web/features/session/MessageLanding';
import { bindCollaboration, currentRoom } from '../../src/web/stores/collaborationStore';
import { focusMessage, lookupMessage, messageFocus, messageRows } from '../../src/web/stores/messageFocus';
import { applySessionsSnapshot, resetSessions } from '../../src/web/stores/sessionsStore';
import { bindHistoryReader, clearPagedOlderHistory, setPagedOlderHistory } from '../../src/web/stores/sessionStore';

it('counts only visible summary items and preserves the qualified destination', () => {
  const summary = {
    hostMode: 'cloud' as const,
    activeActorIds: [],
    presentActorIds: [],
    attention: [
      { kind: 'mention' as const, mentionId: 'm', messageId: 'id', createdAt: 1 },
      { kind: 'reply' as const, mentionId: 'r', messageId: 'id2', createdAt: 2 },
    ],
  };
  const rows = messageRows(
    ['a/s', 'missing'],
    new Map([
      ['a/s', summary],
      ['b/s', summary],
    ]),
  );
  expect(rows.map((r) => [r.sessionId, r.item.kind])).toEqual([
    ['a/s', 'reply'],
    ['a/s', 'mention'],
  ]);
});
it('finds the exact private event seven pages back and stops on stale authority', async () => {
  const events = Array.from({ length: 701 }, (_, i) => ({
    actorId: 'a',
    eventId: String(i),
    sequence: i + 1,
    body: 'private ' + i,
    createdAt: 1,
    attachmentIds: [],
  })).reverse();
  const readPeopleJournalPage = vi.fn(
    async ({ beforeSequence = Infinity, limit }: { beforeSequence?: number; limit: number }) => ({
      events: events.filter((e) => e.sequence < beforeSequence).slice(0, limit),
    }),
  );
  const journal = {
    readPeopleJournalPage,
    lookupMessageWindow: async ({ journal }: { journal: 'assistant' | 'people_only' }) => ({
      journal,
      eventIds: journal === 'assistant' ? [] : ['0'],
    }),
  };
  expect(await lookupMessage(journal, '0', () => true)).toEqual({ event: events.at(-1) });
  expect(readPeopleJournalPage).toHaveBeenCalledTimes(8);
  expect(await lookupMessage(journal, 'wrong', () => true)).toBeUndefined();
  expect(await lookupMessage(journal, '0', () => false)).toBeUndefined();
  expect(readPeopleJournalPage).toHaveBeenCalledTimes(8);
});
it('opens only the placed assistant input after seven history requests', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const id = 'session-1';
  applySessionsSnapshot({
    sessions: [
      {
        id,
        name: 'Conversation',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
      },
    ],
  });
  focusMessage(id, 'receipt');
  const target = messageFocus.state!;
  const lookupMessageWindow = vi.fn(async () => ({ journal: 'assistant' as const, eventIds: ['placed'] }));
  const release = bindCollaboration({
    sessionId: id,
    localId: id,
    data: {
      readRoom: async () => ({
        actorId: 'me',
        audienceRevision: 1,
        participationRevision: 1,
        state: 'on',
        canInteract: false,
        canOwnSession: false,
      }),
      stageHumanAttachment: vi.fn(),
      cancelHumanAttachment: vi.fn(),
      readHumanAttachment: vi.fn(),
    },
    delivery: {
      lookupReceipt: vi.fn(),
      postHumanMessage: vi.fn(),
      shareHumanMessageWithAssistant: vi.fn(),
      submitArbitrated: vi.fn(),
    },
    journal: { lookupMessageWindow, readPeopleJournalPage: async () => ({ events: [] }) },
  });
  const root = createRoot(document.createElement('div'));
  const read = vi.fn(() => {
    setPagedOlderHistory(id, { hasMore: true, loading: true });
    return true;
  });
  const unbind = bindHistoryReader(id, read);
  try {
    await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
    for (let i = 0; i <= 7; i++)
      await act(async () => {
        setPagedOlderHistory(id, { hasMore: i < 7, loading: false });
        root.render(
          createElement(MessageLanding, {
            target,
            entries: [{ kind: 'user', id: i === 7 ? 'placed' : String(i), text: 'input ' + i }],
          }),
        );
      });
    expect(lookupMessageWindow).toHaveBeenCalledWith({ journal: 'assistant', eventId: 'receipt', limit: 1 });
    expect(read).toHaveBeenCalledTimes(7);
    expect(document.body.textContent).toContain('input 7');
    await act(async () => applySessionsSnapshot({ sessions: [] }));
    expect(document.body.textContent).not.toContain('input 7');
    expect(document.body.textContent).toContain('no longer have access');
    expect(document.body.textContent).not.toContain('Retry');
  } finally {
    await act(async () => root.unmount());
    unbind();
    release();
    messageFocus.setState(() => null);
    clearPagedOlderHistory(id);
    resetSessions();
    vi.unstubAllGlobals();
  }
});

it.each(['access_revoked', 'forbidden', 'offline'])('does not probe People-only after %s', async (code) => {
  const journal = { lookupMessageWindow: vi.fn().mockRejectedValue({ code }), readPeopleJournalPage: vi.fn() };
  await expect(lookupMessage(journal, 'target', () => true)).rejects.toEqual({ code });
  expect(journal.lookupMessageWindow).toHaveBeenCalledTimes(1);
  expect(journal.readPeopleJournalPage).not.toHaveBeenCalled();
});
