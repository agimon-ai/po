// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto';

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PeopleDock, stagePrivateFile } from '../../src/web/features/session/PeopleDock';
import { Transcript } from '../../src/web/features/session/Timeline';
import { composerSubmitBinding, onComposerSubmitted } from '../../src/web/lib/composerSubmissions';
import { bindCollaboration, currentRoom, deliverRoom } from '../../src/web/stores/collaborationStore';
import {
  composerStore,
  resetComposerStore,
  setComposerDestination,
  takeComposerDraft,
  updateComposerState,
} from '../../src/web/stores/composerStore';
import { markHostAuthOwnerChanged, setActiveSession } from '../../src/web/stores/sessionsStore';
import { sessionStoreFor } from '../../src/web/stores/sessionStore';
const id = 'remote/session';
const event = {
  actorId: 'me',
  eventId: 'mine',
  body: 'private @session:release',
  createdAt: 1,
  sequence: 1,
  attachmentIds: [],
};
const receipt = { status: 'admitted' as const, eventId: 'sent', expiresAt: 42 };
const data = {
  readRoom: async () => ({
    actorId: 'me',
    audienceRevision: 5,
    participationRevision: 2,
    state: 'on' as const,
    canInteract: true,
    canOwnSession: false,
  }),
  stageHumanAttachment: vi.fn(),
  cancelHumanAttachment: vi.fn(),
  readHumanAttachment: vi.fn(),
};
const delivery = {
  lookupReceipt: vi.fn(),
  postHumanMessage: vi.fn(),
  shareHumanMessageWithAssistant: vi.fn(),
  submitArbitrated: vi.fn(),
};
const addressed = { postHumanMessage: vi.fn(), submitArbitrated: vi.fn() };
const heartbeatPresenceLease = vi.fn(async () => ({ expiresAt: Date.now() + 30_000 }));
let release: () => void;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  release = bindCollaboration({
    sessionId: id,
    localId: 'session',
    data,
    journal: {
      heartbeatPresenceLease,
      readPeopleJournalPage: async () => ({
        events: [{ ...event, eventId: 'other', actorId: 'other', sequence: 2 }, event],
      }),
    },
    delivery,
    addressed,
  });
  await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
});
afterEach(() => {
  release();
  resetComposerStore();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
it('keeps the actor across polling but drops it on loss of interaction or host ownership', async () => {
  const actor = composerSubmitBinding(id);
  expect(actor?.actorId).toBe('me');
  await currentRoom(id)?.refresh();
  expect(composerSubmitBinding(id)).toBe(actor);
  const room = await data.readRoom();
  vi.spyOn(data, 'readRoom').mockResolvedValueOnce({ ...room, canInteract: false });
  await currentRoom(id)?.refresh();
  expect(composerSubmitBinding(id)).toBeUndefined();
  vi.mocked(data.readRoom).mockRestore();
  await currentRoom(id)?.refresh();
  expect(composerSubmitBinding(id)?.actorId).toBe('me');
  markHostAuthOwnerChanged();
  expect(composerSubmitBinding(id)).toBeUndefined();
});
it('keeps private staging out of assistant paths and cancels a late result after a round-trip switch', async () => {
  let done!: (value: unknown) => void;
  data.stageHumanAttachment.mockImplementation(
    () =>
      new Promise((resolve) => {
        done = resolve;
      }),
  );
  data.cancelHumanAttachment.mockResolvedValue({ ok: true });
  const pending = stagePrivateFile(currentRoom(id)!, new File(['private'], 'test.txt'));
  await vi.waitFor(() =>
    expect(data.stageHumanAttachment).toHaveBeenCalledWith({
      base64: btoa('private'),
      fileName: 'test.txt',
      mediaType: 'application/octet-stream',
    }),
  );
  setComposerDestination(id, 'assistant', 5, 2);
  setComposerDestination(id, 'people_only', 5, 2);
  done({ stagedId: 'late', expiresAt: Date.now() + 1000 });
  await pending;
  expect(data.cancelHumanAttachment).toHaveBeenCalledWith({ stagedId: 'late' });
  expect(composerStore.state[id]?.stagedAttachments).toBeUndefined();
  expect(composerStore.state[id]?.attachments).toEqual([]);
});
it('posts a locked draft through the isolated journal only and resolves a lost acknowledgement', async () => {
  const submitted = vi.fn();
  const stop = onComposerSubmitted(submitted);
  delivery.postHumanMessage.mockRejectedValue(new Error('lost'));
  delivery.lookupReceipt.mockResolvedValue(receipt);
  updateComposerState(id, (state) => ({ ...state, draft: 'assistant' }));
  setComposerDestination(id, 'people_only', 5, 2);
  updateComposerState(id, (state) => ({ ...state, draft: 'sentinel' }));
  expect(takeComposerDraft(id)).toBe('');
  const el = document.createElement('div');
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(PeopleDock, { room: currentRoom(id)!, locked: true })));
    expect(el.querySelector('textarea')?.value).toBe('sentinel');
    const button = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Send to people')!;
    await act(async () => {
      button.click();
      await vi.waitFor(() => expect(composerStore.state[id]?.draft).toBe(''));
    });
    const args = delivery.postHumanMessage.mock.calls[0]![0];
    expect(args.payloadDigest).toBe(
      digest(
        JSON.stringify(['session', args.clientRequestId, args.expiresAt, 5, 2, 'people_only', 'sentinel', [], []]),
      ),
    );
    expect(args.clientRequestId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab]/);
    expect(delivery.lookupReceipt).toHaveBeenCalledWith({
      clientRequestId: args.clientRequestId,
      expiresAt: args.expiresAt,
    });
    expect(submitted).not.toHaveBeenCalled();
    expect(delivery.submitArbitrated).not.toHaveBeenCalled();
  } finally {
    stop();
    await act(async () => root.unmount());
  }
  setComposerDestination(id, 'assistant', 5, 2);
  expect(takeComposerDraft(id)).toBe('assistant');
});
it('renders a separate private journal, limits sharing to the author and drops it on release', async () => {
  const room = currentRoom(id)!;
  const store = sessionStoreFor(id);
  const render = () => renderToStaticMarkup(createElement(Transcript, { sessionId: id, store, empty: null }));
  expect(render()).toContain('People only · Hidden from assistants');
  expect(render().match(/Share with assistant/g)).toHaveLength(1);
  expect(store.state.entries).toEqual([]);
  expect(await deliverRoom(room, { kind: 'share', event: { ...event, actorId: 'other' } })).toBe(false);
  delivery.shareHumanMessageWithAssistant.mockResolvedValue(receipt);
  expect(await deliverRoom(room, { kind: 'share', event })).toBe(true);
  const args = delivery.shareHumanMessageWithAssistant.mock.calls[0]![0];
  expect(args.payloadDigest).toBe(
    digest(
      JSON.stringify(['session', args.clientRequestId, args.expiresAt, 5, 2, 'share', 'mine', digest(event.body)]),
    ),
  );
  release();
  expect(render()).not.toContain('private');
});
it.each([undefined, 'operation'])(
  'arbitrates busy text with the explicit target only: %s',
  async (targetOperationId) => {
    delivery.submitArbitrated.mockResolvedValue(receipt);
    expect(await deliverRoom(currentRoom(id)!, { kind: 'assistant', message: 'request', targetOperationId })).toBe(
      true,
    );
    const args = delivery.submitArbitrated.mock.calls[0]![0];
    expect(args.payloadDigest).toBe(
      digest(
        JSON.stringify([
          'session',
          args.clientRequestId,
          args.expiresAt,
          5,
          2,
          'assistant',
          targetOperationId ? 'steer' : 'next_run',
          targetOperationId ?? null,
          'request',
          [],
          [],
        ]),
      ),
    );
  },
);
it('binds recipients and reply to the addressed digest only and never retries unaddressed', async () => {
  const room = currentRoom(id)!;
  const recipientIds = [JSON.stringify(['issuer', 'person'])];
  addressed.postHumanMessage.mockResolvedValue(receipt);
  addressed.submitArbitrated.mockRejectedValue(new Error('lost'));
  delivery.lookupReceipt.mockResolvedValue({ status: 'not_seen' });
  expect(
    await deliverRoom(room, {
      kind: 'people_only',
      recipientIds,
      replyTo: 'mine',
      message: 'hi',
      quotes: [],
      stagedIds: [],
    }),
  ).toBe(true);
  const post = addressed.postHumanMessage.mock.calls[0]![0];
  expect(post).toMatchObject({
    recipientIds,
    replyTo: 'mine',
    payloadDigest: digest(
      JSON.stringify([
        'session',
        post.clientRequestId,
        post.expiresAt,
        5,
        2,
        'people_only',
        'hi',
        [],
        [],
        'addressed',
        recipientIds,
        'mine',
      ]),
    ),
  });
  expect(
    await deliverRoom(currentRoom(id)!, { kind: 'assistant', recipientIds, message: 'hi', targetOperationId: 'run' }),
  ).toBe(false);
  const steer = addressed.submitArbitrated.mock.calls[0]![0];
  expect(steer).toMatchObject({
    recipientIds,
    payloadDigest: digest(
      JSON.stringify([
        'session',
        steer.clientRequestId,
        steer.expiresAt,
        5,
        2,
        'assistant',
        'steer',
        'run',
        'hi',
        [],
        [],
        'addressed',
        recipientIds,
        null,
      ]),
    ),
  });
  expect(delivery.submitArbitrated).not.toHaveBeenCalled();
  expect(delivery.postHumanMessage).not.toHaveBeenCalled();
});
it('renews presence only for an active visible focused session, stopping on release', async () => {
  const room = currentRoom(id)!;
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.useFakeTimers();
  try {
    await room.refresh();
    expect(heartbeatPresenceLease).not.toHaveBeenCalled();
    setActiveSession(id);
    await room.refresh();
    expect(heartbeatPresenceLease).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(heartbeatPresenceLease).toHaveBeenCalledTimes(2);
    expect(heartbeatPresenceLease.mock.calls[1]).toEqual(heartbeatPresenceLease.mock.calls[0]);
    visible.mockReturnValue('hidden');
    await vi.advanceTimersByTimeAsync(30_000);
    visible.mockReturnValue('visible');
    focus.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heartbeatPresenceLease).toHaveBeenCalledTimes(2);
    focus.mockReturnValue(true);
    await room.refresh();
    expect(heartbeatPresenceLease).toHaveBeenCalledTimes(3);
    release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heartbeatPresenceLease).toHaveBeenCalledTimes(3);
  } finally {
    setActiveSession(null);
    focus.mockRestore();
    visible.mockRestore();
    vi.useRealTimers();
  }
});
it('keeps a People only mention on a legacy room rather than posting plain text', async () => {
  release();
  release = bindCollaboration({
    sessionId: id,
    localId: 'session',
    data,
    delivery,
    journal: { readPeopleJournalPage: async () => ({ events: [] }) },
  });
  await vi.waitFor(() => expect(currentRoom(id)).toBeDefined());
  setComposerDestination(id, 'people_only', 5, 2);
  updateComposerState(id, (s) => ({
    ...s,
    draft: '@Sam',
    mentions: [{ start: 0, text: '@Sam', recipientId: JSON.stringify(['issuer', 'one']) }],
  }));
  const el = document.createElement('div');
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(PeopleDock, { room: currentRoom(id)!, locked: true })));
    const button = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Send to people')!;
    await act(async () => button.click());
    expect(delivery.postHumanMessage).not.toHaveBeenCalled();
    expect(delivery.lookupReceipt).not.toHaveBeenCalled();
    expect(composerStore.state[id]?.draft).toBe('@Sam');
  } finally {
    await act(async () => root.unmount());
  }
});
