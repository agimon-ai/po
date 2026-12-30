import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { requestSessionProtocolFrame, sendSessionProtocolFrame } from '../../src/web/lib/sessionProtocolCommands';

vi.mock('../../src/web/lib/sessionProtocolCommands', () => ({
  hasSessionProtocol: (sessionId: string) => sessionId !== 'not-open',
  requestSessionProtocolFrame: vi.fn(),
  sendSessionProtocolFrame: vi.fn(),
}));
import type { SessionSummary } from '../../src/types/hub';
import {
  abortCommand,
  clearQueueCommand,
  dialogCancelled,
  dialogConfirmed,
  dialogValue,
  followUpCommand,
  getAvailableModelsCommand,
  getAvailableThinkingLevelsCommand,
  getCommandsCommand,
  getSessionStatsCommand,
  getStateCommand,
  promptCommand,
  promoteQueuedCommand,
  setModelCommand,
  setThinkingLevelCommand,
  steerCommand,
} from '../../src/web/lib/commands';
import { appendUserPrompt } from '../../src/web/lib/sessionModel';
import {
  bindTransport,
  notifyHubConnected,
  onHubConnected,
  releaseTransport,
  sendFrame,
  sendHubFrame,
} from '../../src/web/lib/transport';
import { composerStore, resetComposerStore, updateComposerState } from '../../src/web/stores/composerStore';
import { getInAppNoticeState, resetInAppNotices } from '../../src/web/stores/inAppNoticeStore';
import {
  closeNewSession,
  newSessionStore,
  openNewSession,
  resetNewSessionStore,
} from '../../src/web/stores/newSessionStore';
import {
  closePalette,
  openPalette,
  paletteStore,
  setPalettePath,
  togglePalette,
} from '../../src/web/stores/paletteStore';
import {
  applySessionBacklog,
  applySessionInteractions,
  applySessionRemoved,
  applySessionsSnapshot,
  applySessionUpsert,
  beginSessionTransfer,
  completeSessionTransfer,
  markHostAuthOwnerChanged,
  markSocketClosed,
  markUpdateRequired,
  firstRun,
  noSessions,
  resetSessions,
  sessionsStore,
  setActiveSession,
  UPDATE_REQUIRED_REASON,
  waitForSession,
  whenSessionReady,
} from '../../src/web/stores/sessionsStore';
import {
  abortRun,
  bindHistoryReader,
  beginSessionReplay,
  answerDialogConfirm,
  answerDialogValue,
  applyProtocolQueue,
  applyProtocolTranscript,
  applySessionFrame,
  applySessionLifecycle,
  cancelDialog,
  clearQueuedMessages,
  deleteQueuedMessage,
  endSessionReplay,
  dropSessionStore,
  loadModelChoices,
  promoteQueuedMessage,
  queueFollowUp,
  refreshSessionFacts,
  renameSession,
  releaseProtocolTranscript,
  resetSessionStore,
  resetSessionStores,
  runCommand,
  selectModel,
  selectThinkingLevel,
  selectFastMode,
  rewindAvailability,
  rewindToMessage,
  rewindToMessageWithAck,
  sessionStoreFor,
  submitMessage,
  submitMessageWithAck,
} from '../../src/web/stores/sessionStore';
import {
  applyThreadTranscriptFrame,
  bindThreadReader,
  dropHostThreads,
  dropThreads,
  heldThreads,
  resetThreads,
  resubscribeThreads,
  subscribeThread,
  threadStoreKey,
  unsubscribeThread,
} from '../../src/web/stores/threadStore';
import {
  closeTransientTab,
  dropTransientTabs,
  findTransientTab,
  openTransientTab,
  setTransientTabSession,
  resetTransientTabs,
  transientTabsOf,
  transientTabsStore,
} from '../../src/web/stores/transientTabsStore';

type Frame = Record<string, unknown>;

let sent: Frame[] = [];

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    name: 'untitled',
    cwd: `/workspace/${id}`,
    createdAt: `2026-08-24T00:00:0${id.length}.000Z`,
    updatedAt: '2026-08-24T00:00:00.000Z',
    phase: 'idle',
    phaseSince: '2026-08-24T00:00:00.000Z',
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

beforeEach(() => {
  sent = [];
  resetSessionStores();
  resetSessions();
  resetNewSessionStore();
  bindTransport((frame) => sent.push(frame as Frame));
  // A tagged test log joins both send boundaries, not a legacy wire envelope.
  vi.mocked(sendSessionProtocolFrame)
    .mockReset()
    .mockImplementation((sessionId, frame) => {
      sent.push({ type: 'session_command', sessionId, frame });
    });
  vi.mocked(requestSessionProtocolFrame)
    .mockReset()
    .mockImplementation(async (sessionId, frame) => {
      sent.push({ type: 'session_command', sessionId, frame });
      return {
        success: true,
        data: frame.type === 'remove_queued' ? 'removed' : frame.type === 'promote_queued' ? 'promoted' : undefined,
      };
    });
});

describe('command builders', () => {
  it('name the frames the RPC protocol expects', () => {
    expect(promptCommand('a')).toEqual({ type: 'prompt', message: 'a' });
    expect(steerCommand('b')).toEqual({ type: 'steer', message: 'b' });
    expect(followUpCommand('c')).toEqual({ type: 'follow_up', message: 'c' });
    const images = [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }];
    expect(promptCommand('look', images)).toEqual({ type: 'prompt', message: 'look', images });
    expect(steerCommand('look', images)).toEqual({ type: 'steer', message: 'look', images });
    expect(followUpCommand('look', images)).toEqual({ type: 'follow_up', message: 'look', images });
    expect(abortCommand()).toEqual({ type: 'abort' });
    expect(clearQueueCommand()).toEqual({ type: 'clear_queue' });
    expect(promoteQueuedCommand('selected')).toEqual({ type: 'promote_queued', id: 'selected' });
    expect(promoteQueuedCommand('selected', 'active')).toEqual({
      type: 'promote_queued',
      id: 'selected',
      operationId: 'active',
    });
    expect(getStateCommand()).toEqual({ type: 'get_state' });
    expect(getSessionStatsCommand()).toEqual({ type: 'get_session_stats' });
    expect(getCommandsCommand()).toEqual({ type: 'get_commands' });
    expect(getAvailableModelsCommand()).toEqual({ type: 'get_available_models' });
    expect(getAvailableThinkingLevelsCommand()).toEqual({ type: 'get_available_thinking_levels' });
    expect(setModelCommand('openai', 'gpt-5.6')).toEqual({ type: 'set_model', provider: 'openai', modelId: 'gpt-5.6' });
    expect(setThinkingLevelCommand('high')).toEqual({ type: 'set_thinking_level', level: 'high' });
    expect(dialogValue('1', 'v')).toEqual({ type: 'extension_ui_response', id: '1', value: 'v' });
    expect(dialogConfirmed('2', false)).toEqual({ type: 'extension_ui_response', id: '2', confirmed: false });
    expect(dialogCancelled('3')).toEqual({ type: 'extension_ui_response', id: '3', cancelled: true });
  });
});

describe('transcript ownership', () => {
  const applyLegacyAssistant = (id: string, text: string) => {
    applySessionFrame('s1', { type: 'message_start', message: { id, role: 'assistant', content: [] } });
    applySessionFrame('s1', {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
    });
    applySessionFrame('s1', {
      type: 'message_end',
      message: { id, role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' },
    });
  };

  it('uses legacy frames until the protocol publishes a transcript', () => {
    applyLegacyAssistant('legacy-1', 'live fallback');

    expect(sessionStoreFor('s1').state.entries).toEqual([
      expect.objectContaining({ kind: 'assistant', text: 'live fallback' }),
    ]);
  });

  it('places a notice folded before the first snapshot by its time, not at the top', () => {
    const notice = {
      kind: 'notice' as const,
      id: 'n0',
      text: '[fallback] switched',
      tone: 'info' as const,
      timestamp: 20,
    };
    sessionStoreFor('s1').setState((state) => ({ ...state, entries: [notice] }));
    const at = (id: string, timestamp: number) => ({ kind: 'user' as const, id, text: id, timestamp });
    applyProtocolTranscript('s1', [at('early', 10), at('late', 30)], false);
    expect(sessionStoreFor('s1').state.entries.map(({ id }) => id)).toEqual(['early', 'n0', 'late']);
  });
  it.each([false, true])(
    'sends a prompt without guessing a steer target and waits for durable publication while active=%s',
    async (active) => {
      const images = [{ type: 'image' as const, data: 'bG9jYWw=', mimeType: 'image/png' }];
      applyProtocolTranscript('s1', [], active);
      applySessionLifecycle('s1', {
        revision: 1,
        operation: active ? { id: 'running', kind: 'run', status: 'open' } : null,
        paused: false,
        queue: [],
      });
      await expect(submitMessageWithAck('  stay visible  ', images, 's1')).resolves.toBe(true);
      expect(requestSessionProtocolFrame).toHaveBeenLastCalledWith('s1', {
        type: 'prompt',
        message: 'stay visible',
        images,
        clientRequestId: expect.stringMatching(/^client:/),
      });
      expect(sessionStoreFor('s1').state.entries).toEqual([]);
      const published = {
        kind: 'user' as const,
        id: 'published-1',
        text: 'stay visible',
        images: [{ data: 'bG9jYWw=', mimeType: 'image/png' }],
      };
      applyProtocolTranscript('s1', [published], active);
      expect(sessionStoreFor('s1').state.entries).toEqual([published]);
      await submitMessageWithAck('stay visible', images, 's1');
      expect(sessionStoreFor('s1').state.entries).toEqual([published]);
      applyProtocolTranscript('s1', [published, { ...published, id: 'published-2' }], active);
      expect(sessionStoreFor('s1').state.entries.map(({ id }) => id)).toEqual(['published-1', 'published-2']);
      expect(sessionStoreFor('s1').state.pendingUserEntries).toEqual([]);
    },
  );

  it('shows one transcript entry even when published before acknowledgment', async () => {
    applyProtocolTranscript('s1', [], true);
    vi.mocked(requestSessionProtocolFrame).mockImplementationOnce(async () => {
      expect(sessionStoreFor('s1').state.entries).toEqual([]);
      applyProtocolTranscript('s1', [{ kind: 'user', id: 'published', text: 'say it once' }], true);
      return { success: true };
    });
    await expect(submitMessageWithAck('say it once', [], 's1')).resolves.toBe(true);
    expect(sessionStoreFor('s1').state.entries).toEqual([{ kind: 'user', id: 'published', text: 'say it once' }]);
  });

  it.each(['rejected', 'uncertain', 'thrown'])(
    'adds no unconfirmed prompt when a submission is %s',
    async (failure) => {
      applyProtocolTranscript('s1', [{ kind: 'user', id: 'accepted', text: 'accepted' }], false);
      vi.mocked(requestSessionProtocolFrame).mockImplementationOnce(async () => {
        expect(sessionStoreFor('s1').state.entries).toEqual([expect.objectContaining({ text: 'accepted' })]);
        if (failure === 'thrown') throw new Error('Connection failed.');
        return { success: false, error: failure === 'uncertain' ? 'Delivery uncertain.' : 'Rejected.' };
      });
      const submission = submitMessageWithAck('retry me', [], 's1');
      if (failure === 'thrown') await expect(submission).rejects.toThrow('Connection failed.');
      else await expect(submission).resolves.toBe(false);
      expect(sessionStoreFor('s1').state.entries.filter(({ kind }) => kind === 'user')).toEqual([
        expect.objectContaining({ text: 'accepted' }),
      ]);
      expect(sessionStoreFor('s1').state.pendingUserEntries).toEqual([]);
      if (failure === 'uncertain')
        expect(sessionStoreFor('s1').state.entries).toContainEqual(
          expect.objectContaining({ kind: 'notice', text: 'Delivery uncertain.' }),
        );
    },
  );

  it('keeps a server-published message when its acknowledgement is uncertain', async () => {
    applyProtocolTranscript('s1', [], true);
    vi.mocked(requestSessionProtocolFrame).mockImplementationOnce(async () => {
      applyProtocolTranscript('s1', [{ kind: 'user', id: 'published', text: 'already delivered' }], true);
      return { success: false, error: 'Delivery uncertain.' };
    });

    await expect(submitMessageWithAck('already delivered', [], 's1')).resolves.toBe(false);
    expect(sessionStoreFor('s1').state.entries.filter(({ kind }) => kind === 'user')).toEqual([
      expect.objectContaining({ text: 'already delivered' }),
    ]);
  });

  it('waits for authoritative prompt images instead of echoing a local copy', () => {
    setActiveSession('s1');
    submitMessage('stay visible', [{ type: 'image', data: 'bG9jYWw=', mimeType: 'image/png' }]);
    applyProtocolTranscript('s1', [], false);
    expect(sessionStoreFor('s1').state.entries).toEqual([]);
    const published = {
      kind: 'user' as const,
      id: 'protocol-user',
      text: 'stay visible',
      images: [{ data: 'cHVibGlzaGVk', mimeType: 'image/png' }],
    };
    applyProtocolTranscript('s1', [published], false);
    expect(sessionStoreFor('s1').state.entries).toEqual([published]);
  });

  it('keeps one stable prompt entry when the settled transcript publishes it', () => {
    applyProtocolTranscript('s1', [], true);
    setActiveSession('s1');
    submitMessage('stay in place');
    const optimisticId = 'protocol-user';

    applyProtocolTranscript('s1', [{ kind: 'user', id: 'protocol-user', text: 'stay in place' }], true);
    applySessionFrame('s1', { type: 'agent_settled' });
    applyProtocolTranscript('s1', [{ kind: 'user', id: 'protocol-user', text: 'stay in place' }], false);

    expect(sessionStoreFor('s1').state.entries).toEqual([
      { kind: 'user', id: optimisticId, text: 'stay in place' },
      expect.objectContaining({ kind: 'settled' }),
    ]);

    applyProtocolTranscript('s1', [{ kind: 'user', id: 'protocol-user', text: 'stay in place' }], false);
    expect(sessionStoreFor('s1').state.entries.filter((entry) => entry.kind === 'user')).toEqual([
      { kind: 'user', id: optimisticId, text: 'stay in place' },
    ]);
  });

  it('keeps an optimistic command where it was submitted as later protocol activity arrives', () => {
    applyProtocolTranscript(
      's1',
      [{ kind: 'assistant', id: 'assistant-1', text: 'before', thinking: '', streaming: true }],
      true,
    );
    setActiveSession('s1');
    sessionStoreFor('s1').setState((state) => ({
      ...state,
      commands: [{ name: 'mode', description: 'Select mode', source: 'extension' }],
    }));
    submitMessage('/mode voice-auto');

    applyProtocolTranscript(
      's1',
      [
        { kind: 'assistant', id: 'assistant-1', text: 'before', thinking: '', streaming: false },
        {
          kind: 'tool',
          id: 'tool-1',
          toolCallId: 'tool-1',
          name: 'narrate',
          args: {},
          argSummary: '',
          result: null,
          output: '',
          isError: false,
          running: true,
        },
      ],
      true,
    );

    expect(sessionStoreFor('s1').state.entries.map((entry) => entry.id)).toEqual([
      'assistant-1',
      expect.stringMatching(/^u/),
      'tool-1',
    ]);
  });

  it('restores journal notices in timestamp order beside protocol transcript entries', () => {
    applyProtocolTranscript(
      's1',
      [
        { kind: 'assistant', id: 'before', text: 'before', thinking: '', streaming: false, timestamp: 100 },
        { kind: 'assistant', id: 'after', text: 'after', thinking: '', streaming: false, timestamp: 300 },
      ],
      false,
    );
    applySessionFrame('s1', {
      type: 'entry_appended',
      entry: {
        id: 'notice-1',
        type: 'custom',
        customType: 'po-notification',
        timestamp: 200,
        data: { version: 1, title: '', subtitle: '', body: 'between', level: 'info' },
      },
    });

    expect(sessionStoreFor('s1').state.entries.map((entry) => ('text' in entry ? entry.text : undefined))).toEqual([
      'before',
      'between',
      'after',
    ]);
  });

  it('preserves a protocol transcript through a legacy backlog reset', () => {
    applyProtocolTranscript(
      's1',
      [{ kind: 'assistant', id: 'protocol-1', text: 'restored history', thinking: '', streaming: false }],
      false,
    );

    resetSessionStore('s1');
    applyLegacyAssistant('legacy-ignored', 'duplicate');

    expect(sessionStoreFor('s1').state.entries).toEqual([
      { kind: 'assistant', id: 'protocol-1', text: 'restored history', thinking: '', streaming: false },
    ]);
  });

  it('returns realtime ownership to legacy frames after protocol failure', () => {
    applyProtocolTranscript(
      's1',
      [{ kind: 'assistant', id: 'protocol-1', text: 'history', thinking: '', streaming: false }],
      false,
    );

    releaseProtocolTranscript('s1');
    applyLegacyAssistant('legacy-2', 'live again');

    expect(sessionStoreFor('s1').state.entries).toEqual([
      expect.objectContaining({ kind: 'assistant', text: 'history' }),
      expect.objectContaining({ kind: 'assistant', text: 'live again' }),
    ]);
  });

  it('folds the journalled copy of a published prompt after ownership returns to the journal', () => {
    // The protocol claims the optimistic prompt, then its socket drops and the
    // journal reports the same message. Without the claim record that copy
    // reads as a new prompt and lands below the settled divider, which is the
    // reader's own message recapped after the agent has finished.
    applyProtocolTranscript('s1', [], true);
    setActiveSession('s1');
    sessionStoreFor('s1').setState((state) => appendUserPrompt(state, 'say it once'));
    const optimisticId = sessionStoreFor('s1').state.entries[0]?.id;
    applyProtocolTranscript('s1', [{ kind: 'user', id: 'protocol-user', text: 'say it once' }], true);
    applySessionFrame('s1', { type: 'agent_settled' });

    releaseProtocolTranscript('s1');
    applySessionFrame('s1', {
      type: 'entry_appended',
      entry: {
        id: 'journal-1',
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'say it once' }] },
      },
    });

    expect(sessionStoreFor('s1').state.entries).toEqual([
      { kind: 'user', id: optimisticId, sourceEntryId: 'protocol-user', text: 'say it once' },
      expect.objectContaining({ kind: 'settled' }),
    ]);
  });

  it('folds every re-published copy of a prompt into the entry that stands', () => {
    // The hub re-reads the journal at each run boundary and re-publishes user
    // messages, because no live frame carries one. A claim consumed by the first
    // of those copies left the next one reading as a new prompt, which is the
    // reader's own message appearing again below the settled divider.
    applyProtocolTranscript('s1', [], true);
    setActiveSession('s1');
    sessionStoreFor('s1').setState((state) => appendUserPrompt(state, 'say it once'));
    const optimisticId = sessionStoreFor('s1').state.entries[0]?.id;
    applyProtocolTranscript('s1', [{ kind: 'user', id: 'protocol-user', text: 'say it once' }], true);
    applySessionFrame('s1', { type: 'agent_settled' });
    releaseProtocolTranscript('s1');

    for (const id of ['journal-1', 'journal-2']) {
      applySessionFrame('s1', {
        type: 'entry_appended',
        entry: { id, type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'say it once' }] } },
      });
    }

    expect(sessionStoreFor('s1').state.entries).toEqual([
      { kind: 'user', id: optimisticId, sourceEntryId: 'protocol-user', text: 'say it once' },
      expect.objectContaining({ kind: 'settled' }),
    ]);
  });

  it('remembers a journalled prompt it dropped, so the same entry cannot arrive again', () => {
    // While the protocol owns the transcript the journal's copy is dropped. The
    // id is kept all the same: the hub republishes that entry at the next run
    // boundary, and by then ownership may have returned to the journal.
    applyProtocolTranscript('s1', [], true);
    setActiveSession('s1');
    sessionStoreFor('s1').setState((state) => appendUserPrompt(state, 'say it once'));
    const optimisticId = sessionStoreFor('s1').state.entries[0]?.id;
    applyProtocolTranscript('s1', [{ kind: 'user', id: 'protocol-user', text: 'say it once' }], true);
    const journalled = {
      type: 'entry_appended',
      entry: {
        id: 'journal-1',
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'say it once' }] },
      },
    };
    applySessionFrame('s1', journalled);
    applySessionFrame('s1', { type: 'agent_settled' });

    releaseProtocolTranscript('s1');
    applySessionFrame('s1', journalled);

    expect(sessionStoreFor('s1').state.entries).toEqual([
      { kind: 'user', id: optimisticId, sourceEntryId: 'protocol-user', text: 'say it once' },
      expect.objectContaining({ kind: 'settled' }),
    ]);
  });
});
describe('replay projections', () => {
  it('keeps live-only status and widget keys through a no-protocol backlog reset', () => {
    const sessionId = 'replay-projection';
    beginSessionReplay(sessionId);
    applySessionFrame(sessionId, {
      type: 'extension_ui_request',
      method: 'setStatus',
      statusKey: 'live-status',
      statusText: 'live',
    });
    applySessionFrame(sessionId, {
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'live-widget',
      widgetLines: ['live'],
    });

    resetSessionStore(sessionId);

    expect(sessionStoreFor(sessionId).state.statuses).toEqual({ 'live-status': 'live' });
    expect(sessionStoreFor(sessionId).state.widgets).toEqual(['live-widget']);
    applySessionFrame(
      sessionId,
      { type: 'extension_ui_request', method: 'setStatus', statusKey: 'live-status', statusText: 'stale' },
      { replay: true },
    );
    applySessionFrame(
      sessionId,
      { type: 'extension_ui_request', method: 'setWidget', widgetKey: 'live-widget', widgetLines: [] },
      { replay: true },
    );

    expect(sessionStoreFor(sessionId).state.statuses).toEqual({ 'live-status': 'live' });
    expect(sessionStoreFor(sessionId).state.widgets).toEqual(['live-widget']);
    endSessionReplay(sessionId);
  });
});

describe('transport', () => {
  it('routes session commands through the typed binding without a hub envelope', () => {
    vi.mocked(sendSessionProtocolFrame).mockImplementation(() => undefined);
    sendFrame('s1', promptCommand('hello'));
    expect(sendSessionProtocolFrame).toHaveBeenCalledExactlyOnceWith('s1', { type: 'prompt', message: 'hello' });
    expect(sent).toEqual([]);
  });

  it.each(['computer_use_state', 'other_extension'])('routes %s payload frames through the channel sender', (type) => {
    const frame = { type, payload: { action: 'status' } };
    sendFrame('s1', frame);
    expect(sent).toEqual([{ ...frame, sessionId: 's1' }]);
    expect(sendSessionProtocolFrame).not.toHaveBeenCalled();
    expect(frame).toEqual({ type, payload: { action: 'status' } });
  });

  it.each([null, false, undefined])('routes extension frames with a %s payload by shape, not truthiness', (payload) => {
    sendFrame('s1', { type: 'other_extension', sessionId: 'stale', payload });
    expect(sent).toEqual([{ type: 'other_extension', sessionId: 's1', payload }]);
    expect(sendSessionProtocolFrame).not.toHaveBeenCalled();
  });

  it('sends hub frames unenveloped', () => {
    sendHubFrame({ type: 'subscribe', sessionId: 's1' });
    expect(sent).toEqual([{ type: 'subscribe', sessionId: 's1' }]);
  });

  it('notifies hub connection subscribers until they unsubscribe', () => {
    let connections = 0;
    const unsubscribe = onHubConnected(() => (connections += 1));

    notifyHubConnected();
    notifyHubConnected();
    unsubscribe();
    notifyHubConnected();

    expect(connections).toBe(2);
  });
  it('propagates a disconnected session binding rather than silently dropping a command', () => {
    releaseTransport();
    vi.mocked(sendSessionProtocolFrame).mockImplementation(() => {
      throw new Error('The session protocol is not connected.');
    });
    expect(() => sendFrame('s1', { type: 'prompt' })).toThrow('The session protocol is not connected.');
    expect(sent).toEqual([]);
  });
});

describe('sessionsStore', () => {
  it('hydrates from a snapshot and sorts the rail by creation', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('late'), summary('x')] });
    expect(sessionsStore.state.hydrated).toBe(true);
    // 'x' is older by the createdAt scheme above (shorter id).
    expect(sessionsStore.state.order).toEqual(['x', 'late']);
  });

  it('pins coordinators ahead of older sessions', () => {
    applySessionsSnapshot({
      type: 'sessions_snapshot',
      sessions: [summary('x'), summary('late', { sessionProvenance: COORDINATOR_SESSION_PROVENANCE })],
    });
    expect(sessionsStore.state.order).toEqual(['late', 'x']);
  });

  it('tracks a transfer until that same session completes', () => {
    beginSessionTransfer('a');
    beginSessionTransfer('a');
    completeSessionTransfer('b');
    expect(sessionsStore.state.transferringToId).toBe('a');

    completeSessionTransfer('a');
    expect(sessionsStore.state.transferringToId).toBeNull();
  });

  it('upserts one session without touching the others', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a'), summary('b')] });
    applySessionUpsert({ type: 'session_upsert', session: summary('b', { phase: 'turn' }) });
    expect(sessionsStore.state.byId.b.summary.phase).toBe('turn');
    expect(sessionsStore.state.byId.a.summary.phase).toBe('idle');
  });

  it('removes a session that left', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a'), summary('b')] });
    applySessionRemoved({ type: 'session_removed', sessionId: 'a' });
    expect(sessionsStore.state.order).toEqual(['b']);
  });

  it('keeps a refusal sticky per session while the hub retries underneath', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a'), summary('b')] });
    applySessionUpsert({
      type: 'session_upsert',
      session: summary('a', { attach: 'refused', attachReason: 'Another client already holds this session.' }),
    });
    applySessionUpsert({ type: 'session_upsert', session: summary('a', { attach: 'connecting' }) });
    expect(sessionsStore.state.byId.a.attach).toBe('refused');
    expect(sessionsStore.state.byId.a.reason).toMatch(/Another client/);
    // The other session's churn is unaffected.
    expect(sessionsStore.state.byId.b.attach).toBe('attached');

    applySessionUpsert({ type: 'session_upsert', session: summary('a', { attach: 'attached' }) });
    expect(sessionsStore.state.byId.a.attach).toBe('attached');
  });

  it('records what a subscribe replayed', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a')] });
    applySessionBacklog('a', 7, 2);
    expect(sessionsStore.state.byId.a).toMatchObject({ replayed: 7, dropped: 2 });
  });

  it('marks every session offline when the page socket dies', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a'), summary('b')] });
    markSocketClosed();
    expect(sessionsStore.state.byId.a.attach).toBe('offline');
    expect(sessionsStore.state.byId.b.attach).toBe('offline');
    expect(sessionsStore.state.byId.a.reason).toBe('The cockpit lost its bridge.');
  });

  it('keeps every session waiting on an update through later lists and upserts', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a')] });
    markUpdateRequired();
    expect(sessionsStore.state.updateRequired).toBe(true);
    expect(sessionsStore.state.byId.a).toMatchObject({ attach: 'offline', reason: UPDATE_REQUIRED_REASON });

    // An HTTP list still reports sessions attached, including one this page has not seen.
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a'), summary('b')] });
    applySessionUpsert({ type: 'session_upsert', session: summary('a', { phase: 'turn' }) });
    markSocketClosed();
    for (const id of ['a', 'b'])
      expect(sessionsStore.state.byId[id]).toMatchObject({ attach: 'offline', reason: UPDATE_REQUIRED_REASON });
    expect(sessionsStore.state.byId.a.summary.phase).toBe('turn');
  });

  it('ignores a malformed summary', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [{ name: 'no-id' }] });
    expect(sessionsStore.state.order).toEqual([]);
  });

  it('waits for a created session to appear before reporting it', async () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a')] });
    await expect(waitForSession('a')).resolves.toBe(true);

    const pending = waitForSession('fresh');
    applySessionUpsert({ type: 'session_upsert', session: summary('fresh') });
    await expect(pending).resolves.toBe(true);

    await expect(waitForSession('never', 20)).resolves.toBe(false);
  });

  it('runs once a session is attached and bound, and skips one that never gets ready', async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const ready = whenSessionReady('late', run);
      applySessionUpsert({ type: 'session_upsert', session: summary('late', { attach: 'connecting' }) });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(run).not.toHaveBeenCalled();
      applySessionUpsert({ type: 'session_upsert', session: summary('late') });
      await vi.advanceTimersByTimeAsync(1_000);
      await ready;
      expect(run).toHaveBeenCalledTimes(1);

      // Attached, but its protocol never binds.
      const never = vi.fn();
      applySessionUpsert({ type: 'session_upsert', session: summary('not-open') });
      const skipped = whenSessionReady('not-open', never);
      await vi.advanceTimersByTimeAsync(31_000);
      await skipped;
      expect(never).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports callback errors via browser telemetry without rejecting whenSessionReady', async () => {
    vi.useFakeTimers();
    const browserTelemetry = await import('../../src/web/lib/browserTelemetry');
    const errorSpy = vi.spyOn(browserTelemetry, 'recordBrowserError').mockImplementation(() => {});
    try {
      const failure = new Error('ready callback failed');
      const ready = whenSessionReady('failing-ready', async () => {
        throw failure;
      });
      applySessionUpsert({ type: 'session_upsert', session: summary('failing-ready') });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(ready).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith('unhandled_rejection', failure, 'failing-ready');
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('menuStore', () => {
  it('anchors a fresh selection command and expires a stale one', async () => {
    const { setPendingMenu, clearPendingMenu, pendingMenuFor } = await import('../../src/web/stores/menuStore');
    clearPendingMenu();
    expect(pendingMenuFor(Date.now())).toBeNull();

    setPendingMenu('mode');
    expect(pendingMenuFor(Date.now())).toBe('mode');
    // A dialog arriving long after the click is not this menu.
    expect(pendingMenuFor(Date.now() + 60_000)).toBeNull();

    clearPendingMenu();
    expect(pendingMenuFor(Date.now())).toBeNull();
  });

  it('spends the anchor on the dialog that answers it, and releases the claim', async () => {
    const { claimDialogMenu, menuStore, releaseDialogMenu, resetMenuStore, setPendingMenu } =
      await import('../../src/web/stores/menuStore');
    resetMenuStore();

    setPendingMenu('domains');
    expect(claimDialogMenu('d1')).toEqual({ dialogId: 'd1', menu: 'domains' });
    expect(menuStore.state.claimed).toEqual({ dialogId: 'd1', menu: 'domains' });
    // The anchor is spent: a second dialog is nobody's menu.
    expect(claimDialogMenu('d2')).toBeNull();
    expect(menuStore.state.pending).toBeNull();

    setPendingMenu('mode');
    claimDialogMenu('d3');
    releaseDialogMenu('other');
    expect(menuStore.state.claimed).toEqual({ dialogId: 'd3', menu: 'mode' });
    releaseDialogMenu('d3');
    expect(menuStore.state.claimed).toBeNull();
    resetMenuStore();
  });
});

describe('promptFocus', () => {
  it('hands the keyboard back to the registered input, and never to a disabled one', async () => {
    const { focusPrompt, registerPromptInput } = await import('../../src/web/lib/promptFocus');

    let focused = 0;
    const selections: Array<[number, number]> = [];
    const input = {
      disabled: false,
      focus: () => (focused += 1),
      setSelectionRange: (start: number, end: number) => selections.push([start, end]),
    } as unknown as HTMLTextAreaElement;
    const release = registerPromptInput(input);
    focusPrompt(3);
    expect(focused).toBe(1);
    expect(selections).toEqual([[3, 3]]);

    let replacementFocused = 0;
    const replacement = {
      disabled: false,
      focus: () => (replacementFocused += 1),
      setSelectionRange: () => undefined,
    } as unknown as HTMLTextAreaElement;
    const releaseReplacement = registerPromptInput(replacement);
    release();
    focusPrompt();
    expect(replacementFocused).toBe(1);
    releaseReplacement();
    registerPromptInput(input);
    // A composer with no session behind it cannot take the caret.
    (input as unknown as { disabled: boolean }).disabled = true;
    focusPrompt();
    expect(focused).toBe(1);

    (input as unknown as { disabled: boolean }).disabled = false;
    const finalRelease = registerPromptInput(input);
    finalRelease();
    focusPrompt();
    expect(focused).toBe(1);

    // Registering null is how a composer that never mounted stays harmless.
    registerPromptInput(null);
    expect(() => focusPrompt()).not.toThrow();
  });
});

describe('noSessions', () => {
  it('stays false before the hub has answered, whatever the order looks like', () => {
    // An empty order before hydration only means no snapshot has arrived, and
    // reading it as "no sessions" would flash onboarding at someone with ten.
    expect(sessionsStore.state.hydrated).toBe(false);
    expect(noSessions(sessionsStore.state)).toBe(false);
  });

  it('is true once the hub has answered with nothing', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [] });
    expect(noSessions(sessionsStore.state)).toBe(true);
    expect(firstRun(sessionsStore.state)).toBe(true);
  });

  it('is false while any session exists, and true again once the last one goes', () => {
    applySessionsSnapshot({ type: 'sessions_snapshot', sessions: [summary('a')] });
    expect(noSessions(sessionsStore.state)).toBe(false);

    applySessionRemoved({ type: 'session_removed', sessionId: 'a' });
    expect(firstRun(sessionsStore.state)).toBe(false);
    expect(noSessions(sessionsStore.state)).toBe(true);
  });
});

describe('newSessionStore', () => {
  it('opens and closes, so every entry point drives one dialog', () => {
    expect(newSessionStore.state.open).toBe(false);
    openNewSession();
    expect(newSessionStore.state.open).toBe(true);

    // Opening an already-open dialog publishes nothing to re-render.
    const held = newSessionStore.state;
    openNewSession();
    expect(newSessionStore.state).toBe(held);

    closeNewSession();
    expect(newSessionStore.state.open).toBe(false);
    const closed = newSessionStore.state;
    closeNewSession();
    expect(newSessionStore.state).toBe(closed);
  });
});

describe('paletteStore', () => {
  it('opens, toggles, and always resets the key path', () => {
    setPalettePath('p');
    openPalette();
    expect(paletteStore.state).toEqual({ open: true, path: '' });

    setPalettePath('p');
    togglePalette();
    expect(paletteStore.state).toEqual({ open: false, path: '' });

    togglePalette();
    expect(paletteStore.state.open).toBe(true);
    closePalette();
    expect(paletteStore.state.open).toBe(false);
  });
});

describe('session store registry', () => {
  it('folds frames into the addressed session only', () => {
    applySessionFrame('a', { type: 'agent_start' });
    expect(sessionStoreFor('a').state.streaming).toBe(true);
    expect(sessionStoreFor('b').state.streaming).toBe(false);
  });

  it('resets one session for a replay without touching the rest', () => {
    applySessionFrame('a', { type: 'agent_start' });
    applySessionFrame('b', { type: 'agent_start' });
    resetSessionStore('a');
    expect(sessionStoreFor('a').state.streaming).toBe(false);
    expect(sessionStoreFor('b').state.streaming).toBe(true);
  });

  it('drops a removed session outright', () => {
    applySessionFrame('a', { type: 'agent_start' });
    dropSessionStore('a');
    expect(sessionStoreFor('a').state.streaming).toBe(false);
  });
});

describe('session actions', () => {
  it.each([false, true])(
    'publishes plain and attributed messages once, without text-based claims (ack=%s)',
    async (ack) => {
      setActiveSession('s1');
      if (ack) await submitMessageWithAck('same text', [], 's1');
      else submitMessage('same text');
      expect(sessionStoreFor('s1').state.entries).toEqual([]);
      const journal = (id: string, name?: string) => ({
        type: 'entry_appended',
        entry: {
          id,
          type: 'message',
          message: name
            ? {
                role: 'custom',
                customType: 'po-input',
                display: true,
                content: 'same text',
                details: { sender: { kind: 'human', id: `u-${id}`, name } },
              }
            : { role: 'user', content: 'same text' },
        },
      });
      for (const frame of [journal('plain'), journal('ada', 'Ada Lee'), journal('morgan', 'Morgan Chen')]) {
        applySessionFrame('s1', frame);
        applySessionFrame('s1', frame);
      }
      expect(sessionStoreFor('s1').state.entries.map(({ id }) => id)).toEqual(['plain', 'ada', 'morgan']);
      expect(sessionStoreFor('s1').state.entries[1]).toMatchObject({ sender: { name: 'Ada Lee' } });
      expect(sessionStoreFor('s1').state.entries[2]).toMatchObject({ sender: { name: 'Morgan Chen' } });
      expect(sessionStoreFor('s1').state.pendingUserEntries).toEqual([]);
    },
  );

  it.each(['skill', 'prompt'])('does not echo journaled %s expansions as actions', async (source) => {
    sessionStoreFor('s1').setState((state) => ({ ...state, commands: [{ name: 'review', description: '', source }] }));
    submitMessage('/review', [], 's1');
    await submitMessageWithAck('/review', [], 's1');
    expect(sessionStoreFor('s1').state.entries).toEqual([]);
  });

  it('preserves registered action echoes and removes only a rejected action echo', async () => {
    sessionStoreFor('s1').setState((state) => ({
      ...state,
      commands: [{ name: 'mode', description: '', source: 'extension' }],
    }));
    await submitMessageWithAck('/mode voice-auto', [], 's1');
    vi.mocked(requestSessionProtocolFrame).mockResolvedValueOnce({ success: false, error: 'Rejected' });
    await expect(submitMessageWithAck('/mode review', [], 's1')).resolves.toBe(false);
    expect(sessionStoreFor('s1').state.entries).toEqual([expect.objectContaining({ text: '/mode voice-auto' })]);
  });
  it('address the focused session by default', () => {
    setActiveSession('s1');
    submitMessage('first');
    expect(sent).toEqual([{ type: 'session_command', sessionId: 's1', frame: { type: 'prompt', message: 'first' } }]);
  });

  it('are a silent no-op while nothing is focused', () => {
    submitMessage('lost');
    abortRun();
    queueFollowUp('also lost');
    renameSession('nobody');
    expect(sent).toHaveLength(0);
  });

  it('rewinds only a non-empty item in an addressed session', () => {
    rewindToMessage('', 's1');
    rewindToMessage('message-1', null);
    setActiveSession('s1');
    rewindToMessage('message-1');

    expect(sent).toEqual([
      { type: 'session_command', sessionId: 's1', frame: { type: 'rewind', itemId: 'message-1' } },
    ]);
  });

  it('rewinds with an acknowledgement and never throws while disconnected', async () => {
    vi.mocked(sendSessionProtocolFrame).mockImplementationOnce(() => {
      throw new Error('The session protocol is not connected.');
    });
    expect(() => rewindToMessage('message-1', 's1')).not.toThrow();

    await expect(rewindToMessageWithAck('message-1', 'not-open')).resolves.toBe(false);
    expect(rewindAvailability('not-open')).toMatchObject({ available: false, reason: 'disconnected' });
    expect(rewindAvailability(null)).toMatchObject({ available: false, reason: 'disconnected' });

    expect(rewindAvailability('s1')).toEqual({ available: true });
    await expect(rewindToMessageWithAck('message-1', 's1')).resolves.toBe(true);
    expect(sent.at(-1)).toEqual({
      type: 'session_command',
      sessionId: 's1',
      frame: { type: 'rewind', itemId: 'message-1' },
    });

    vi.mocked(requestSessionProtocolFrame).mockResolvedValueOnce({ success: false, error: 'Not in tree' });
    await expect(rewindToMessageWithAck('message-2', 's1')).resolves.toBe(false);
    expect(rewindAvailability('s1')).toEqual({ available: true });
  });

  it('logs why a rewind failed and blames the connection only when it is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    resetInAppNotices();
    const titles = () => getInAppNoticeState().notices.map(({ title }) => title);
    try {
      vi.mocked(sendSessionProtocolFrame).mockImplementationOnce(() => {
        throw new TypeError('quoted session text');
      });
      rewindToMessage('message-1', 's1');
      expect(warn).toHaveBeenLastCalledWith('Rewind failed:', { errorName: 'TypeError' });
      expect(titles()).toContain("Couldn't rewind this message.");
      expect(titles()).not.toContain('Rewind needs a live connection.');

      vi.mocked(sendSessionProtocolFrame).mockImplementationOnce(() => {
        throw new Error('The session protocol is not connected.');
      });
      rewindToMessage('message-1', 'not-open');
      expect(titles()).toContain('Rewind needs a live connection.');

      vi.mocked(requestSessionProtocolFrame).mockRejectedValueOnce(new RangeError('quoted session text'));
      await expect(rewindToMessageWithAck('message-1', 's1')).resolves.toBe(false);
      expect(warn).toHaveBeenLastCalledWith('Rewind failed:', { errorName: 'RangeError' });
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });

  it('rename through the agent and read the state back', () => {
    setActiveSession('s1');
    renameSession('  gate-review ');
    renameSession('   ');
    expect(sent).toEqual([
      { type: 'session_command', sessionId: 's1', frame: { type: 'set_session_name', name: 'gate-review' } },
      { type: 'session_command', sessionId: 's1', frame: { type: 'get_state' } },
    ]);
  });

  it('leaves busy delivery to server admission even when streaming', () => {
    setActiveSession('s1');
    submitMessage('first');
    applySessionFrame('s1', { type: 'agent_start' });
    submitMessage('second');
    expect(sent.map(({ frame }) => frame)).toEqual([
      { type: 'prompt', message: 'first' },
      { type: 'prompt', message: 'second' },
    ]);
    expect(sessionStoreFor('s1').state.entries).toHaveLength(0);
  });

  it('sends image payloads without inventing local timeline rows', () => {
    setActiveSession('s1');
    const images = [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }];
    submitMessage('first', images);
    applySessionFrame('s1', { type: 'agent_start' });
    submitMessage('second', images);
    queueFollowUp('later', images);
    expect(sent.map((item) => item.frame)).toEqual([
      { type: 'prompt', message: 'first', images },
      { type: 'prompt', message: 'second', images },
      { type: 'enqueue_automatic', message: 'later', images },
    ]);
    expect(sessionStoreFor('s1').state.entries).toEqual([]);
  });
  it('keeps queued work visible while an explicit session is aborting', () => {
    setActiveSession('s1');
    applySessionFrame('s2', { type: 'queue_update', steering: ['interrupt'], followUp: ['later'] });

    abortRun('s2');

    expect(sessionStoreFor('s2').state.entries.filter((entry) => entry.kind === 'queued')).toMatchObject([
      { text: 'interrupt' },
      { text: 'later' },
    ]);
    expect(sent).toEqual([{ type: 'session_command', sessionId: 's2', frame: { type: 'abort' } }]);
  });

  it('refuse to send blank drafts', () => {
    setActiveSession('s1');
    submitMessage('   ');
    queueFollowUp('  ');
    expect(sent).toHaveLength(0);
  });

  it('replaces local queue rows from legacy and protocol snapshots', () => {
    applySessionFrame('s1', { type: 'queue_update', steering: ['interrupt'], followUp: ['later'] });
    expect(sessionStoreFor('s1').state.entries).toMatchObject([
      { kind: 'queued', text: 'interrupt', delivery: 'steer' },
      { kind: 'queued', text: 'later', delivery: 'followUp' },
    ]);

    applyProtocolQueue('s1', [{ kind: 'queued', id: 'server-q1', text: 'after that' }]);
    expect(sessionStoreFor('s1').state.entries).toMatchObject([{ kind: 'queued', text: 'after that' }]);

    const settled = sessionStoreFor('s1').state;
    applyProtocolQueue('s1', [{ kind: 'queued', id: 'server-q2', text: 'after that' }]);
    expect(sessionStoreFor('s1').state).not.toBe(settled);
    expect(sessionStoreFor('s1').state.entries.filter((entry) => entry.kind === 'queued')).toMatchObject([
      { id: 'server-q2', text: 'after that' },
    ]);
    const stable = sessionStoreFor('s1').state;
    applyProtocolQueue('s1', [{ kind: 'queued', id: 'server-q2', text: 'after that' }]);
    expect(sessionStoreFor('s1').state).toBe(stable);
  });

  it.each(['in_flight', 'already_consumed', 'not_found', 'unknown'])(
    'reports deletion outcome %s rather than assuming success',
    async (outcome) => {
      vi.mocked(requestSessionProtocolFrame).mockResolvedValueOnce({ success: true, data: outcome });
      await expect(deleteQueuedMessage('selected', 4, 's1')).rejects.toThrow();
      expect(requestSessionProtocolFrame).toHaveBeenCalledWith('s1', { type: 'remove_queued', id: 'selected' });
    },
  );

  it.each(['target_changed', 'in_flight', 'not_found', 'unknown'])(
    'reports selected-send outcome %s rather than assuming success',
    async (outcome) => {
      vi.mocked(requestSessionProtocolFrame).mockResolvedValueOnce({ success: true, data: outcome });
      await expect(promoteQueuedMessage('selected', 'clicked-run', 's1')).rejects.toThrow();
    },
  );

  it('sends the captured target and never retargets an expected-idle selection', async () => {
    applySessionLifecycle('s1', {
      revision: 1,
      operation: { id: 'new-run', kind: 'run', status: 'open' },
      paused: true,
      queue: [],
    });
    await promoteQueuedMessage('first', 'clicked-run', 's1');
    await promoteQueuedMessage('second', undefined, 's1');
    expect(sent.map(({ frame }) => frame)).toEqual([
      { type: 'promote_queued', id: 'first', operationId: 'clicked-run' },
      { type: 'promote_queued', id: 'second' },
    ]);
    expect(sessionStoreFor('s1').state.pendingUserEntries).toEqual([]);
  });

  it('reports failed or uncertain clear acknowledgements without clearing local rows', async () => {
    applySessionLifecycle('s1', {
      revision: 1,
      operation: null,
      paused: true,
      queue: [{ id: 'protected', text: 'keep', delivery: 'followUp', scheduling: 'automatic', disposition: 'handoff' }],
    });
    vi.mocked(requestSessionProtocolFrame).mockResolvedValueOnce({
      success: false,
      error: 'Delivery uncertain: connection replaced.',
    });
    await expect(clearQueuedMessages('s1')).rejects.toThrow('uncertain');
    expect(sessionStoreFor('s1').state.lifecycle?.queue.map(({ id }) => id)).toEqual(['protected']);
  });

  it('keeps server queue rows until the server confirms clear', async () => {
    setActiveSession('s1');
    applySessionLifecycle('s1', {
      revision: 1,
      operation: null,
      paused: false,
      queue: [
        { id: 'server-q1', text: 'later', delivery: 'followUp', scheduling: 'automatic', disposition: 'pending' },
      ],
    });
    await clearQueuedMessages();
    expect(sessionStoreFor('s1').state.entries.filter((entry) => entry.kind === 'queued')).toHaveLength(1);
    expect(sent.at(-1)?.frame).toEqual({ type: 'clear_queue' });
    applySessionLifecycle('s1', { revision: 2, operation: null, paused: false, queue: [] });
    expect(sessionStoreFor('s1').state.entries.filter((entry) => entry.kind === 'queued')).toEqual([]);
  });

  it('removes only the requested server item and preserves duplicate-text identities', async () => {
    setActiveSession('s1');
    const images = [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }];
    applySessionLifecycle('s1', {
      revision: 1,
      operation: null,
      paused: false,
      queue: [
        { id: 'server-q1', text: 'same', delivery: 'followUp', scheduling: 'automatic', disposition: 'pending' },
        {
          id: 'server-q2',
          text: 'same',
          images,
          delivery: 'followUp',
          scheduling: 'automatic',
          disposition: 'pending',
        },
      ],
    });
    await deleteQueuedMessage('server-q1', 2);
    expect(sent.map((item) => item.frame)).toEqual([{ type: 'remove_queued', id: 'server-q1' }]);
    expect(sessionStoreFor('s1').state.entries.filter((entry) => entry.kind === 'queued')).toHaveLength(2);
    applySessionLifecycle('s1', {
      revision: 2,
      operation: null,
      paused: false,
      queue: [
        {
          id: 'server-q2',
          text: 'same',
          images,
          delivery: 'followUp',
          scheduling: 'automatic',
          disposition: 'pending',
        },
      ],
    });
    expect(sessionStoreFor('s1').state.entries.filter((entry) => entry.kind === 'queued')).toMatchObject([
      { id: 'server-q2', text: 'same', images: [{ data: 'aGVsbG8=', mimeType: 'image/png' }] },
    ]);
    expect(sessionStoreFor('s1').state.pendingUserEntries).toEqual([]);
  });

  it('ask for every fact the rail shows', () => {
    refreshSessionFacts('s1');
    expect(sent.map((frame) => (frame.frame as Frame).type)).toEqual([
      'get_state',
      'get_session_stats',
      'get_commands',
    ]);
    expect(sent.every((frame) => frame.sessionId === 's1')).toBe(true);
  });

  it('skips a listed session with no live protocol instead of throwing', () => {
    expect(() => refreshSessionFacts('not-open')).not.toThrow();
    expect(sent).toEqual([]);
  });

  it('opens the model picker on a session with no live protocol without throwing', () => {
    expect(() => loadModelChoices('not-open')).not.toThrow();
    expect(sent).toEqual([]);
  });

  it('ask for the picker lists, and re-read what a pick changes', () => {
    setActiveSession('s1');
    loadModelChoices();
    selectModel('openai', 'gpt-5.6');
    selectThinkingLevel('high');
    expect(sent.map((frame) => frame.frame)).toEqual([
      { type: 'get_available_models' },
      { type: 'get_available_thinking_levels' },
      { type: 'set_model', provider: 'openai', modelId: 'gpt-5.6' },
      { type: 'get_state' },
      { type: 'get_available_thinking_levels' },
      { type: 'set_thinking_level', level: 'high' },
      { type: 'get_state' },
    ]);
    expect(sent.every((frame) => frame.sessionId === 's1')).toBe(true);
  });

  it('keeps the host pins beside the picker lists, and none when the host does not answer', async () => {
    setActiveSession('s1');
    const request = vi.fn(async () => new Response(JSON.stringify({ models: ['openai/gpt-5.6', 3] })));
    loadModelChoices('s1', request);
    await vi.waitFor(() => expect(sessionStoreFor('s1').state.pinnedModels).toEqual(['openai/gpt-5.6']));
    expect(request).toHaveBeenCalledWith('/api/plugins/po/pinned-models');
    loadModelChoices('s1', async () => {
      throw new Error('offline');
    });
    await vi.waitFor(() => expect(sessionStoreFor('s1').state.pinnedModels).toEqual([]));
  });
  it('invoke a command as a slash prompt, adding the slash when needed', () => {
    setActiveSession('s1');
    runCommand('domains');
    runCommand('/mode');
    expect(sent.map((frame) => (frame.frame as Frame).message)).toEqual(['/domains', '/mode']);
    expect(sessionStoreFor('s1').state.entries).toEqual([]);
  });

  it('send a built-in as its own frame rather than as prompt text', () => {
    setActiveSession('s1');
    runCommand('compact');
    sessionStoreFor('s1').setState((state) => ({
      ...state,
      commands: [{ name: 'mode', description: 'Select mode', source: 'extension' }],
    }));
    submitMessage('/compact keep the API decisions');
    submitMessage('/compact\n\nfolded attachment text');
    submitMessage('/compaction is a word');
    submitMessage('/clear');
    submitMessage('/clearance is a word');
    submitMessage('/mode');
    submitMessage('read @src/a.ts and summarise it');
    expect(sent.map((frame) => frame.frame)).toEqual([
      { type: 'compact', waitFor: 'accepted', commandId: expect.any(String) },
      {
        type: 'compact',
        waitFor: 'accepted',
        commandId: expect.any(String),
        customInstructions: 'keep the API decisions',
      },
      {
        type: 'compact',
        waitFor: 'accepted',
        commandId: expect.any(String),
        customInstructions: 'folded attachment text',
      },
      { type: 'prompt', message: '/compaction is a word' },
      { type: 'compact', clear: true },
      { type: 'prompt', message: '/clearance is a word' },
      { type: 'prompt', message: '/mode' },
      { type: 'prompt', message: 'read @src/a.ts and summarise it' },
    ]);
    // Built-in commands (/compact, /clear) never render as fake user bubbles.
    // Recognized extension actions keep their local echo; ordinary prompt text waits for publication.
    expect(sessionStoreFor('s1').state.entries).toEqual([expect.objectContaining({ kind: 'user', text: '/mode' })]);
  });

  it('answer dialogs on the session that asked once the answer is acknowledged', async () => {
    setActiveSession('s1');
    applySessionFrame('s1', { type: 'extension_ui_request', id: 'r1', method: 'select', options: ['a'] });
    answerDialogValue('r1', 'a');
    expect(sent[0]).toEqual({
      type: 'session_command',
      sessionId: 's1',
      frame: { type: 'extension_ui_response', id: 'r1', value: 'a' },
    });
    await flushMicrotasks();
    expect(sessionStoreFor('s1').state.dialog).toBeNull();

    applySessionFrame('s1', { type: 'extension_ui_request', id: 'r2', method: 'confirm' });
    answerDialogConfirm('r2', true);
    await flushMicrotasks();
    expect(sessionStoreFor('s1').state.dialog).toBeNull();

    applySessionFrame('s1', { type: 'extension_ui_request', id: 'r3', method: 'input' });
    cancelDialog('r3');
    const last = sent.at(-1) as Frame;
    expect((last.frame as Frame).cancelled).toBe(true);
    await flushMicrotasks();
    expect(sessionStoreFor('s1').state.dialog).toBeNull();
  });
  it('ignores stale, duplicate and wrong-session dialog responses', async () => {
    setActiveSession('s2');
    applySessionFrame('s1', { type: 'extension_ui_request', id: 'current', method: 'input' });
    applySessionFrame('s2', { type: 'extension_ui_request', id: 'other', method: 'confirm' });
    answerDialogValue('previous', 'stale', 's1');
    answerDialogConfirm('previous', true, 's1');
    cancelDialog('previous', 's1');
    answerDialogValue('current', 'wrong session');
    expect(sent).toEqual([]);
    expect(sessionStoreFor('s1').state.dialog?.id).toBe('current');
    expect(sessionStoreFor('s2').state.dialog?.id).toBe('other');

    answerDialogValue('current', 'reply', 's1');
    answerDialogValue('current', 'duplicate', 's1');
    cancelDialog('current', 's1');
    expect(sent).toEqual([
      {
        type: 'session_command',
        sessionId: 's1',
        frame: { type: 'extension_ui_response', id: 'current', value: 'reply' },
      },
    ]);
    await flushMicrotasks();
    expect(sessionStoreFor('s1').state.dialog).toBeNull();
    expect(sessionStoreFor('s2').state.dialog?.id).toBe('other');
  });
});

describe('focused tab sessions', () => {
  it('keeps the route owner while drafts, dialogs and Abort follow parent, step A, step B and back', async () => {
    resetComposerStore();
    for (const id of ['parent', 'step-a', 'step-b']) {
      updateComposerState(id, (state) => ({ ...state, draft: `draft for ${id}` }));
      applySessionFrame(id, { type: 'extension_ui_request', id: 'ask', method: 'input' });
    }
    for (const id of ['parent', 'step-a', 'step-b', 'parent']) {
      setActiveSession(id, 'parent');
      expect(sessionsStore.state.tabOwnerId).toBe('parent');
      expect(composerStore.state[id]?.draft).toBe(`draft for ${id}`);
      abortRun();
    }
    expect(sent.map((frame) => frame.sessionId)).toEqual(['parent', 'step-a', 'step-b', 'parent']);
    setActiveSession('step-b', 'parent');
    answerDialogValue('ask', 'answer for B');
    await flushMicrotasks();
    expect(sessionStoreFor('step-b').state.dialog).toBeNull();
    expect(sessionStoreFor('step-a').state.dialog?.id).toBe('ask');
    expect(sessionStoreFor('parent').state.dialog?.id).toBe('ask');
    expect(sent.at(-1)?.sessionId).toBe('step-b');
    setActiveSession('parent');
    expect(sessionsStore.state).toMatchObject({ activeId: 'parent', tabOwnerId: 'parent' });
    resetComposerStore();
  });
});

describe('transient tabs', () => {
  beforeEach(() => resetTransientTabs());

  it('replaces an explicit route only by mutual opt-in and keeps the same return panel', () => {
    const old = { id: 'path', label: 'List', panel: () => null, replaceOnOpen: true, onClose: vi.fn() };
    const next = { ...old, label: 'Detail', panel: () => null, onOpen: vi.fn() };
    openTransientTab('owner', old);
    openTransientTab('owner', { ...next, replaceOnOpen: false });
    expect(findTransientTab(transientTabsStore.state, 'owner', old.id)).toBe(old);
    openTransientTab('owner', next);
    openTransientTab('owner', next);
    expect(findTransientTab(transientTabsStore.state, 'owner', old.id)).toBe(next);
    expect(next.onOpen).toHaveBeenCalledOnce();
    expect(old.onClose).toHaveBeenCalledOnce();
  });

  it('updates a step target and read-only status without replacing its panel or lifecycle', () => {
    const Panel = (): null => null;
    const onOpen = vi.fn();
    const onClose = vi.fn();
    openTransientTab('owner', { id: 'step', label: 'Build', panel: Panel, onOpen, onClose });
    setTransientTabSession('owner', 'step', 'step-a', true);
    expect(findTransientTab(transientTabsStore.state, 'owner', 'step')).toMatchObject({
      panel: Panel,
      targetSessionId: 'step-a',
      retainComposer: true,
    });
    const unchanged = transientTabsStore.state;
    setTransientTabSession('owner', 'step', 'step-a', true);
    setTransientTabSession('other', 'step', 'step-b', true);
    expect(transientTabsStore.state).toBe(unchanged);
    setTransientTabSession('owner', 'step', 'step-b', false);
    expect(findTransientTab(transientTabsStore.state, 'owner', 'step')).toMatchObject({
      panel: Panel,
      targetSessionId: 'step-b',
      retainComposer: false,
    });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('owner');
    expect(onClose).not.toHaveBeenCalled();
    closeTransientTab('owner', 'step');
    expect(onClose).toHaveBeenCalledExactlyOnceWith('owner');
  });

  it('starts only inserted tabs and disposes each on close, session drop, or reset', () => {
    const Panel = (): null => null;
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const a = { id: 'owner-a', label: 'a', panel: Panel, onOpen, onClose };
    const b = { id: 'owner-b', label: 'b', panel: Panel, onOpen, onClose };
    openTransientTab('s1', a);
    openTransientTab('s1', { ...a, onOpen: vi.fn(), onClose: vi.fn() });
    openTransientTab('s2', b);
    expect(onOpen.mock.calls).toEqual([['s1'], ['s2']]);
    closeTransientTab('s1', a.id);
    closeTransientTab('s1', a.id);
    expect(onClose.mock.calls).toEqual([['s1']]);
    dropTransientTabs('s2');
    expect(onClose.mock.calls).toEqual([['s1'], ['s2']]);
    openTransientTab('s1', a);
    openTransientTab('s2', b);
    resetTransientTabs();
    expect(onClose.mock.calls).toEqual([['s1'], ['s2'], ['s1'], ['s2']]);
  });

  it('opens once per id, closes, and leaves with its session', () => {
    const Panel = (): null => null;
    const tab = { id: 'owner-x-1', label: 'x', panel: Panel, retainComposer: true };
    openTransientTab('s1', tab);
    openTransientTab('s1', { ...tab, label: 'replaced', retainComposer: false });
    openTransientTab('s2', { id: 'owner-y-1', label: 'y', panel: Panel });
    expect(transientTabsOf(transientTabsStore.state, 's1')).toEqual([tab]);
    expect(findTransientTab(transientTabsStore.state, 's1', 'owner-x-1')).toBe(tab);
    expect(findTransientTab(transientTabsStore.state, 's1', 'owner-x-1')?.retainComposer).toBe(true);
    expect(findTransientTab(transientTabsStore.state, 's2', 'owner-y-1')?.retainComposer).toBeUndefined();
    expect(findTransientTab(transientTabsStore.state, 's1', 'owner-y-1')).toBeUndefined();
    expect(findTransientTab(transientTabsStore.state, undefined, 'owner-x-1')).toBeUndefined();

    const before = transientTabsStore.state;
    closeTransientTab('s1', 'nope');
    expect(transientTabsStore.state).toBe(before);
    closeTransientTab('s1', 'owner-x-1');
    expect(transientTabsOf(transientTabsStore.state, 's1')).toEqual([]);

    dropTransientTabs('s2');
    expect(transientTabsOf(transientTabsStore.state, 's2')).toEqual([]);
    // Nothing focused and nothing opened read as the one stable empty list.
    expect(transientTabsOf(transientTabsStore.state, null)).toBe(transientTabsOf(transientTabsStore.state, 'never'));
  });
});

describe('thread holds', () => {
  beforeEach(() => resetThreads());

  it('retires an unlisted host reader before a colliding thread binds its replacement', () => {
    const old = vi.fn(() => new Promise<never>(() => {}));
    const next = vi.fn(() => new Promise<never>(() => {}));
    const release = bindThreadReader('cloud/s', { readTranscriptPage: old }, BACKGROUND_CONTEXT);
    dropHostThreads('cloud');
    subscribeThread('cloud/s', 't');
    applyThreadTranscriptFrame('cloud/s', 't', { type: 'transcript_ready' });
    expect(old).not.toHaveBeenCalled();
    bindThreadReader('cloud/s', { readTranscriptPage: next }, BACKGROUND_CONTEXT);
    release();
    expect(next).toHaveBeenCalledOnce();
    dropThreads('cloud/s');
  });

  it('shares a limited latest read through effect replay and releases the last preview fold', async () => {
    const readTranscriptPage = vi.fn(() => new Promise<never>(() => {}));
    bindThreadReader('s', { readTranscriptPage }, BACKGROUND_CONTEXT);
    const key = threadStoreKey('s', 't');
    const store = sessionStoreFor(key);
    subscribeThread('s', 't', 8);
    applyThreadTranscriptFrame('s', 't', { type: 'transcript_ready' });
    unsubscribeThread('s', 't');
    subscribeThread('s', 't', 8);
    await Promise.resolve();
    expect(sessionStoreFor(key)).toBe(store);
    expect(readTranscriptPage.mock.calls).toEqual([[{ threadId: 't', limit: 8 }, BACKGROUND_CONTEXT]]);
    unsubscribeThread('s', 't');
    await Promise.resolve();
    expect(sessionStoreFor(key)).not.toBe(store);
  });

  it('upgrades a preview for a shared full tab without shrinking or dropping its fold', async () => {
    const readTranscriptPage = vi.fn(() => new Promise<never>(() => {}));
    bindThreadReader('s', { readTranscriptPage }, BACKGROUND_CONTEXT);
    const key = threadStoreKey('s', 't');
    const store = sessionStoreFor(key);
    subscribeThread('s', 't', 8);
    applyThreadTranscriptFrame('s', 't', { type: 'transcript_ready' });
    subscribeThread('s', 't');
    unsubscribeThread('s', 't');
    subscribeThread('s', 't', 8);
    expect(readTranscriptPage.mock.calls).toEqual([
      [{ threadId: 't', limit: 8 }, BACKGROUND_CONTEXT],
      [{ threadId: 't', limit: 24 }, BACKGROUND_CONTEXT],
    ]);
    unsubscribeThread('s', 't');
    expect(sessionStoreFor(key)).toBe(store);
    unsubscribeThread('s', 't');
    await Promise.resolve();
    expect(sessionStoreFor(key)).not.toBe(store);
  });

  it('follows each thread once, starts holds taken before a socket, and drops with the session', async () => {
    const events: string[] = [];
    const watcher = (sessionId: string, threadId: string) => {
      events.push(`watch ${sessionId}/${threadId}`);
      return () => events.push(`unwatch ${sessionId}/${threadId}`);
    };
    subscribeThread('s0', 'early');
    bindTransport(vi.fn(), undefined, watcher);
    resubscribeThreads();
    subscribeThread('s1', 'run-1');
    subscribeThread('s1', 'run-1');
    subscribeThread('s2', 'run-9');
    expect(events).toEqual(['watch s0/early', 'watch s1/run-1', 'watch s2/run-9']);
    unsubscribeThread('s1', 'run-1');
    // A followed thread is not watched twice; its reference survives reconnects on its own.
    resubscribeThreads();
    expect(events).toHaveLength(3);

    dropThreads('s2');
    expect(events.at(-1)).toBe('unwatch s2/run-9');
    expect(heldThreads()).toMatchObject([
      { sessionId: 's0', threadId: 'early', refs: 1 },
      { sessionId: 's1', threadId: 'run-1', refs: 1 },
    ]);
    unsubscribeThread('s1', 'run-1');
    await Promise.resolve();
    expect(events.at(-1)).toBe('unwatch s1/run-1');
    unsubscribeThread('s1', 'run-1');
    expect(events).toHaveLength(5);
    expect(threadStoreKey('s1', 'run-1')).toBe('thread:s1:run-1');
    releaseTransport();
  });
});

describe('Fast mode selection', () => {
  it('blocks unsupported models and sends a setter followed by authoritative readback for Codex', () => {
    const store = sessionStoreFor('fast-test');
    selectFastMode(true, 'fast-test');
    expect(sendSessionProtocolFrame).not.toHaveBeenCalled();
    store.setState((state) => ({
      ...state,
      agent: {
        provider: 'openai-codex',
        model: 'codex',
        thinkingLevel: 'high',
        sessionId: 'fast-test',
        sessionName: '',
        messageCount: 0,
        isStreaming: false,
      },
    }));
    selectFastMode(true, 'fast-test');
    expect(sendSessionProtocolFrame).toHaveBeenCalledWith('fast-test', { type: 'set_fast_mode', enabled: true });
    expect(sendSessionProtocolFrame).toHaveBeenCalledWith('fast-test', { type: 'get_state' });
    expect(store.state.fastMode).toBe(false);
  });
});

describe('shared session publication identity', () => {
  it('retains equal nested summaries, state and rail order across snapshots and upserts', () => {
    const a = summary('a', { groups: ['one'], activity: { label: 'working', since: 'now' } });
    applySessionsSnapshot({ sessions: [a, summary('b')] });
    const before = sessionsStore.state;
    const published = vi.fn();
    const subscription = sessionsStore.subscribe(published);
    try {
      applySessionsSnapshot({ sessions: [summary('b'), { ...a, activity: { since: 'now', label: 'working' } }] });
      applySessionUpsert({ session: structuredClone(a) });
      expect(sessionsStore.state).toBe(before);
      expect(published).not.toHaveBeenCalled();
      applySessionUpsert({ session: { ...a, activity: { label: 'done', since: 'now' } } });
      expect(sessionsStore.state.order).toBe(before.order);
      expect(sessionsStore.state.byId.b).toBe(before.byId.b);
      expect(sessionsStore.state.byId.a.summary.activity?.label).toBe('done');
      expect(published).toHaveBeenCalledTimes(1);
    } finally {
      subscription.unsubscribe();
    }
  });

  it('retains sticky refusal and update-required metadata on equal snapshots', () => {
    applySessionsSnapshot({ sessions: [summary('a', { attach: 'refused', attachReason: 'busy' })] });
    applySessionUpsert({ session: summary('a', { attach: 'connecting' }) });
    applySessionBacklog('a', 7, 2);
    const refused = sessionsStore.state;
    applySessionsSnapshot({ sessions: [summary('a', { attach: 'connecting' })] });
    expect(sessionsStore.state).toBe(refused);
    expect(sessionsStore.state.byId.a).toMatchObject({ attach: 'refused', reason: 'busy', replayed: 7, dropped: 2 });
    markUpdateRequired();
    const offline = sessionsStore.state;
    applySessionsSnapshot({ sessions: [summary('a', { attach: 'connecting' })] });
    expect(sessionsStore.state).toBe(offline);
    expect(sessionsStore.state.byId.a.reason).toBe(UPDATE_REQUIRED_REASON);
  });

  it('hydrates an empty snapshot once and does not hide removed sessions in retained maps', () => {
    applySessionsSnapshot({ sessions: [] });
    const empty = sessionsStore.state;
    expect(empty.hydrated).toBe(true);
    applySessionsSnapshot({ sessions: [] });
    expect(sessionsStore.state).toBe(empty);
    applySessionsSnapshot({ sessions: [summary('a'), summary('b')] });
    const a = sessionsStore.state.byId.a;
    applySessionsSnapshot({ sessions: [summary('a')] });
    expect(sessionsStore.state.order).toEqual(['a']);
    expect(sessionsStore.state.byId.a).toBe(a);
    expect(sessionsStore.state.byId.b).toBeUndefined();
  });

  it('keeps agent identity until its streaming status changes', () => {
    const store = sessionStoreFor('s1');
    store.setState((state) => ({
      ...state,
      agent: {
        provider: 'provider',
        model: 'model',
        thinkingLevel: 'off',
        sessionId: 's1',
        sessionName: '',
        messageCount: 0,
        isStreaming: false,
      },
    }));
    const initialAgent = store.state.agent;
    applySessionLifecycle('s1', { revision: 1, operation: null, paused: false, queue: [] });
    expect(store.state.agent).toBe(initialAgent);
    applySessionLifecycle('s1', {
      revision: 2,
      operation: { id: 'run', kind: 'run', status: 'open' },
      paused: false,
      queue: [],
    });
    expect(store.state.agent).not.toBe(initialAgent);
    expect(store.state.agent?.isStreaming).toBe(true);
    const runningAgent = store.state.agent;
    applySessionLifecycle('s1', {
      revision: 3,
      operation: { id: 'run', kind: 'run', status: 'aborting' },
      paused: false,
      queue: [],
    });
    expect(store.state.agent).toBe(runningAgent);
  });

  it('does not clone ignored paging frames and leaves window bounds to the paged reader', () => {
    const store = sessionStoreFor('s1');
    const unbind = bindHistoryReader('s1', () => false);
    try {
      const before = store.state;
      applySessionFrame('s1', { type: 'unknown_frame' });
      expect(store.state).toBe(before);
      store.setState((state) => ({
        ...state,
        entries: Array.from({ length: 501 }, (_, index) => ({ kind: 'user' as const, id: `e${index}`, text: 'hello' })),
        restoredIds: Array.from({ length: 501 }, (_, index) => `r${index}`),
      }));
      // The paged reader bounds the window by bytes, so live frames never clip it here.
      applySessionFrame('s1', { type: 'unknown_frame' });
      expect(store.state.entries).toHaveLength(501);
      expect(store.state.restoredIds).toHaveLength(501);
      const settled = store.state;
      applySessionFrame('s1', { type: 'unknown_frame' });
      expect(store.state).toBe(settled);
    } finally {
      unbind();
    }
  });

  it('skips unchanged lifecycle publications but accepts equal revision operation and queue changes', () => {
    const lifecycle = {
      revision: 4,
      operation: { id: 'run', kind: 'run' as const, status: 'open' as const },
      paused: false,
      queue: [
        {
          id: 'q',
          text: 'later',
          delivery: 'followUp' as const,
          scheduling: 'automatic' as const,
          disposition: 'pending' as const,
          images: [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }],
        },
      ],
    };
    applySessionLifecycle('s1', lifecycle);
    const store = sessionStoreFor('s1');
    const before = store.state;
    const published = vi.fn();
    const subscription = store.subscribe(published);
    try {
      applySessionLifecycle('s1', structuredClone(lifecycle));
      expect(store.state).toBe(before);
      expect(published).not.toHaveBeenCalled();
      applySessionLifecycle('s1', { ...lifecycle, operation: { ...lifecycle.operation, status: 'aborting' } });
      expect(store.state.lifecycle?.operation?.status).toBe('aborting');
      applySessionLifecycle('s1', { ...lifecycle, paused: true });
      expect(store.state.lifecycle?.paused).toBe(true);
      applySessionLifecycle('s1', {
        ...lifecycle,
        queue: [{ ...lifecycle.queue[0]!, images: [{ type: 'image', data: 'new', mimeType: 'image/png' }] }],
      });
      expect(store.state.entries.filter((entry) => entry.kind === 'queued')[0]?.images?.[0]?.data).toBe('new');
      const changed = store.state;
      applySessionLifecycle('s1', { ...lifecycle, revision: 3 });
      expect(store.state).toBe(changed);
      applySessionLifecycle('s1', { revision: 1, operation: null, paused: false, queue: [] }, true);
      expect(store.state.lifecycle?.revision).toBe(1);
      expect(store.state.streaming).toBe(false);
      expect(store.state.entries.filter((entry) => entry.kind === 'queued')).toEqual([]);
      const rebound = store.state;
      applySessionLifecycle('s1', { revision: 1, operation: null, paused: false, queue: [] }, true);
      expect(store.state).not.toBe(rebound);
    } finally {
      subscription.unsubscribe();
    }
  });

  it('shows an in-flight steer at once and swaps it for its journal entry by submission id', () => {
    const steering = {
      revision: 1,
      operation: { id: 'run', kind: 'run' as const, status: 'open' as const },
      paused: false,
      queue: [],
      steers: [{ id: 'sub-1', text: 'look here' }],
    };
    applySessionLifecycle('steer', steering);
    const store = sessionStoreFor('steer');
    expect(store.state.pendingSteers).toEqual([{ kind: 'user', id: 'steer:sub-1', text: 'look here', pending: true }]);
    expect(store.state.entries).toEqual([]);
    const pending = store.state.pendingSteers;
    applySessionLifecycle('steer', { ...steering, revision: 2 });
    expect(store.state.pendingSteers).toBe(pending);
    applySessionFrame('steer', {
      type: 'entry_appended',
      entry: {
        type: 'message',
        id: 'e1',
        submissionId: 'sub-1',
        turnId: 'run',
        message: { role: 'user', content: 'look here' },
      },
    });
    expect(store.state.pendingSteers).toEqual([]);
    expect(store.state.entries.map(({ id }) => id)).toEqual(['e1']);
    // A lifecycle frame published before the entry landed must not bring the row back.
    applySessionLifecycle('steer', { ...steering, revision: 2 });
    expect(store.state.pendingSteers).toEqual([]);
  });
});

describe('host snapshot isolation', () => {
  it('retains rights arriving before sessions, fails closed, and isolates live changes from other hosts and durable summaries', () => {
    const a = '11111111-1111-1111-1111-111111111111';
    const b = '22222222-2222-2222-2222-222222222222';
    const first = `${a}/same`;
    const second = `${b}/same`;
    applySessionInteractions({ [first]: true }, a);
    applySessionsSnapshot({ sessions: [summary('same')] }, a);
    applySessionsSnapshot({ sessions: [summary('same')] }, b);
    expect(sessionsStore.state.byId[first].canInteract).toBe(true);
    expect(sessionsStore.state.byId[second].canInteract).toBe(false);
    expect(sessionsStore.state.byId[first].summary).not.toHaveProperty('canInteract');
    const other = sessionsStore.state.byId[second];
    const previous = sessionsStore.state.byId[first];
    applySessionInteractions({ [first]: false, [second]: true }, a);
    expect(sessionsStore.state.byId[first]).not.toBe(previous);
    expect(sessionsStore.state.byId[first].canInteract).toBe(false);
    expect(sessionsStore.state.byId[second]).toBe(other);
    applySessionInteractions({ [first]: true }, a);
    expect(sessionsStore.state.byId[first].canInteract).toBe(true);
    applySessionInteractions({}, a);
    expect(sessionsStore.state.byId[first].canInteract).toBe(false);
    // Unrelated rights updates and disconnect empties never bump hostAuthOwnerEpochs.
    expect(sessionsStore.state.hostAuthOwnerEpochs).toBeUndefined();
    markHostAuthOwnerChanged(a);
    expect(sessionsStore.state.hostAuthOwnerEpochs).toEqual({ [a]: 1 });
    markHostAuthOwnerChanged();
    expect(sessionsStore.state.hostAuthOwnerEpochs).toEqual({ [a]: 1, default: 1 });
    applySessionsSnapshot({ sessions: [summary('same')] }, a);
    expect(sessionsStore.state.byId[first].canInteract).toBe(false);
    resetSessions();
    applySessionsSnapshot({ sessions: [summary('same')] }, a);
    expect(sessionsStore.state.byId[first].canInteract).toBe(false);
  });

  it('merges equal local IDs, replaces only one host and isolates update and disconnect gates', () => {
    applySessionsSnapshot(
      { sessions: [summary('same', { workspaceId: 'workspace', parentSessionId: 'parent' })] },
      '11111111-1111-1111-1111-111111111111',
    );
    applySessionsSnapshot(
      { sessions: [summary('same', { workspaceId: 'workspace' })] },
      '22222222-2222-2222-2222-222222222222',
    );
    expect(Object.keys(sessionsStore.state.byId).sort()).toEqual([
      '11111111-1111-1111-1111-111111111111/same',
      '22222222-2222-2222-2222-222222222222/same',
    ]);
    expect(sessionsStore.state.byId['11111111-1111-1111-1111-111111111111/same'].summary).toMatchObject({
      workspaceId: '11111111-1111-1111-1111-111111111111/workspace',
      parentSessionId: '11111111-1111-1111-1111-111111111111/parent',
    });
    markUpdateRequired('22222222-2222-2222-2222-222222222222');
    expect(sessionsStore.state.byId['11111111-1111-1111-1111-111111111111/same'].attach).toBe('attached');
    expect(sessionsStore.state.byId['22222222-2222-2222-2222-222222222222/same'].reason).toBe(UPDATE_REQUIRED_REASON);
    expect(sessionsStore.state.updateRequired).toBe(false);
    applySessionsSnapshot(
      { sessions: [summary('22222222-2222-2222-2222-222222222222/same')] },
      '22222222-2222-2222-2222-222222222222',
    );
    expect(sessionsStore.state.byId['22222222-2222-2222-2222-222222222222/same'].reason).toBe(UPDATE_REQUIRED_REASON);
    markSocketClosed('11111111-1111-1111-1111-111111111111');
    expect(sessionsStore.state.byId['11111111-1111-1111-1111-111111111111/same'].reason).not.toBe(
      UPDATE_REQUIRED_REASON,
    );
    expect(sessionsStore.state.byId['22222222-2222-2222-2222-222222222222/same'].reason).toBe(UPDATE_REQUIRED_REASON);
    applySessionsSnapshot({ sessions: [] }, '22222222-2222-2222-2222-222222222222');
    expect(Object.keys(sessionsStore.state.byId)).toEqual(['11111111-1111-1111-1111-111111111111/same']);
  });
});

describe('selection answer publication identity', () => {
  it('publishes neither empty nor equal answers and keeps equal context projections', async () => {
    const { applySelectionAnswer } = await import('../../src/web/lib/sessionModel');
    const store = sessionStoreFor('s1');
    const answer = {
      preset: { preset: 'work', activeLayers: [] },
      domains: { domains: ['code'] },
      profile: { profile: null },
      context: { version: 1 as const, revision: 1, totalTokens: 0, inactiveTokens: 0, estimator: 'test', groups: [] },
      modes: { version: 1 as const, revision: 1, modes: [] },
    };
    store.setState((state) => applySelectionAnswer(state, answer));
    const before = store.state;
    const published = vi.fn();
    const subscription = store.subscribe(published);
    try {
      store.setState((state) => applySelectionAnswer(state, {}));
      store.setState((state) => applySelectionAnswer(state, structuredClone(answer)));
      expect(store.state).toBe(before);
      expect(published).not.toHaveBeenCalled();
      applySessionFrame('s1', {
        type: 'entry_appended',
        entry: { type: 'custom', customType: 'po-context', data: structuredClone(answer.context) },
      });
      expect(store.state).toBe(before);
      expect(published).not.toHaveBeenCalled();
    } finally {
      subscription.unsubscribe();
    }
  });
});
