import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { PoProtocolError } from '@agimon-ai/po-core/sessionProtocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/web/lib/hubApi', async (original) => ({
  ...(await original<typeof import('../../src/web/lib/hubApi')>()),
  reviveSession: vi.fn(),
  lookupSavedPrompt: vi.fn(),
  submitSavedPrompt: vi.fn(),
}));
vi.mock('../../src/web/lib/sessionProtocolCommands', async (original) => ({
  ...(await original<typeof import('../../src/web/lib/sessionProtocolCommands')>()),
  hasSessionProtocol: vi.fn(),
}));
vi.mock('../../src/web/components/PluginSurface', () => ({ PluginSurface: () => null }));
vi.mock('../../src/web/stores/sessionStore', async (original) => ({
  ...(await original<typeof import('../../src/web/stores/sessionStore')>()),
  submitMessageWithAck: vi.fn(),
  queueFollowUpWithAck: vi.fn(),
}));

import { Composer } from '../../src/web/features/session/Composer';
import {
  bindComposerSubmitActor,
  onBeforeComposerSubmit,
  onComposerSubmitted,
} from '../../src/web/lib/composerSubmissions';
import { UncertainPrompt, lookupSavedPrompt, reviveSession, submitSavedPrompt } from '../../src/web/lib/hubApi';
import { hasSessionProtocol } from '../../src/web/lib/sessionProtocolCommands';
import {
  restoreComposerDrafts,
  saveComposerDrafts,
  promptStorageKey,
  submittedDraftIds,
  takeComposerDraft,
  bindComposerActor,
  composerAccess,
  offlineDraftBlockReason,
  outboxComposer,
  replaceComposerFromOutbox,
  undoComposerReplacement,
  revokeComposerAccess,
  composerStore,
  resetComposerStore,
  updateComposerState,
} from '../../src/web/stores/composerStore';
import {
  composerSubmissionStore,
  promptWakeStore,
  submitComposerDraft,
} from '../../src/web/stores/composerSubmissionStore';
import {
  bindSessionDelivery,
  drainSessionOutbox,
  enqueueOfflinePrompt,
  offlineOutboxStore,
  purgeAllOutbox,
} from '../../src/web/stores/offlineOutboxStore';
import { resolveReplacementConflict } from '../../src/web/stores/replacementConflict';
import {
  applySessionLifecycleSnapshot,
  applySessionInteractions,
  applySessionUpsert,
  sessionsStore,
  markSocketClosed,
  markHostAuthOwnerChanged,
  applySessionsSnapshot,
  resetSessions,
  setActiveSession,
} from '../../src/web/stores/sessionsStore';
import { queueFollowUpWithAck, sessionStoreFor, submitMessageWithAck } from '../../src/web/stores/sessionStore';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(hasSessionProtocol).mockReturnValue(true);
  resetComposerStore();
  resetSessions();
  applySessionsSnapshot({
    type: 'sessions_snapshot',
    sessions: [
      {
        id: 's1',
        name: 'session',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        phase: 'idle',
        phaseSince: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
        pendingMessageCount: 0,
        everPrompted: false,
        awaitingInput: false,
      },
    ],
  });
  applySessionInteractions({ s1: true });
  setActiveSession('s1');
  updateComposerState('s1', (state) => ({ ...state, draft: 'keep this', caret: 9 }));
});

it('binds the accessible composer name to the same active session as its draft', () => {
  const first = sessionsStore.state.byId.s1!.summary;
  applySessionUpsert({ session: { ...first, name: 'test1' } });
  applySessionUpsert({ session: { ...first, id: 's2', name: 'test' } });
  applySessionInteractions({ s1: true, s2: true });
  const render = () => renderToStaticMarkup(createElement(Composer));
  expect(render()).toContain('aria-label="Message in session: test1"');
  setActiveSession('s2');
  const next = render();
  expect(next).toContain('aria-label="Message in session: test"');
  expect(next).not.toContain('keep this');
  expect(
    renderToStaticMarkup(createElement<NonNullable<Parameters<typeof Composer>[0]>>(Composer, { hudRecipient: 'Pat' })),
  ).toContain('Message Pat');
});

describe('sending from saved history', () => {
  function setDormant(dormant: boolean) {
    applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, dormant } });
  }
  beforeEach(() => {
    setDormant(true);
    vi.useFakeTimers();
    return () => {
      vi.useRealTimers();
    };
  });

  function startup(state: 'opening' | 'failed' | 'ready', attemptId = 1) {
    applySessionLifecycleSnapshot({ s1: { sessionId: 's1', state, attemptId, since: '2026-01-01T00:00:00Z' } });
  }

  it.each(['failure', 'superseded', 'ready', 'live', 'revoked'] as const)(
    'tracks a saved prompt through %s',
    async (event) => {
      vi.mocked(submitSavedPrompt).mockResolvedValueOnce({ receiptId: 'receipt' });
      expect(await submitComposerDraft('s1', 'submit')).toBe(true);
      expect(promptWakeStore.state.get('s1')).toBe('saved');
      startup('opening');
      updateComposerState('s1', (state) => ({ ...state, draft: 'later edit' }));
      if (event === 'superseded') startup('opening', 2);
      if (event === 'ready') startup('ready');
      if (event === 'live') setDormant(false);
      if (event === 'revoked') applySessionInteractions({ s1: false });
      startup('failed');
      expect(promptWakeStore.state.get('s1')).toBe(event === 'failure' ? 'failed' : undefined);
      if (event !== 'revoked') expect(composerStore.state.s1?.draft).toBe('later edit');
      startup('opening', 3);
      expect(promptWakeStore.state.has('s1')).toBe(false);
    },
  );

  it('does not associate a failure before receipt with the admitted message', async () => {
    startup('opening');
    vi.mocked(submitSavedPrompt).mockImplementationOnce(async () => {
      startup('failed');
      return { receiptId: 'receipt' };
    });
    await submitComposerDraft('s1', 'submit');
    expect(promptWakeStore.state.has('s1')).toBe(false);
  });

  it('sends once without an attach, protocol or live upsert', async () => {
    applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, attach: 'detached' } });
    expect(renderToStaticMarkup(createElement(Composer))).toContain('composer-input');
    expect(submitSavedPrompt).not.toHaveBeenCalled();
    vi.mocked(submitSavedPrompt).mockResolvedValueOnce({ receiptId: 'receipt' });
    const published = vi.fn();
    const stop = onComposerSubmitted(published);
    try {
      const send = submitComposerDraft('s1', 'submit');
      expect(await submitComposerDraft('s1', 'submit')).toBe(false);
      expect(await send).toBe(true);
      expect(submitSavedPrompt).toHaveBeenCalledExactlyOnceWith(
        's1',
        { message: 'keep this', clientRequestId: expect.any(String) },
        expect.any(Function),
      );
      expect(published).toHaveBeenCalledWith(
        expect.objectContaining({
          receiptId: 'receipt',
          clientRequestId: vi.mocked(submitSavedPrompt).mock.calls[0]![1].clientRequestId,
        }),
      );
      expect(composerStore.state.s1?.draft ?? '').toBe('');
      expect(reviveSession).not.toHaveBeenCalled();
      expect(submitMessageWithAck).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each(['connecting', 'detached', 'attached'])(
    'accepts one send while live metadata is %s without a protocol',
    async (attach) => {
      vi.mocked(hasSessionProtocol).mockReturnValue(false);
      applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, dormant: false, attach } });
      updateComposerState('s1', (state) => ({ ...state, draft: 'first' }));
      expect(renderToStaticMarkup(createElement(Composer))).toMatch(
        /<button(?![^>]*disabled="")[^>]*data-testid="composer-send"/,
      );
      vi.mocked(submitSavedPrompt).mockResolvedValueOnce({ receiptId: 'receipt' });
      const send = submitComposerDraft('s1', 'submit');
      expect(renderToStaticMarkup(createElement(Composer))).toMatch(
        /<button(?=[^>]*aria-busy="true")[^>]*data-testid="composer-send"/,
      );
      applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, attach: 'attached' } });
      bindComposerActor('s1', 'me');
      expect(composerStore.state.s1?.draft).toBe('first');
      vi.mocked(hasSessionProtocol).mockReturnValue(true);
      expect(await submitComposerDraft('s1', 'submit')).toBe(false);
      expect(await send).toBe(true);
      expect(submitSavedPrompt).toHaveBeenCalledTimes(1);
      expect(submitMessageWithAck).not.toHaveBeenCalled();
      expect(composerStore.state.s1?.draft).toBe('');
    },
  );

  it('keeps a dispatched prompt current through activation, navigation and reconnect', async () => {
    vi.mocked(submitSavedPrompt).mockResolvedValueOnce({ receiptId: 'receipt' });
    const send = submitComposerDraft('s1', 'submit');
    const current = vi.mocked(submitSavedPrompt).mock.calls[0]![2];
    applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, dormant: false, attach: 'connecting' } });
    expect(current()).toBe(true);
    setActiveSession(null);
    markSocketClosed();
    expect(current()).toBe(true);
    setDormant(false);
    expect(await send).toBe(true);
    expect(composerStore.state.s1?.draft).toBe('');
  });

  it.each(['owner', 'viewer', 'refused', 'actor'])(
    'fences an in-flight hub prompt after %s changes',
    async (change) => {
      vi.mocked(submitSavedPrompt).mockResolvedValueOnce({ receiptId: 'receipt' });
      const published = vi.fn();
      const stop = onComposerSubmitted(published);
      const send = submitComposerDraft('s1', 'submit');
      const current = vi.mocked(submitSavedPrompt).mock.calls[0]![2];
      const release = change === 'actor' ? bindComposerSubmitActor('s1', 'other') : undefined;
      try {
        if (change === 'owner') markHostAuthOwnerChanged();
        if (change === 'viewer') applySessionInteractions({ s1: false });
        if (change === 'refused')
          applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, attach: 'refused' } });
        expect(current()).toBe(false);
        await send;
        expect(published).not.toHaveBeenCalled();
        expect(composerSubmissionStore.state.size).toBe(0);
      } finally {
        release?.();
        stop();
      }
    },
  );

  it.each([true, false])('checks lost delivery before releasing the claim: %s', async (found) => {
    vi.mocked(submitSavedPrompt).mockRejectedValueOnce(new UncertainPrompt());
    vi.mocked(lookupSavedPrompt).mockImplementationOnce(async () => {
      expect(composerSubmissionStore.state.has('s1')).toBe(true);
      return found ? { receiptId: 'accepted' } : null;
    });
    expect(await submitComposerDraft('s1', 'submit')).toBe(found);
    expect(promptWakeStore.state.has('s1')).toBe(found);
    expect(lookupSavedPrompt).toHaveBeenCalledExactlyOnceWith(
      's1',
      vi.mocked(submitSavedPrompt).mock.calls[0]![1].clientRequestId,
    );
    expect(submitSavedPrompt).toHaveBeenCalledTimes(1);
    expect(composerStore.state.s1?.draft).toBe(found ? '' : 'keep this');
  });
  it.each([true, false])('checks a reloaded receipt without replay, later edit: %s', async (edited) => {
    const values = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    try {
      bindComposerActor('s1', 'me');
      const id = '11111111-1111-7111-8111-111111111111';
      submittedDraftIds.set(composerStore.state.s1!, id);
      values.set(promptStorageKey('s1'), id);
      if (edited) updateComposerState('s1', (state) => ({ ...state, draft: 'later' }));
      saveComposerDrafts();
      setActiveSession(null);
      resetComposerStore();
      restoreComposerDrafts();
      vi.mocked(lookupSavedPrompt).mockResolvedValueOnce({ receiptId: 'accepted' });
      setActiveSession('s1');
      await vi.advanceTimersByTimeAsync(0);
      expect(lookupSavedPrompt).toHaveBeenCalledExactlyOnceWith('s1', id);
      expect(submitSavedPrompt).not.toHaveBeenCalled();
      expect(composerStore.state.s1?.draft).toBe(edited ? 'later' : '');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a newer draft when the saved send is acknowledged', async () => {
    vi.mocked(submitSavedPrompt).mockResolvedValueOnce({ receiptId: 'receipt' });
    const send = submitComposerDraft('s1', 'submit');
    updateComposerState('s1', (state) => ({ ...state, draft: 'new' }));
    expect(await send).toBe(true);
    expect(composerStore.state.s1?.draft).toBe('new');
  });

  it.each(['live', 'timeout', 'viewer', 'workspace', 'navigate', 'owner'])(
    'reconciles a path wake 404: %s',
    async (change) => {
      const draft = '/Users/dev/workspace/packages/po check this';
      const error = 'Dormant session not found.';
      const before = sessionStoreFor('s1').state.entries.length;
      updateComposerState('s1', (state) => ({ ...state, draft }));
      vi.mocked(reviveSession).mockResolvedValueOnce({ error, status: 404 });
      const send = submitComposerDraft('s1', 'submit');
      await vi.advanceTimersByTimeAsync(100);
      if (change === 'live') vi.mocked(submitMessageWithAck).mockResolvedValueOnce(true);
      if (change === 'viewer') applySessionInteractions({ s1: false });
      if (change === 'workspace')
        applySessionUpsert({ session: { ...sessionsStore.state.byId.s1!.summary, workspaceId: 'other' } });
      if (change === 'navigate') setActiveSession(null);
      if (change === 'owner') markHostAuthOwnerChanged();
      if (change !== 'timeout') setDormant(false);
      await vi.advanceTimersByTimeAsync(31000);
      expect(await send).toBe(change === 'live');
      expect(submitMessageWithAck).toHaveBeenCalledTimes(change === 'live' ? 1 : 0);
      const entries = sessionStoreFor('s1').state.entries.slice(before);
      if (change === 'timeout' || change === 'viewer') {
        expect(entries).toContainEqual(expect.objectContaining({ tone: 'error', text: error }));
        expect(composerStore.state.s1?.draft).toBe(draft);
      } else expect(entries).not.toContainEqual(expect.objectContaining({ tone: 'error' }));
    },
  );

  it('waits for live metadata and protocol for slash commands', async () => {
    updateComposerState('s1', (state) => ({ ...state, draft: '/compact' }));
    vi.mocked(reviveSession).mockResolvedValueOnce({ ok: true });
    vi.mocked(submitMessageWithAck).mockResolvedValueOnce(true);
    vi.mocked(hasSessionProtocol).mockReturnValue(true);
    const send = submitComposerDraft('s1', 'submit');
    expect(await submitComposerDraft('s1', 'submit')).toBe(false);
    expect(reviveSession).toHaveBeenCalledExactlyOnceWith('s1');
    await vi.advanceTimersByTimeAsync(1000);
    expect(submitMessageWithAck).not.toHaveBeenCalled();
    vi.mocked(hasSessionProtocol).mockReturnValue(false);
    setDormant(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(submitMessageWithAck).not.toHaveBeenCalled();
    vi.mocked(hasSessionProtocol).mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await send).toBe(true);
    expect(submitMessageWithAck).toHaveBeenCalledTimes(1);
  });

  it.each(['edit', 'viewer', 'owner', 'navigate', 'timeout'])('does not replay after %s', async (change) => {
    updateComposerState('s1', (state) => ({ ...state, draft: '/compact' }));
    vi.mocked(reviveSession).mockResolvedValueOnce({ ok: true });
    vi.mocked(hasSessionProtocol).mockReturnValue(true);
    const send = submitComposerDraft('s1', 'submit');
    await vi.advanceTimersByTimeAsync(100);
    if (change !== 'timeout') setDormant(false);
    if (change === 'edit') updateComposerState('s1', (state) => ({ ...state, draft: 'new' }));
    if (change === 'viewer') applySessionInteractions({ s1: false });
    if (change === 'owner') markHostAuthOwnerChanged();
    if (change === 'navigate') setActiveSession(null);
    await vi.advanceTimersByTimeAsync(31000);
    expect(await send).toBe(false);
    expect(submitMessageWithAck).not.toHaveBeenCalled();
    expect(composerSubmissionStore.state.has('s1')).toBe(false);
    if (change !== 'owner') expect(composerStore.state.s1?.draft).toBe(change === 'edit' ? 'new' : '/compact');
  });

  it('keeps finished workflow steps history-only even for an interactive user', async () => {
    applySessionUpsert({
      session: { ...sessionsStore.state.byId.s1!.summary, sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE },
    });
    expect(renderToStaticMarkup(createElement(Composer))).not.toContain('composer-input');
    expect(await submitComposerDraft('s1', 'submit')).toBe(false);
    expect(reviveSession).not.toHaveBeenCalled();
  });

  it('rejects an actor replacement while waiting for the protocol', async () => {
    const release = bindComposerSubmitActor('s1', 'me');
    updateComposerState('s1', (state) => ({ ...state, draft: '/compact' }));
    vi.mocked(reviveSession).mockResolvedValueOnce({ ok: true });
    vi.mocked(hasSessionProtocol).mockReturnValue(true);
    const send = submitComposerDraft('s1', 'submit');
    await vi.advanceTimersByTimeAsync(100);
    setDormant(false);
    const releaseOther = bindComposerSubmitActor('s1', 'other');
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(await send).toBe(false);
      expect(submitMessageWithAck).not.toHaveBeenCalled();
      expect(composerStore.state.s1?.draft).toBe('/compact');
    } finally {
      releaseOther();
      release();
    }
  });

  it('does not wake on queue or without authority and releases a rejected send for retry', async () => {
    expect(await submitComposerDraft('s1', 'queue')).toBe(false);
    applySessionInteractions({ s1: false });
    expect(await submitComposerDraft('s1', 'submit')).toBe(false);
    expect(reviveSession).not.toHaveBeenCalled();
    applySessionInteractions({ s1: true });
    expect(submitSavedPrompt).not.toHaveBeenCalled();
    vi.mocked(submitSavedPrompt)
      .mockRejectedValueOnce(new Error('Denied'))
      .mockRejectedValueOnce(new Error('Delivery uncertain'));
    for (let i = 0; i < 2; i++) {
      expect(await submitComposerDraft('s1', 'submit')).toBe(false);
      expect(composerStore.state.s1?.draft).toBe('keep this');
    }
    expect(submitSavedPrompt).toHaveBeenCalledTimes(2);
    expect(reviveSession).not.toHaveBeenCalled();
    expect(submitMessageWithAck).not.toHaveBeenCalled();
  });
});

describe('dashboard-independent composer admission', () => {
  it('keeps the draft and explains an already missing Steer target without submitting', async () => {
    const before = sessionStoreFor('s1').state.entries.length;
    expect(await submitComposerDraft('s1', 'submit', undefined, { targetOperationId: null })).toBe(false);
    expect(submitMessageWithAck).not.toHaveBeenCalled();
    expect(queueFollowUpWithAck).not.toHaveBeenCalled();
    expect(composerStore.state.s1?.draft).toBe('keep this');
    expect(sessionStoreFor('s1').state.entries.slice(before)).toMatchObject([
      { kind: 'notice', text: expect.stringContaining('Your draft is still here') },
    ]);
  });

  it('retains a rejected Steer draft and never queues it', async () => {
    vi.mocked(submitMessageWithAck).mockResolvedValueOnce(false);
    expect(await submitComposerDraft('s1', 'submit', undefined, { targetOperationId: 'displayed' })).toBe(false);
    expect(submitMessageWithAck).toHaveBeenCalledWith(
      'keep this',
      [],
      's1',
      expect.any(String),
      expect.any(Function),
      'displayed',
    );
    expect(queueFollowUpWithAck).not.toHaveBeenCalled();
    expect(composerStore.state.s1?.draft).toBe('keep this');
  });

  it.each([false, true])('captures before Send and fences admission against actor replacement: %s', async (replace) => {
    let release = bindComposerSubmitActor('s1', 'me');
    const admitted = vi.fn();
    const capture = vi.fn(() => admitted);
    const submitted = vi.fn();
    const stop = onBeforeComposerSubmit(capture);
    const unsubscribe = onComposerSubmitted(submitted);
    try {
      vi.mocked(submitMessageWithAck).mockImplementationOnce(async (_, __, ___, clientRequestId, confirm) => {
        expect(capture).toHaveBeenCalledWith({
          sessionId: 's1',
          actorId: 'me',
          clientRequestId,
          submissionKind: 'ordinary_submit',
        });
        expect(admitted).not.toHaveBeenCalled();
        if (replace) release = bindComposerSubmitActor('s1', 'me');
        confirm?.('receipt');
        confirm?.('receipt');
        return true;
      });
      expect(await submitComposerDraft('s1', 'submit')).toBe(true);
      expect(admitted).toHaveBeenCalledTimes(replace ? 0 : 1);
      expect(submitted).toHaveBeenCalledTimes(replace ? 0 : 1);
      if (!replace)
        expect(submitted).toHaveBeenCalledWith(
          expect.objectContaining({
            receiptId: 'receipt',
            clientRequestId: expect.any(String),
            submissionKind: 'ordinary_submit',
          }),
        );
    } finally {
      release();
      stop();
      unsubscribe();
    }
  });

  it('does not capture commands or explicit queue submissions', async () => {
    const release = bindComposerSubmitActor('s1', 'me');
    const capture = vi.fn();
    const stop = onBeforeComposerSubmit(capture);
    try {
      vi.mocked(queueFollowUpWithAck).mockResolvedValueOnce(true);
      expect(await submitComposerDraft('s1', 'queue')).toBe(true);
      updateComposerState('s1', (state) => ({ ...state, draft: '/compact' }));
      vi.mocked(submitMessageWithAck).mockResolvedValueOnce(true);
      expect(await submitComposerDraft('s1', 'submit')).toBe(true);
      expect(submitMessageWithAck).toHaveBeenCalledWith('/compact', [], 's1');
      expect(capture).not.toHaveBeenCalled();
    } finally {
      stop();
      release();
    }
  });

  it('keeps a remounted composer disabled and admits a pending draft only once', async () => {
    let accept!: (accepted: boolean) => void;
    vi.mocked(submitMessageWithAck).mockReturnValueOnce(
      new Promise((resolve) => {
        accept = resolve;
      }),
    );
    const submitted = vi.fn();
    const unsubscribe = onComposerSubmitted(submitted);
    try {
      const pending = submitComposerDraft('s1', 'submit');
      expect(composerSubmissionStore.state.has('s1')).toBe(true);
      for (let mount = 0; mount < 2; mount += 1) {
        const markup = renderToStaticMarkup(createElement(Composer));
        expect(markup).toMatch(/data-testid="composer-send"[^>]*disabled|disabled[^>]*data-testid="composer-send"/);
      }
      await expect(submitComposerDraft('s1', 'submit')).resolves.toBe(false);
      await expect(submitComposerDraft('s1', 'queue')).resolves.toBe(false);
      expect(submitMessageWithAck).toHaveBeenCalledTimes(1);
      expect(queueFollowUpWithAck).not.toHaveBeenCalled();
      accept(true);
      await expect(pending).resolves.toBe(true);
      expect(composerStore.state.s1?.draft).toBe('');
      expect(submitted).toHaveBeenCalledTimes(1);
      expect(composerSubmissionStore.state.size).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it('does not clear work entered while the previous draft is awaiting acknowledgement', async () => {
    let accept!: (accepted: boolean) => void;
    vi.mocked(submitMessageWithAck).mockReturnValueOnce(
      new Promise((resolve) => {
        accept = resolve;
      }),
    );
    const pending = submitComposerDraft('s1', 'submit');
    updateComposerState('s1', (state) => ({ ...state, draft: 'next message', caret: 12 }));
    accept(true);
    await pending;
    expect(composerStore.state.s1?.draft).toBe('next message');
  });

  it('retains the draft and blocks both admission modes while an upload is pending', async () => {
    updateComposerState('s1', (state) => ({ ...state, pendingAttachments: 1 }));
    await expect(submitComposerDraft('s1', 'submit')).resolves.toBe(false);
    await expect(submitComposerDraft('s1', 'queue')).resolves.toBe(false);
    expect(submitMessageWithAck).not.toHaveBeenCalled();
    expect(queueFollowUpWithAck).not.toHaveBeenCalled();
    expect(composerStore.state.s1?.draft).toBe('keep this');
    expect(composerSubmissionStore.state.size).toBe(0);
  });

  it('sends an uploaded file path and tool guidance through the remount-safe admission store', async () => {
    updateComposerState('s1', (state) => ({
      ...state,
      attachments: [
        { id: 'f1', kind: 'file', name: 'report.pdf', size: 5, mimeType: 'application/pdf', path: '/host/report.pdf' },
      ],
    }));
    vi.mocked(submitMessageWithAck).mockResolvedValueOnce(true);
    await expect(submitComposerDraft('s1', 'submit')).resolves.toBe(true);
    expect(submitMessageWithAck).toHaveBeenCalledWith(
      expect.stringContaining('Attached file "report.pdf" (application/pdf, 5 bytes) saved at /host/report.pdf'),
      [],
      's1',
      expect.any(String),
      expect.any(Function),
      undefined,
    );
    expect(vi.mocked(submitMessageWithAck).mock.calls[0]?.[0]).toContain('pass {"path": "/host/report.pdf"}');
    expect(composerStore.state.s1?.attachments).toEqual([]);
  });

  it('retains an ordinary prompt draft after refusal or a transport error, and permits retry', async () => {
    vi.mocked(submitMessageWithAck)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(true);
    await expect(submitComposerDraft('s1', 'submit')).resolves.toBe(false);
    expect(composerStore.state.s1?.draft).toBe('keep this');
    await expect(submitComposerDraft('s1', 'submit')).resolves.toBe(false);
    expect(composerStore.state.s1?.draft).toBe('keep this');
    await expect(submitComposerDraft('s1', 'submit')).resolves.toBe(true);
    expect(composerStore.state.s1?.draft).toBe('');
  });

  it('retains attachments and text after refusal or a transport error, and permits a retry', async () => {
    updateComposerState('s1', (state) => ({
      ...state,
      attachments: [{ id: 'a1', kind: 'text', name: 'notes.txt', size: 5, content: 'notes' }],
    }));
    vi.mocked(queueFollowUpWithAck)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(true);
    await expect(submitComposerDraft('s1', 'queue')).resolves.toBe(false);
    await expect(submitComposerDraft('s1', 'queue')).resolves.toBe(false);
    expect(composerStore.state.s1).toMatchObject({ draft: 'keep this', attachments: [{ id: 'a1' }] });
    expect(composerSubmissionStore.state.size).toBe(0);
    await expect(submitComposerDraft('s1', 'queue')).resolves.toBe(true);
    expect(queueFollowUpWithAck).toHaveBeenLastCalledWith('keep this\n\nAttached file "notes.txt":\n\nnotes', [], 's1');
    expect(composerStore.state.s1?.attachments).toEqual([]);
  });

  it.each(['/compact', '/compact keep API decisions', '/clear'])(
    'rejects built-in command %s in Queue, keeps the draft intact, and emits an error notice',
    async (command) => {
      updateComposerState('s1', (state) => ({ ...state, draft: command, caret: command.length }));
      await expect(submitComposerDraft('s1', 'queue')).resolves.toBe(false);
      expect(queueFollowUpWithAck).not.toHaveBeenCalled();
      expect(submitMessageWithAck).not.toHaveBeenCalled();
      expect(composerStore.state.s1?.draft).toBe(command);
      expect(sessionStoreFor('s1').state.entries).toContainEqual(
        expect.objectContaining({
          kind: 'notice',
          tone: 'error',
          text: expect.stringContaining('cannot be queued'),
        }),
      );
    },
  );
});

it.each(['people_only', 'quote'] as const)('does not publish, extract, or submit protected %s text', async (kind) => {
  updateComposerState('s1', (state) => ({
    ...state,
    ...(kind === 'people_only'
      ? { destination: 'people_only' as const }
      : {
          quotes: [
            {
              sourceJournal: 'people_only' as const,
              sourceEventId: 'event',
              sourceAuthorId: 'person',
              excerptDigest: 'f'.repeat(64),
            },
          ],
        }),
  }));
  const submitted = vi.fn();
  const unsubscribe = onComposerSubmitted(submitted);
  try {
    expect(takeComposerDraft('s1')).toBe('');
    expect(await submitComposerDraft('s1', 'submit')).toBe(false);
    expect(await submitComposerDraft('s1', 'queue')).toBe(false);
    expect(submitMessageWithAck).not.toHaveBeenCalled();
    expect(queueFollowUpWithAck).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
    expect(composerStore.state.s1?.draft).toBe('keep this');
  } finally {
    unsubscribe();
  }
});
it('keeps addressed drafts without an addressed room instead of queueing plain text', async () => {
  updateComposerState('s1', (s) => ({
    ...s,
    draft: '@Sam',
    mentions: [{ start: 0, text: '@Sam', recipientId: JSON.stringify(['org', 'one']) }],
  }));
  expect(await submitComposerDraft('s1', 'queue')).toBe(false);
  expect(queueFollowUpWithAck).not.toHaveBeenCalled();
  expect(submitMessageWithAck).not.toHaveBeenCalled();
  expect(composerStore.state.s1?.draft).toBe('@Sam');
});

it('keeps a live viewer readable, rejects both deliveries and redacts only on revocation', async () => {
  applySessionInteractions({ s1: false });
  expect(composerAccess('s1')).toEqual({
    readAccess: 'readable',
    writeAuthority: 'read_only',
    transportFreshness: 'live',
  });
  expect(await submitComposerDraft('s1', 'submit')).toBe(false);
  expect(await submitComposerDraft('s1', 'queue')).toBe(false);
  expect(submitMessageWithAck).not.toHaveBeenCalled();
  expect(queueFollowUpWithAck).not.toHaveBeenCalled();
  expect(composerStore.state.s1?.draft).toBe('keep this');
  await revokeComposerAccess('s1');
  expect(composerAccess('s1').readAccess).toBe('redacted_revoked');
  expect(composerStore.state.s1).toBeUndefined();
});

it('adopts offline scratch only for a matching actor and checks original draft metadata', () => {
  bindComposerActor('s1', null);
  bindComposerActor('other', 'owner');
  markSocketClosed();
  updateComposerState('s1', (state) => ({ ...state, draft: 'scratch' }));
  expect(composerAccess('s1').writeAuthority).toBe('unverified_offline');
  expect(takeComposerDraft('s1')).toBe('');
  expect(offlineDraftBlockReason('s1')).not.toBeNull();
  bindComposerActor('s1', 'owner');
  expect(composerAccess('s1').writeAuthority).toBe('cached_authorized');
  expect(composerStore.state.s1?.draft).toBe('scratch');
  expect(offlineDraftBlockReason('s1')).toBeNull();
  updateComposerState('s1', (state) => ({ ...state, targetProfileVersion: 0 }));
  expect(offlineDraftBlockReason('s1')).not.toBeNull();
  markHostAuthOwnerChanged();
  expect(composerStore.state.s1).toBeUndefined();
});

it('never adopts anonymous scratch for an unverifiable actor', () => {
  bindComposerActor('s1', null);
  markSocketClosed();
  updateComposerState('s1', (state) => ({ ...state, draft: 'secret' }));
  bindComposerActor('s1', 'different');
  expect(composerStore.state.s1).toBeUndefined();
});

it('fences replacements to the current room and counts same-text edits', async () => {
  bindComposerActor('s1', 'owner', 1, 2);
  updateComposerState('s1', (state) => ({ ...state, draft: 'keep this', caret: 9 }));
  markSocketClosed();
  const queued = await enqueueOfflinePrompt({ authority: 'local', sessionId: 's1', message: 'keep this' });
  if (!queued.ok) throw new Error(queued.error);
  const composer = outboxComposer('s1');
  const before = composer.read(queued.item);
  expect(before?.draft).toBe('keep this');
  composer.commit('keep this');
  expect(composer.read(queued.item)?.revision).toBe(before!.revision + 1);
  expect(composer.read({ ...queued.item, participationRevision: 3 })).toBeNull();
  applySessionInteractions({ s1: false });
  expect(composer.read(queued.item)).toBeNull();
});

it('checks permission again after reading plugin context', async () => {
  expect(
    await submitComposerDraft('s1', 'submit', () => {
      applySessionInteractions({ s1: false });
      return undefined;
    }),
  ).toBe(false);
  expect(submitMessageWithAck).not.toHaveBeenCalled();
  expect(composerStore.state.s1?.draft).toBe('keep this');
});

it('replaces and undoes through the bound composer without overwriting edits', async () => {
  await purgeAllOutbox();
  bindComposerActor('s1', 'owner', 1, 2);
  updateComposerState('s1', (state) => ({ ...state, draft: 'displaced' }));
  const queued = await enqueueOfflinePrompt({ authority: 'local', sessionId: 's1', message: 'queued' });
  if (!queued.ok) throw new Error(queued.error);
  const id = queued.item.clientRequestId;
  expect(await replaceComposerFromOutbox('other', id)).toBeNull();
  const record = await replaceComposerFromOutbox('s1', id);
  if (!record) throw new Error('Expected replacement');
  expect(composerStore.state.s1?.draft).toBe('queued');
  expect(await undoComposerReplacement('s1', record)).toBe(true);
  expect(composerStore.state.s1?.draft).toBe('displaced');
  expect(offlineOutboxStore.state).toEqual([queued.item]);
  const again = await replaceComposerFromOutbox('s1', id);
  if (!again) throw new Error('Expected another replacement');
  updateComposerState('s1', (state) => ({ ...state, draft: 'edited' }));
  expect(await undoComposerReplacement('s1', again)).toBe(false);
  expect(composerStore.state.s1?.draft).toBe('edited');
  expect(offlineOutboxStore.state).toEqual([]);
});

it.each(['restore-original', 'keep-draft'] as const)('resolves an edited replacement once: %s', async (choice) => {
  await purgeAllOutbox();
  bindComposerActor('s1', 'owner', 1, 2);
  for (const message of ['first', 'original', 'last']) {
    const queued = await enqueueOfflinePrompt({ authority: 'local', sessionId: 's1', message });
    if (!queued.ok) throw new Error(queued.error);
  }
  const original = [...offlineOutboxStore.state];
  const record = await replaceComposerFromOutbox('s1', original[1].clientRequestId);
  if (!record) throw new Error('Expected replacement');
  const composer = outboxComposer('s1');
  expect(await resolveReplacementConflict(record, composer, choice)).toBe(false);
  updateComposerState('s1', (state) => ({ ...state, draft: 'unsent edit', caret: 3 }));
  const edited = composerStore.state.s1;
  expect(await undoComposerReplacement('s1', record)).toBe(false);
  expect(await resolveReplacementConflict(record, outboxComposer('other'), choice)).toBe(false);
  expect(await resolveReplacementConflict(record, composer, choice)).toBe(true);
  expect(await resolveReplacementConflict(record, composer, 'restore-original')).toBe(false);
  expect(composerStore.state.s1).toBe(edited);
  expect(offlineOutboxStore.state).toEqual(choice === 'restore-original' ? original : [original[0], original[2]]);
});

it.each(['forbidden', 'unauthorized'] as const)('fences the entire room after %s', async (code) => {
  await purgeAllOutbox();
  bindComposerActor('s1', 'owner', 1, 2);
  const params = { authority: 'local', sessionId: 's1', message: 'secret' };
  await enqueueOfflinePrompt(params);
  const tail = await enqueueOfflinePrompt(params);
  if (!tail.ok) throw new Error(tail.error);
  const submit = vi.fn().mockRejectedValue(new PoProtocolError({ code, message: 'denied' }));
  const unbind = bindSessionDelivery('s1', 'local', { submit, lookupReceipt: vi.fn() }, () => true);
  await drainSessionOutbox('local', 's1');
  await drainSessionOutbox('local', 's1');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(await replaceComposerFromOutbox('s1', tail.item.clientRequestId)).toBeNull();
  if (code === 'forbidden') {
    expect(composerAccess('s1').readAccess).toBe('redacted_revoked');
    expect(composerStore.state.s1).toBeUndefined();
    expect(offlineOutboxStore.state.map((item) => item.message)).toEqual(['', '']);
    expect((await enqueueOfflinePrompt(params)).ok).toBe(false);
  } else {
    expect(offlineOutboxStore.state[0]?.pauseReason).toBe('reauth');
    expect(composerStore.state.s1?.draft).toBe('keep this');
  }
  unbind();
});

it('releases a revoked send without letting its receipt publish or clear a replacement draft', async () => {
  let accept!: (accepted: boolean) => void;
  vi.mocked(submitMessageWithAck).mockReturnValueOnce(
    new Promise((resolve) => {
      accept = resolve;
    }),
  );
  const published = vi.fn();
  const stop = onComposerSubmitted(published);
  try {
    const pending = submitComposerDraft('s1', 'submit');
    await revokeComposerAccess('s1');
    expect(composerSubmissionStore.state.has('s1')).toBe(false);
    bindComposerActor('s1', 'other');
    updateComposerState('s1', (state) => ({ ...state, draft: 'keep this' }));
    accept(true);
    await pending;
    expect(published).not.toHaveBeenCalled();
    expect(composerStore.state.s1?.draft).toBe('keep this');
  } finally {
    stop();
  }
});
