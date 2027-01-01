import { BACKGROUND_CONTEXT, withCancel } from '@agimon-ai/po-contract/context';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import { PO_NOTIFICATION_ENTRY_TYPE } from '@agimon-ai/po-core/notification';
import {
  PoProtocolError,
  type ActivityRunPage,
  type GroupedTranscriptItem,
  type GroupedTranscriptPage,
  type HistoryItem,
  type SessionServiceState,
  type TranscriptItemsPage,
  type TranscriptItemsRequest,
  type TranscriptPage,
  type TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, expect, it, vi } from 'vitest';

import { MODE_ENTRY_TYPE } from '../../src/types/hub';
import { installSessionWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import * as protocolCommands from '../../src/web/lib/sessionProtocolCommands';
import { liveSwitchNotice } from '../../src/web/lib/switchCue';
import { createToolCompletionTabs } from '../../src/web/lib/toolCompletionTabs';
import { sessionModes } from '../../src/web/stores/fileLinkModesStore';
import {
  createPagedTranscript,
  liveActivityOf,
  WEB_TRANSCRIPT_BYTE_BUDGET,
  NATIVE_TRANSCRIPT_BYTE_BUDGET,
} from '../../src/web/stores/pagedTranscriptStore';
import {
  applySessionFrame,
  dropSessionStore,
  hasOlderHistory,
  historyEdge,
  historyStore,
  isLoadingOlderHistory,
  requestLatestHistory,
  requestOlderHistory,
  requestNewerHistory,
  requestActivityRun,
  retryHistory,
  seedHistoryCursor,
  sessionStoreFor,
} from '../../src/web/stores/sessionStore';
import {
  applyThreadTranscriptFrame,
  bindThreadReader,
  dropThreads,
  subscribeThread,
  threadStoreKey,
  unsubscribeThread,
} from '../../src/web/stores/threadStore';

const id = 'paged-test';
afterEach(() => dropSessionStore(id));

const fixtureEntry = (seq: number) => ({
  type: 'message',
  id: `e${seq}`,
  seq,
  parentId: seq ? `e${seq - 1}` : null,
  timestamp: seq,
  message: { role: 'user', content: `message ${seq}`, timestamp: seq },
});
/** Projected bytes of fixture entries [from, to): the unit the window budget sums. */
const fixtureBytes = (from: number, to: number) => {
  let bytes = 0;
  for (let seq = from; seq < to; seq++) bytes += JSON.stringify(fixtureEntry(seq)).length;
  return bytes;
};
/** A budget holding the largest five 100-entry fixture pages, so a sixth page always evicts one. */
const FIVE_FIXTURE_PAGES = fixtureBytes(500, 1000);

function fixture(byteBudget = FIVE_FIXTURE_PAGES) {
  const entries = Array.from({ length: 1000 }, (_, seq) => fixtureEntry(seq));
  const read = vi.fn(async (request: TranscriptPageRequest): Promise<TranscriptPage> => {
    const position = request.cursor === undefined ? entries.length : Number(request.cursor);
    const start = request.direction === 'newer' ? position + 1 : Math.max(0, position - (request.limit ?? 100));
    const end = Math.min(start + (request.limit ?? 100), entries.length);
    return {
      entries: entries.slice(start, end),
      context: [],
      generation: 0,
      revision: 0,
      startCursor: String(start),
      endCursor: String(end - 1),
      olderCursor: start ? String(start) : null,
      newerCursor: end < entries.length ? String(end - 1) : null,
    };
  });
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: read },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
    undefined,
    undefined,
    { byteBudget },
  );
  return { transcript, read, entries };
}

it.runIf(process.env.PROBE_TRANSCRIPT === '1').each([WEB_TRANSCRIPT_BYTE_BUDGET, NATIVE_TRANSCRIPT_BYTE_BUDGET])(
  'measures the retained store at a projected %i byte boundary',
  async (byteBudget) => {
    expect(process.env.PROBE_ENVIRONMENT).toBe('test');
    const sample = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      global.gc!();
      return process.memoryUsage().heapUsed;
    };
    const readTranscriptPage = async ({ cursor }: TranscriptPageRequest): Promise<TranscriptPage> => {
      const seq = cursor === undefined ? 3 : Number(cursor) - 1;
      const entry = fixtureEntry(seq);
      entry.message.content = '';
      entry.message.content =
        seq === 1 ? 'overflow' : String(seq).repeat(byteBudget / 2 - JSON.stringify(entry).length);
      return {
        entries: [entry],
        context: [],
        generation: 1,
        revision: 3,
        startCursor: String(seq),
        endCursor: String(seq),
        olderCursor: seq > 1 ? String(seq) : null,
        newerCursor: seq < 3 ? String(seq) : null,
      };
    };
    const transcript = createPagedTranscript(
      id,
      { readTranscriptPage },
      (key, frame, replay) => applySessionFrame(key, frame, { replay }),
      BACKGROUND_CONTEXT,
      undefined,
      undefined,
      byteBudget === WEB_TRANSCRIPT_BYTE_BUDGET ? {} : { byteBudget },
    );
    const ids = () => sessionStoreFor(id).state.entries.map((entry) => entry.id);
    const baseline = await sample();
    try {
      const start = performance.now();
      await transcript.initialize();
      expect(requestOlderHistory(id)).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ids()).toEqual(['e2', 'e3']);
      const loadMs = performance.now() - start;
      const atBudget = (await sample()) - baseline;
      expect(requestOlderHistory(id)).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ids()).toEqual(['e1', 'e2']);
      transcript.detachReader();
      const afterEviction = (await sample()) - baseline;
      transcript.dispose();
      dropSessionStore(id);
      const afterDrop = (await sample()) - baseline;
      process.stdout.write(JSON.stringify({ byteBudget, atBudget, afterEviction, afterDrop, loadMs }) + '\n');
    } finally {
      transcript.dispose();
    }
  },
);
// Run in an isolated fork with --expose-gc. Keep the windows alive during collection, not the owners.
it.runIf(process.env.PROBE_TRANSCRIPT === '1')(
  'releases detached reader generations across 100 navigations',
  async () => {
    expect(process.env.PROBE_ENVIRONMENT).toBe('test');
    const refs: WeakRef<object>[] = [];
    const windows = Array.from({ length: 100 }, (_, index) => {
      const service = {
        readTranscriptPage: async (): Promise<TranscriptPage> => {
          throw new Error('unexpected read');
        },
      };
      const { context } = withCancel(BACKGROUND_CONTEXT);
      refs.push(new WeakRef(service), new WeakRef(context));
      const transcript = createPagedTranscript('nav-' + index, service, () => {}, context);
      if (index % 2) transcript.dispose();
      else transcript.detachReader();
      return transcript;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      global.gc!();
      expect(refs.filter((ref) => ref.deref()).length).toBe(0);
    } finally {
      windows.forEach((window, index) => {
        window.dispose();
        dropSessionStore('nav-' + index);
      });
    }
  },
);
it('pages a shared thread through the parent, ignoring late previews and resuming across refreshes', async () => {
  const { transcript, read, entries } = fixture();
  transcript.dispose();
  const key = threadStoreKey(id, 'child');
  let finish!: (page: TranscriptPage) => void;
  const preview = new Promise<TranscriptPage>((resolve) => {
    finish = resolve;
  });
  read.mockImplementationOnce(() => preview);
  const unbind = bindThreadReader(id, { readTranscriptPage: read }, BACKGROUND_CONTEXT);
  const ids = () => sessionStoreFor(key).state.entries.map((entry) => entry.id);
  const expected = (start: number, end?: number) => entries.slice(start, end).map((entry) => entry.id);
  try {
    subscribeThread(id, 'child', 8);
    applyThreadTranscriptFrame(id, 'child', { type: 'transcript_ready' });
    subscribeThread(id, 'child');
    unsubscribeThread(id, 'child');
    await vi.waitFor(() => expect(ids()).toEqual(expected(976)));
    finish({ ...pageOf([]), entries: entries.slice(-8) });
    await preview;
    expect(ids()).toEqual(expected(976));
    entries.push({ ...entries[999]!, id: 'e1000', seq: 1000, parentId: 'e999' });
    expect(requestLatestHistory(key)).toBe(true);
    await vi.waitFor(() => expect(ids()).toEqual(expected(976)));
    for (const cursor of [976, 952, 928, 904]) {
      expect(requestOlderHistory(key)).toBe(true);
      expect(read.mock.lastCall?.[0]).toEqual({
        threadId: 'child',
        limit: 24,
        direction: 'older',
        cursor: String(cursor),
      });
      await vi.waitFor(() => expect(ids()[0]).toBe('e' + (cursor - 24)));
    }
    // Thread pages are small, so the byte budget keeps every page: the window still reaches the latest entry.
    expect(ids()).toEqual(expected(880));
    expect(requestNewerHistory(key)).toBe(false);
    expect(requestOlderHistory(key)).toBe(true);
    await vi.waitFor(() => expect(ids()[0]).toBe('e856'));
    expect(requestLatestHistory(key)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(9));
    await vi.waitFor(() => expect(ids()).toEqual(expected(856)));
    expect(read.mock.calls.map(([request]) => request.limit)).toEqual([8, 24, 24, 24, 24, 24, 24, 24, 24]);
    unsubscribeThread(id, 'child');
    await Promise.resolve();
    expect(requestLatestHistory(key)).toBe(false);
  } finally {
    dropThreads(id);
    unbind();
  }
});

it('restores the switch cue on attach without adding a message and clears it from authoritative state', async () => {
  const { transcript } = fixture();
  const settingsSwitch = {
    id: 'switch',
    phase: 'compacting' as const,
    from: { mode: ['Chat'] },
    to: { mode: ['Plan'] },
    retryable: false,
  };
  try {
    const state = { snapshot: { fastMode: false, locked: false } } as SessionServiceState;
    transcript.publish({
      ...state,
      presentation: {
        revision: 1,
        dropped: 0,
        events: [],
        projections: [{ sequence: 1, frame: { type: 'settings_switch', settingsSwitch } }],
      },
    });
    expect(sessionStoreFor(id).state).toMatchObject({ settingsSwitch, entries: [] });
    await transcript.initialize();
    expect(sessionStoreFor(id).state.settingsSwitch).toEqual(settingsSwitch);
    expect(sessionStoreFor(id).state.entries.length).toBeGreaterThan(0);
    transcript.publish(state);
    expect(sessionStoreFor(id).state.settingsSwitch).toBeUndefined();
  } finally {
    transcript.dispose();
    dropSessionStore(id);
  }
});

it('shows no stale live notice for a completed switch off the page, and one history row when it is on the page', async () => {
  const { transcript, entries } = fixture();
  const settingsSwitch = {
    id: 'done',
    phase: 'complete' as const,
    from: { mode: [] },
    to: { mode: ['plan'] },
    retryable: false,
  };
  const presentation = {
    revision: 1,
    dropped: 0,
    events: [],
    projections: [{ sequence: 1, frame: { type: 'settings_switch', settingsSwitch } }],
  };
  try {
    const state = {
      snapshot: { fastMode: false, locked: false },
      presentation,
    } as unknown as SessionServiceState;
    transcript.publish(state);
    await transcript.initialize();
    const loaded = sessionStoreFor(id).state;
    expect(loaded.settingsSwitch).toEqual(settingsSwitch);
    expect(liveSwitchNotice(loaded.settingsSwitch, loaded.entries)).toBeUndefined();
    expect(loaded.entries.some((entry) => entry.kind === 'switch')).toBe(false);
  } finally {
    transcript.dispose();
    dropSessionStore(id);
  }
  const receipt = {
    type: 'custom',
    customType: 'po.settings-switch.v1',
    id: 'receipt',
    seq: 999.5,
    parentId: 'e999',
    timestamp: 999,
    data: { ...settingsSwitch, timestamp: 999 },
  };
  entries.push(receipt as unknown as (typeof entries)[number]);
  const again = fixture();
  again.entries.push(receipt as unknown as (typeof entries)[number]);
  try {
    again.transcript.publish({
      snapshot: { fastMode: false, locked: false },
      presentation,
    } as unknown as SessionServiceState);
    await again.transcript.initialize();
    const loaded = sessionStoreFor(id).state;
    expect(loaded.entries.filter((entry) => entry.kind === 'switch')).toEqual([
      expect.objectContaining({
        id: 'switch:done',
        switchId: 'done',
        timestamp: 999,
      }),
    ]);
    expect(loaded.entries.at(-1)).toMatchObject({ kind: 'switch' });
    expect(liveSwitchNotice(loaded.settingsSwitch, loaded.entries)).toBeUndefined();
  } finally {
    again.transcript.dispose();
  }
});

it('publishes Fast only on initialization or an authoritative mode change', () => {
  const frames: Record<string, unknown>[] = [];
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: vi.fn() },
    (_key, frame) => frames.push(frame),
    BACKGROUND_CONTEXT,
  );
  try {
    const state = { snapshot: {} } as SessionServiceState;
    transcript.publish(state);
    transcript.publish(state);
    transcript.publish({ ...state, snapshot: { ...state.snapshot, fastMode: true } });
    transcript.publish({ ...state, snapshot: { ...state.snapshot, fastMode: true } });
    transcript.publish(state);
    expect(frames.filter((frame) => frame.type === 'fast_mode_changed')).toEqual([
      { type: 'fast_mode_changed', enabled: false },
      { type: 'fast_mode_changed', enabled: true },
      { type: 'fast_mode_changed', enabled: false },
    ]);
  } finally {
    transcript.dispose();
  }
});

it('publishes the agent lock only on initialization or a lock change', () => {
  const frames: Record<string, unknown>[] = [];
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: vi.fn() },
    (_key, frame) => frames.push(frame),
    BACKGROUND_CONTEXT,
  );
  try {
    const state = { snapshot: {} } as SessionServiceState;
    transcript.publish(state);
    transcript.publish({ ...state, snapshot: { ...state.snapshot, locked: true } });
    transcript.publish({ ...state, snapshot: { ...state.snapshot, locked: true } });
    transcript.publish(state);
    expect(frames.filter((frame) => frame.type === 'agent_lock_changed')).toEqual([
      { type: 'agent_lock_changed', locked: false },
      { type: 'agent_lock_changed', locked: true },
      { type: 'agent_lock_changed', locked: false },
    ]);
  } finally {
    transcript.dispose();
  }
});

it('times each page wait with its session, phase and outcome, failures included', async () => {
  const record = vi.fn();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const page: TranscriptPage = {
    entries: [{ type: 'message', id: 'e1', seq: 1, parentId: null, timestamp: 1 }],
    context: [],
    generation: 0,
    revision: 0,
    startCursor: '1',
    endCursor: '1',
    olderCursor: '1',
    newerCursor: null,
  };
  const read = vi.fn(async (_request: TranscriptPageRequest): Promise<TranscriptPage> => {
    await held;
    return page;
  });
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: read },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
    record,
  );
  const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
  try {
    const loading = transcript.initialize();
    now.mockReturnValue(1_750);
    release();
    await loading;
    expect(record).toHaveBeenCalledWith({
      name: 'web.browser.transcript_page',
      duration_ms: 750,
      count: 1,
      attributes: { session_id: id, phase: 'latest', outcome: 'success' },
    });

    read.mockRejectedValueOnce(new Error('page failed'));
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() =>
      expect(record).toHaveBeenLastCalledWith({
        name: 'web.browser.transcript_page',
        duration_ms: 0,
        attributes: { session_id: id, phase: 'older', outcome: 'error' },
      }),
    );
  } finally {
    now.mockRestore();
    transcript.dispose();
  }
});
it('evicts old pages at 500 records and can load evicted newer pages without duplicates', async () => {
  const { transcript, read } = fixture();
  try {
    await transcript.initialize();
    for (let page = 0; page < 6; page++) {
      expect(requestOlderHistory(id)).toBe(true);
      await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe(`e${800 - page * 100}`));
      expect(sessionStoreFor(id).state.entries.length).toBeLessThanOrEqual(500);
    }
    expect(sessionStoreFor(id).state.hasNewerHistory).toBe(true);
    expect(requestNewerHistory(id)).toBe(true);
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries.at(-1)?.id).toBe('e899'));
    const items = sessionStoreFor(id).state.entries;
    expect(items).toHaveLength(500);
    expect(new Set(items.map((entry) => entry.id)).size).toBe(500);
    expect(read).toHaveBeenLastCalledWith({ cursor: '799', direction: 'newer' }, BACKGROUND_CONTEXT);
  } finally {
    transcript.dispose();
  }
});

it('deduplicates a commit also returned by the page and recovers a missing live event by rereading a bounded page', async () => {
  const { transcript, read, entries } = fixture();
  const publish = (sequence: number) =>
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: sequence,
        events: [{ sequence, frame: { type: 'entry_appended', entry: entries[999]!, transcriptCursor: '999' } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
  try {
    await transcript.initialize();
    publish(1);
    expect(sessionStoreFor(id).state.entries.filter((entry) => entry.id === 'e999')).toHaveLength(1);
    publish(3);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(sessionStoreFor(id).state.entries.length).toBeLessThanOrEqual(100);
  } finally {
    transcript.dispose();
  }
});

it('rereads the authoritative page when an assistant message commits', async () => {
  const { transcript, read } = fixture();
  try {
    await transcript.initialize();
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 1,
        events: [{ sequence: 1, frame: { type: 'message_end', message: { role: 'assistant' } } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);

    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  } finally {
    transcript.dispose();
  }
});

it('keeps the page when the committed entry already arrived, and rereads when it did not', async () => {
  const { transcript, read } = fixture();
  const state = (events: Array<{ sequence: number; frame: Record<string, unknown> }>) =>
    ({
      snapshot: {},
      presentation: { revision: events.at(-1)!.sequence, events, projections: [], dropped: 0 },
    }) as unknown as SessionServiceState;
  const answer = {
    type: 'message',
    id: 'committed',
    seq: 1000,
    timestamp: 1000,
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 1000 },
  };
  try {
    await transcript.initialize();
    transcript.publish(
      state([
        { sequence: 1, frame: { type: 'entry_appended', entry: answer } },
        { sequence: 2, frame: { type: 'message_end', message: answer.message, entryId: 'committed' } },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(read).toHaveBeenCalledTimes(1);
    expect(sessionStoreFor(id).state.entries.filter((entry) => entry.id === 'committed')).toHaveLength(1);

    transcript.publish(
      state([{ sequence: 3, frame: { type: 'message_end', message: answer.message, entryId: 'never-sent' } }]),
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  } finally {
    transcript.dispose();
  }
});
it('keeps session facts when a message reload finishes after the state response', async () => {
  const { transcript, read } = fixture();
  const originalRead = read.getMockImplementation()!;
  let finish!: (page: TranscriptPage) => void;
  try {
    await transcript.initialize();
    read.mockImplementationOnce(
      () =>
        new Promise<TranscriptPage>((resolve) => {
          finish = resolve;
        }),
    );
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 1,
        events: [{ sequence: 1, frame: { type: 'message_end', message: { role: 'assistant' } } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    applySessionFrame(id, {
      type: 'response',
      command: 'get_state',
      success: true,
      data: {
        model: { provider: 'openai-codex', id: 'chosen-model' },
        thinkingLevel: 'high',
        sessionId: id,
        isStreaming: false,
        messageCount: 2,
      },
    });
    applySessionFrame(id, {
      type: 'response',
      command: 'get_available_models',
      success: true,
      data: { models: [{ provider: 'openai-codex', id: 'chosen-model' }] },
    });
    applySessionFrame(id, {
      type: 'response',
      command: 'get_available_thinking_levels',
      success: true,
      data: { levels: ['off', 'high'] },
    });
    applySessionFrame(id, {
      type: 'entry_appended',
      entry: {
        type: 'custom',
        customType: 'po-context',
        data: {
          version: 1,
          revision: 1,
          groups: [],
          totalTokens: 0,
          inactiveTokens: 0,
          estimator: 'test',
          selection: { preset: 'work', domains: ['code'], profile: 'review' },
        },
      },
    });
    applySessionFrame(id, {
      type: 'entry_appended',
      entry: {
        type: 'custom',
        customType: 'po-modes',
        data: {
          version: 1,
          revision: 1,
          modes: [],
        },
      },
    });
    const before = sessionStoreFor(id).state;
    finish(await originalRead({}));
    await vi.waitFor(() => expect(sessionStoreFor(id).state).not.toBe(before));
    expect(sessionStoreFor(id).state.context).toEqual(before.context);
    expect(sessionStoreFor(id).state.modes).toEqual(before.modes);
    expect(sessionStoreFor(id).state.statuses).toEqual(before.statuses);
    expect(sessionStoreFor(id).state.agent).toEqual(before.agent);
    expect(sessionStoreFor(id).state.models).toEqual(before.models);
    expect(sessionStoreFor(id).state.thinkingLevels).toEqual(before.thinkingLevels);
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe('e800'));
    expect(sessionStoreFor(id).state.context).toEqual(before.context);
    expect(sessionStoreFor(id).state.modes).toEqual(before.modes);
    expect(sessionStoreFor(id).state.statuses).toEqual(before.statuses);
    expect(sessionStoreFor(id).state.agent).toEqual(before.agent);
  } finally {
    transcript.dispose();
  }
});

it('rolls a full live page forward, keeps profile context, and ignores duplicate commits', async () => {
  const { transcript, read, entries } = fixture();
  const originalRead = read.getMockImplementation()!;
  const identity = { id: 'profile', customType: 'po-profile-identity', data: { profile: 'default' } };
  read.mockImplementationOnce(async (request) => ({ ...(await originalRead(request)), context: [identity] }));
  try {
    await transcript.initialize();
    const entry = { ...entries[999]!, id: 'e1000', seq: 1000 };
    const publish = (sequence: number) =>
      transcript.publish({
        snapshot: {},
        presentation: {
          revision: sequence,
          events: [{ sequence, frame: { type: 'entry_appended', entry, transcriptCursor: '1000' } }],
          projections: [],
          dropped: 0,
        },
      } as unknown as SessionServiceState);
    publish(1);
    publish(2);
    expect(sessionStoreFor(id).state.entries.filter((item) => item.id === 'e1000')).toHaveLength(1);
    expect(sessionStoreFor(id).state.entries.length).toBe(101);
  } finally {
    transcript.dispose();
  }
});

it('replays projections, context, and live state at the latest page, then folds only what changed', async () => {
  const frames: Array<Record<string, unknown>> = [];
  const page: TranscriptPage = {
    entries: [],
    context: [{ id: 'context', customType: 'context' }],
    generation: 0,
    revision: 3,
    startCursor: null,
    endCursor: null,
    olderCursor: null,
    newerCursor: null,
  } as unknown as TranscriptPage;
  const read = vi.fn(async () => page);
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: read },
    (_id, frame) => frames.push(frame),
    BACKGROUND_CONTEXT,
  );
  const message = (text: string) => ({
    role: 'assistant',
    model: 'm',
    timestamp: 1,
    content: [{ type: 'text', text }],
    usage: { cost: { total: 0.07 } },
  });
  const tools = {
    'call-1': {
      toolCallId: 'call-1',
      toolName: 'read',
      args: {},
      partialResult: { content: [{ type: 'text', text: 'file' }] },
    },
  };
  const state = (text: string) =>
    ({
      snapshot: {},
      live: { phase: 'turn', message: message(text), tools },
      presentation: {
        revision: 3,
        events: [],
        projections: [{ frame: { type: 'status', text: 'ready' } }],
        dropped: 0,
      },
    }) as unknown as SessionServiceState;
  try {
    transcript.publish(state('answer'));
    await transcript.initialize();
    expect(frames.map((frame) => frame.type)).toEqual(['fast_mode_changed', 'agent_lock_changed']);
    const hydrated = sessionStoreFor(id).state;
    expect(hydrated.streaming).toBe(true);
    expect(hydrated.liveCost).toBe(0.07);
    expect(hydrated.entries.some((entry) => entry.kind === 'assistant' && entry.text === 'answer')).toBe(true);
    expect(hydrated.entries.some((entry) => entry.kind === 'tool' && entry.toolCallId === 'call-1')).toBe(true);
    frames.length = 0;
    transcript.publish(state('answer and more'));
    expect(frames).toEqual([
      { type: 'message_update', message: message('answer and more'), usage: { cost: { total: 0.07 } } },
    ]);
  } finally {
    transcript.dispose();
  }
});

it.each(['before', 'during', 'after'] as const)(
  'restores pending interactions when session state arrives %s history',
  async (timing) => {
    const { transcript, read } = fixture();
    const page = await read({});
    read.mockResolvedValue({ ...page, revision: 10 });
    const dialog = { type: 'extension_ui_request', id: 'approval', method: 'confirm', title: 'Accept plan?' };
    const state = {
      snapshot: {},
      presentation: {
        revision: 10,
        dropped: 0,
        events: [{ sequence: 5, frame: dialog }],
        projections: [{ sequence: 5, frame: dialog }],
      },
    } as unknown as SessionServiceState;
    try {
      if (timing === 'before') transcript.publish(state);
      const loading = transcript.initialize();
      if (timing === 'during') transcript.publish(state);
      await loading;
      if (timing === 'after') transcript.publish(state);
      expect(sessionStoreFor(id).state.dialog?.id).toBe('approval');
      transcript.publish({
        ...state,
        presentation: {
          revision: 11,
          dropped: 0,
          events: [{ sequence: 11, frame: { type: 'extension_ui_answered', id: 'approval' } }],
          projections: [],
        },
      });
      expect(sessionStoreFor(id).state.dialog).toBeNull();
      transcript.publish({
        ...state,
        presentation: { ...state.presentation!, revision: 12, events: [], projections: [] },
      });
      expect(sessionStoreFor(id).state.dialog).toBeNull();
    } finally {
      transcript.dispose();
    }
  },
);
it('buffers live commits before the first page and reloads when presentation revision resets', async () => {
  const { transcript, read, entries } = fixture();
  try {
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 5,
        events: [{ sequence: 1, frame: { type: 'entry_appended', entry: { ...entries[999]!, id: 'e1000' } } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    await transcript.initialize();
    expect(sessionStoreFor(id).state.entries.some((entry) => entry.id === 'e1000')).toBe(true);
    transcript.publish({
      snapshot: {},
      presentation: { revision: 4, events: [], projections: [], dropped: 0 },
    } as unknown as SessionServiceState);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  } finally {
    transcript.dispose();
  }
});

it('recovers stale cursors and surfaces other page errors', async () => {
  const frames: Array<Record<string, unknown>> = [];
  const { transcript: unused, read, entries } = fixture();
  unused.dispose();
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: read },
    (_id, frame) => frames.push(frame),
    BACKGROUND_CONTEXT,
  );
  try {
    await transcript.initialize();
    expect(requestNewerHistory(id)).toBe(false);
    read.mockRejectedValueOnce(new Error('STALE_TRANSCRIPT_CURSOR'));
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    read.mockRejectedValueOnce(new Error('page unavailable'));
    expect(requestOlderHistory(id)).toBe(true);
    // A paging failure lands on its edge, never as a transcript error notice.
    await vi.waitFor(() =>
      expect(historyEdge(id, 'older')).toEqual({
        hasMore: true,
        loading: false,
        error: 'page unavailable',
        offline: false,
      }),
    );
    expect(frames).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(sessionStoreFor(id).state.entries).toHaveLength(entries.slice(900).length);
  } finally {
    transcript.dispose();
  }
});

it('keeps detached history after navigation until an explicit jump', async () => {
  const { transcript, read, entries } = fixture();
  try {
    await transcript.initialize();
    for (let page = 0; page < 6; page++) {
      expect(requestOlderHistory(id)).toBe(true);
      await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe(`e${800 - page * 100}`));
    }
    const priorCount = read.mock.calls.length;
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 3,
        events: [
          {
            sequence: 1,
            frame: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'live' } },
          },
          { sequence: 2, frame: { type: 'entry_appended', entry: { ...entries[999]!, id: 'e1000' } } },
          { sequence: 3, frame: { type: 'navigation_end' } },
        ],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    expect(read).toHaveBeenCalledTimes(priorCount);
    expect(transcript.cursorValidity).toBe('expired_generation');
    expect(requestLatestHistory(id)).toBe(true);
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries.at(-1)?.id).toBe('e999'));
  } finally {
    transcript.dispose();
  }
});

it('reloads after the pre-initialization event buffer overflows and ignores updates after disposal', async () => {
  const { transcript, read, entries } = fixture();
  try {
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 514,
        events: Array.from({ length: 514 }, (_, index) => ({
          sequence: index + 1,
          frame: { type: 'entry_appended', entry: { ...entries[999]!, id: `live-${index}` } },
        })),
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    await transcript.initialize();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  } finally {
    transcript.dispose();
  }
  transcript.publish({
    snapshot: {},
    presentation: { revision: 515, events: [], projections: [], dropped: 0 },
  } as unknown as SessionServiceState);
  expect(read).toHaveBeenCalledTimes(2);
});

it('defers navigation reload while the initial page is loading and drops repeated buffered events', async () => {
  const { transcript, read } = fixture();
  const initial = read.getMockImplementation()!;
  let finish!: (page: TranscriptPage) => void;
  read.mockImplementationOnce(
    () =>
      new Promise<TranscriptPage>((resolve) => {
        finish = resolve;
      }),
  );
  try {
    const loading = transcript.initialize();
    expect(requestOlderHistory(id)).toBe(false);
    const state = {
      snapshot: {},
      presentation: {
        revision: 1,
        events: [{ sequence: 1, frame: { type: 'navigation_end' } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState;
    transcript.publish(state);
    transcript.publish(state);
    finish(await initial({}));
    await loading;
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(sessionStoreFor(id).state.entries.at(-1)?.id).toBe('e999');
  } finally {
    transcript.dispose();
  }
});

it('restores authoritative running and queue state after history reload despite an old settled frame', async () => {
  const { transcript, read } = fixture();
  try {
    await transcript.initialize();
    const lifecycle = {
      revision: 12,
      operation: { id: 'current-turn', kind: 'run', status: 'aborting' },
      paused: true,
      queue: [
        {
          id: 'pending-1',
          text: 'keep me',
          delivery: 'followUp',
          scheduling: 'automatic',
          disposition: 'pending',
        },
      ],
    };
    transcript.publish({
      snapshot: { lifecycle },
      presentation: {
        revision: 1,
        events: [{ sequence: 1, frame: { type: 'agent_settled', runId: 'old-turn' } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    expect(sessionStoreFor(id).state.streaming).toBe(true);
    expect(sessionStoreFor(id).state.lifecycle?.operation?.id).toBe('current-turn');
    expect(sessionStoreFor(id).state.entries.filter((entry) => entry.kind === 'queued')).toMatchObject([
      { id: 'pending-1', text: 'keep me' },
    ]);
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(sessionStoreFor(id).state.streaming).toBe(true);
    expect(sessionStoreFor(id).state.entries.filter((entry) => entry.kind === 'queued')).toMatchObject([
      { id: 'pending-1' },
    ]);
    applySessionFrame(id, {
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { provider: 'openai', id: 'old' }, isStreaming: false },
    });
    expect(sessionStoreFor(id).state.streaming).toBe(true);
  } finally {
    transcript.dispose();
  }
});

it('accepts a fresh server binding even when its lifecycle revision restarts', async () => {
  const previous = fixture();
  try {
    await previous.transcript.initialize();
    previous.transcript.publish({
      snapshot: {
        lifecycle: { revision: 50, operation: { id: 'old', kind: 'run', status: 'open' }, paused: false, queue: [] },
      },
      live: { phase: 'turn', tools: {} },
    } as unknown as SessionServiceState);
    expect(sessionStoreFor(id).state.lifecycle?.operation?.id).toBe('old');
  } finally {
    previous.transcript.dispose();
  }
  const replacement = fixture();
  try {
    await replacement.transcript.initialize();
    replacement.transcript.publish({
      snapshot: { lifecycle: { revision: 1, operation: null, paused: true, queue: [] } },
    } as unknown as SessionServiceState);
    expect(sessionStoreFor(id).state.lifecycle?.operation).toBeNull();
    expect(sessionStoreFor(id).state.lifecycle?.paused).toBe(true);
  } finally {
    replacement.transcript.dispose();
  }
});

// One streamed run as the server sends it: attach frames in the ring, partials in `live`, and the page each commit leaves behind.
const assistant = (content: unknown[]) => ({ role: 'assistant', model: 'm', timestamp: 5, content });
const plan = { type: 'thinking', thinking: 'plan' };
const call = { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } };
const tool = { toolCallId: 'call-1', toolName: 'bash', args: { command: 'ls' } };
const answer = {
  type: 'message',
  id: 'a1',
  seq: 0,
  parentId: null,
  timestamp: 5,
  message: { ...assistant([plan, { type: 'text', text: 'Hello' }, call]), stopReason: 'toolUse' },
};
const output = {
  type: 'message',
  id: 'r1',
  seq: 1,
  parentId: 'a1',
  timestamp: 6,
  message: { role: 'toolResult', ...tool, content: [{ type: 'text', text: 'a\nb' }], isError: false, timestamp: 6 },
};
const idle = { phase: 'turn', tools: {} };
const running = (partialResult?: unknown) => ({
  phase: 'turn',
  tools: { 'call-1': { ...tool, ...(partialResult === undefined ? {} : { partialResult }) } },
});
const RUN: Array<{
  type: string;
  frame?: Record<string, unknown>;
  live?: Record<string, unknown>;
  committed?: unknown[];
}> = [
  { type: 'agent_start', frame: { type: 'agent_start' }, live: idle },
  {
    type: 'message_start',
    frame: { type: 'message_start', message: assistant([]) },
    live: { ...idle, message: assistant([]) },
  },
  { type: 'message_update', live: { ...idle, message: assistant([plan]) } },
  { type: 'message_update', live: { ...idle, message: assistant([plan, { type: 'text', text: 'Hel' }]) } },
  // `live` carries only the parts a client renders, so the tool call is not in it.
  { type: 'message_update', live: { ...idle, message: assistant([plan, { type: 'text', text: 'Hello' }]) } },
  { type: 'message_end', frame: { type: 'message_end', message: answer.message }, live: idle, committed: [answer] },
  { type: 'tool_execution_start', frame: { type: 'tool_execution_start', ...tool }, live: running() },
  { type: 'tool_execution_update', live: running({ content: [{ type: 'text', text: 'a' }] }) },
  {
    type: 'tool_execution_update',
    live: running({ content: [{ type: 'text', text: 'a\nb' }], details: { lines: 2 } }),
  },
  {
    type: 'tool_execution_end',
    frame: {
      type: 'tool_execution_end',
      ...tool,
      result: { content: [{ type: 'text', text: 'a\nb' }] },
      isError: false,
    },
    live: idle,
  },
  {
    type: 'message_end',
    frame: { type: 'message_end', message: output.message },
    live: idle,
    committed: [answer, output],
  },
  { type: 'agent_settled', frame: { type: 'agent_settled' } },
];

function rendered() {
  const { entries, activeTools, streaming, settled, liveCost } = sessionStoreFor(id).state;
  return {
    // Ids are bookkeeping; a replayed draft never carried a model or timestamp.
    entries: entries.map((entry) => {
      const {
        id: _id,
        model: _model,
        timestamp: _timestamp,
        sourceEntryId: _sourceEntryId,
        sourceEntryIds: _sourceEntryIds,
        turnId: _turnId,
        ...shown
      } = entry as unknown as Record<string, unknown>;
      return shown;
    }),
    activeTools: activeTools.map((entry) => entry.toolCallId),
    streaming,
    settled,
    liveCost,
  };
}

function pageOf(entries: unknown[]): TranscriptPage {
  return {
    entries,
    context: [],
    generation: 0,
    revision: 0,
    startCursor: null,
    endCursor: null,
    olderCursor: null,
    newerCursor: null,
  } as unknown as TranscriptPage;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

it('shows only compaction progress before the resumed answer and restores older recovered transcripts', async () => {
  const rejected = {
    ...answer,
    id: 'overflow',
    turnId: 'run',
    message: {
      ...assistant([]),
      stopReason: 'error',
      errorMessage: 'Antigravity prompt is too long. Run /compact. Bearer secret-fixture',
    },
  };
  const resumed = {
    ...answer,
    turnId: 'run',
    seq: 1,
    message: {
      ...assistant([{ type: 'text', text: 'done' }]),
      stopReason: 'stop',
      timestamp: 6,
    },
  };
  const attach = (entries: unknown[]) =>
    createPagedTranscript(
      id,
      { readTranscriptPage: async () => pageOf(entries) },
      (key, frame, replay) => applySessionFrame(key, frame, { replay }),
      BACKGROUND_CONTEXT,
    );
  const live = attach([]);
  try {
    await live.initialize();
    live.publish({
      snapshot: {},
      live: { phase: 'compaction', tools: {} },
      presentation: {
        revision: 1,
        projections: [],
        dropped: 0,
        events: [{ sequence: 1, frame: { type: 'agent_start' } }],
      },
    } as unknown as SessionServiceState);
    expect(sessionStoreFor(id).state).toMatchObject({ compacting: true, entries: [] });
    live.publish({
      snapshot: {},
      live: idle,
      presentation: {
        revision: 3,
        projections: [],
        dropped: 0,
        events: [
          { sequence: 2, frame: { type: 'entry_appended', entry: resumed } },
          { sequence: 3, frame: { type: 'message_end', entryId: resumed.id, message: resumed.message } },
        ],
      },
    } as unknown as SessionServiceState);
    expect(sessionStoreFor(id).state.compacting).toBe(false);
    expect(rendered().entries).toEqual([expect.objectContaining({ text: 'done', streaming: false })]);
  } finally {
    live.dispose();
    dropSessionStore(id);
  }
  const restored = attach([rejected, resumed]);
  try {
    await restored.initialize();
    expect(rendered().entries).toEqual([expect.objectContaining({ text: 'done', streaming: false })]);
  } finally {
    restored.dispose();
  }
});

// The rendered transcript for the run above. The golden predates `live`: the ring-only stream produced it.
it('renders a streamed run and a mid-run attach to the recorded golden', async () => {
  const views: Record<string, unknown> = {};
  let committed: unknown[] = [];
  const streamed = createPagedTranscript(
    id,
    { readTranscriptPage: vi.fn(async () => pageOf(committed)) },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    await streamed.initialize();
    let sequence = 0;
    for (const [index, step] of RUN.entries()) {
      committed = step.committed ?? committed;
      if (step.frame) sequence += 1;
      streamed.publish({
        snapshot: {},
        ...(step.live ? { live: step.live } : {}),
        presentation: {
          revision: sequence,
          events: step.frame ? [{ sequence, frame: step.frame }] : [],
          projections: [],
          dropped: 0,
        },
      } as unknown as SessionServiceState);
      await settle();
      views[`${index + 1} ${step.type}`] = rendered();
    }
  } finally {
    streamed.dispose();
  }
  const attaches = {
    'attach while streaming text': {
      page: pageOf([]),
      live: { ...idle, message: assistant([plan, { type: 'text', text: 'Hel' }]) },
    },
    'attach while a tool runs': {
      page: pageOf([answer]),
      live: running({ content: [{ type: 'text', text: 'a\nb' }] }),
    },
  };
  for (const [name, { page, live }] of Object.entries(attaches)) {
    dropSessionStore(id);
    const attached = createPagedTranscript(
      id,
      { readTranscriptPage: vi.fn(async () => page) },
      (key, frame, replay) => applySessionFrame(key, frame, { replay }),
      BACKGROUND_CONTEXT,
    );
    try {
      attached.publish({ snapshot: {}, live } as unknown as SessionServiceState);
      await attached.initialize();
      views[name] = rendered();
    } finally {
      attached.dispose();
    }
  }
  await expect(JSON.stringify(views, null, 2)).toMatchFileSnapshot('./__golden__/liveTranscript.snap');
});

it('stops reporting mode facts once no stream feeds the session, and restores them on refocus', async () => {
  const authorOn = pageOf([
    {
      type: 'custom',
      id: 'modes',
      customType: MODE_ENTRY_TYPE,
      data: {
        version: 1,
        revision: 1,
        modes: [
          {
            id: 'author',
            label: 'Author',
            description: '',
            order: 0,
            activation: 'active',
            condition: 'ready',
            actions: [],
          },
        ],
      },
    },
  ]);
  const stream = () =>
    createPagedTranscript(
      id,
      { readTranscriptPage: vi.fn(async () => authorOn) },
      (key, frame, replay) => applySessionFrame(key, frame, { replay }),
      BACKGROUND_CONTEXT,
    );
  const listener = vi.fn();
  const focused = stream();
  await focused.initialize();
  const release = sessionModes.subscribe(id, listener);
  try {
    expect(sessionModes.active(id)).toContain('author');

    // Focus moves away, so a later Author toggle can no longer reach this store.
    focused.dispose();
    expect(listener).toHaveBeenCalled();
    expect(sessionModes.active(id)).toEqual([]);

    listener.mockClear();
    const refocused = stream();
    try {
      await refocused.initialize();
      expect(listener).toHaveBeenCalled();
      expect(sessionModes.active(id)).toContain('author');
    } finally {
      refocused.dispose();
    }
  } finally {
    release();
  }
});

it('refreshes selection on reconnect but not older or newer paging', async () => {
  const { transcript, read } = fixture();
  const fetch = vi.spyOn(browserTransport, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
  const connected = vi.spyOn(protocolCommands, 'hasSessionProtocol').mockReturnValue(false);
  try {
    await transcript.initialize();
    expect(fetch).not.toHaveBeenCalled();
    connected.mockReturnValue(true);
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    for (let index = 0; index < 5; index++) {
      expect(requestOlderHistory(id)).toBe(true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(index + 3));
    }
    expect(requestNewerHistory(id)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(8));
    expect(fetch).not.toHaveBeenCalled();
    await transcript.initialize();
    expect(fetch).toHaveBeenCalledTimes(5);
  } finally {
    transcript.dispose();
    vi.restoreAllMocks();
  }
});

it.each(['refresh', 'first-page', 'running-attach', 'older-page', 'history'] as const)(
  'preserves live completion tabs without reopening history (%s)',
  async (mode) => {
    const open = vi.fn();
    const tabs = createToolCompletionTabs(open);
    installSessionWebPlugins(id, [
      defineWebPlugin({
        id: 'author-completion',
        toolRenderers: [
          {
            tools: ['open_authoring_file'],
            message: () => null,
            completionTab: () => ({ id: 'author:review.png', label: 'review.png', panel: () => null }),
          },
        ],
      }),
    ]);
    const start = {
      type: 'tool_execution_start',
      toolCallId: 'author-open',
      toolName: 'open_authoring_file',
      args: { path: 'review.png' },
    };
    const end = {
      type: 'tool_execution_end',
      toolCallId: 'author-open',
      result: { content: [], details: { path: 'review.png' } },
    };
    let finish!: (page: TranscriptPage) => void;
    const read = vi.fn(
      () =>
        new Promise<TranscriptPage>((resolve) => {
          finish = resolve;
        }),
    );
    const transcript = createPagedTranscript(
      id,
      { readTranscriptPage: read },
      (key, frame, replay) => applySessionFrame(key, frame, { replay }),
      BACKGROUND_CONTEXT,
      undefined,
      (key, frame, replay) => tabs.apply(key, frame, replay),
      // About four one-entry pages, so the fifth older page evicts the newest end as five pages once did.
      { byteBudget: 500 },
    );
    const publish = (
      revision: number,
      events: Array<{ sequence: number; frame: Record<string, unknown> }>,
      tools = {},
    ) =>
      transcript.publish({
        snapshot: {},
        live: { phase: 'turn', tools },
        presentation: { revision, events, projections: [], dropped: 0 },
      } as unknown as SessionServiceState);
    try {
      if (mode === 'history')
        publish(2, [
          { sequence: 1, frame: start },
          { sequence: 2, frame: end },
        ]);
      else if (mode === 'running-attach') publish(1, [{ sequence: 1, frame: start }], { 'author-open': start });
      else publish(0, []);
      const initial = transcript.initialize();
      let offset = 0;
      if (mode === 'older-page') {
        finish({ ...pageOf([]), olderCursor: 'older', endCursor: 'latest' });
        await initial;
        for (let index = 0; index < 5; index++) {
          expect(requestOlderHistory(id)).toBe(true);
          finish({
            ...pageOf([
              {
                type: 'message',
                id: `old-${index}`,
                parentId: null,
                timestamp: index,
                message: { role: 'user', content: `old ${index}`, timestamp: index },
              },
            ]),
            olderCursor: 'older',
            newerCursor: 'newer',
            endCursor: String(index),
          });
          await settle();
        }
        expect(sessionStoreFor(id).state.hasNewerHistory).toBe(true);
      }
      if (mode === 'refresh') {
        finish(pageOf([]));
        await initial;
        publish(1, [{ sequence: 1, frame: { type: 'message_end', message: assistant([]) } }]);
        offset = 1;
      }
      if (mode !== 'history') {
        if (mode !== 'running-attach') publish(offset + 1, [{ sequence: offset + 1, frame: start }]);
        publish(offset + 2, [{ sequence: offset + 2, frame: end }]);
      }
      // Repeated snapshots must not repeat the completion effect.
      if (mode !== 'history') publish(offset + 2, [{ sequence: offset + 2, frame: end }]);
      finish({ ...pageOf([]), revision: mode === 'history' ? 2 : offset + 2 });
      await initial;
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(mode === 'history' ? 0 : 1));
      if (mode !== 'history')
        expect(open).toHaveBeenCalledWith(id, expect.objectContaining({ id: 'author:review.png' }));
    } finally {
      transcript.dispose();
      tabs.dispose();
      resetWebPlugins();
    }
  },
);

it('publishes a 100-entry rebuild once with the same final state', async () => {
  const { transcript } = fixture();
  const store = sessionStoreFor(id);
  const published = vi.fn();
  const subscription = store.subscribe(published);
  try {
    await transcript.initialize();
    expect(store.state.entries).toHaveLength(100);
    expect(published).toHaveBeenCalledTimes(1);
    const before = structuredClone(store.state);
    published.mockClear();
    await transcript.initialize();
    expect(published).toHaveBeenCalledTimes(1);
    expect(store.state).toEqual(before);
  } finally {
    subscription.unsubscribe();
    transcript.dispose();
  }
});
it('publishes authoritative older-history ready, loading, exhausted, and retryable error states', async () => {
  expect(hasOlderHistory(id)).toBe(false);
  expect(isLoadingOlderHistory(id)).toBe(false);

  let resolvePage!: (page: TranscriptPage) => void;
  let rejectPage!: (error: Error) => void;
  const read = vi.fn(
    () =>
      new Promise<TranscriptPage>((resolve, reject) => {
        resolvePage = resolve;
        rejectPage = reject;
      }),
  );
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: read },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    const init = transcript.initialize();
    resolvePage({
      ...pageOf([
        {
          type: 'message',
          id: 'e2',
          parentId: 'e1',
          timestamp: 2,
          message: { role: 'user', content: 'second', timestamp: 2 },
        },
      ]),
      startCursor: '2',
      endCursor: '2',
      olderCursor: '2',
      newerCursor: null,
    });
    await init;
    expect(hasOlderHistory(id)).toBe(true);
    expect(isLoadingOlderHistory(id)).toBe(false);

    // Failed older read clears loading but keeps olderCursor retryable.
    expect(requestOlderHistory(id)).toBe(true);
    expect(isLoadingOlderHistory(id)).toBe(true);
    rejectPage(new Error('temporary read failure'));
    await vi.waitFor(() => expect(isLoadingOlderHistory(id)).toBe(false));
    expect(hasOlderHistory(id)).toBe(true);

    // Empty older page exhausts olderCursor without evicting the current page.
    expect(requestOlderHistory(id)).toBe(true);
    resolvePage({
      ...pageOf([]),
      olderCursor: 'still-claiming-older',
      newerCursor: '2',
    });
    await vi.waitFor(() => expect(isLoadingOlderHistory(id)).toBe(false));
    expect(hasOlderHistory(id)).toBe(false);
    expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['e2']);
    expect(requestOlderHistory(id)).toBe(false);
  } finally {
    transcript.dispose();
  }
  expect(hasOlderHistory(id)).toBe(false);

  // Legacy seeded history cursor still reports hasMore=true when explicitly seeded.
  seedHistoryCursor(id, 'legacy-cursor');
  expect(hasOlderHistory(id)).toBe(true);
});

it('ignores live message_end while viewing older pages instead of snapping back to latest', async () => {
  const { transcript, read } = fixture();
  try {
    await transcript.initialize();
    for (let i = 0; i < 5; i++) {
      expect(requestOlderHistory(id)).toBe(true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(i + 2));
    }
    expect(sessionStoreFor(id).state.hasNewerHistory).toBe(true);
    const readsBefore = read.mock.calls.length;
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 1,
        events: [
          {
            sequence: 1,
            frame: {
              type: 'message_end',
              entryId: 'unpaged-live-msg',
              message: { role: 'assistant', content: [{ type: 'text', text: 'live reply' }], timestamp: 9999 },
            },
          },
        ],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(read).toHaveBeenCalledTimes(readsBefore);
    expect(sessionStoreFor(id).state.hasNewerHistory).toBe(true);
  } finally {
    transcript.dispose();
  }
});

it('preserves the exact rollover boundary entry when paging back after live byte-budget eviction', async () => {
  const committed: TranscriptPage['entries'] = Array.from({ length: 100 }, (_, seq) => fixtureEntry(seq));
  const read = vi.fn(async (request: TranscriptPageRequest): Promise<TranscriptPage> => {
    const position = request.cursor === undefined ? committed.length : Number(request.cursor);
    const start = request.direction === 'newer' ? position + 1 : Math.max(0, position - (request.limit ?? 100));
    const end = Math.min(start + 100, committed.length);
    return {
      entries: committed.slice(start, end),
      context: [],
      generation: 0,
      revision: 0,
      startCursor: String(start),
      endCursor: String(end - 1),
      olderCursor: start > 0 ? String(start) : null,
      newerCursor: end < committed.length ? String(end - 1) : null,
    };
  });
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: read },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
    undefined,
    undefined,
    // Holds e100..e549 exactly, so the sixth live page evicts the first.
    { byteBudget: fixtureBytes(100, 550) },
  );
  try {
    await transcript.initialize();
    const events: Array<{ sequence: number; frame: Record<string, unknown> }> = [];
    for (let seq = 100; seq < 550; seq++) {
      const entry = {
        type: 'message',
        id: `e${seq}`,
        seq,
        parentId: `e${seq - 1}`,
        timestamp: seq,
        message: { role: 'user', content: `message ${seq}`, timestamp: seq },
      };
      committed.push(entry);
      events.push({
        sequence: seq - 99,
        frame: { type: 'entry_appended', entry, transcriptCursor: String(seq) },
      });
    }
    transcript.publish({
      snapshot: {},
      presentation: { revision: events.length, events, projections: [], dropped: 0 },
    } as unknown as SessionServiceState);

    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    // Page 0 started at seq 100 after byte-budget eviction, so older request must pass cursor '100'
    // and return entries 0..99 (including boundary entry e99).
    expect(read.mock.calls[1]?.[0]).toEqual({ cursor: '100', direction: 'older' });
    const ids = sessionStoreFor(id).state.entries.map((entry) => entry.id);
    expect(ids).toContain('e99');
    expect(ids).toContain('e100');
  } finally {
    transcript.dispose();
  }
});

it('normalizes grouped pages, merges continuation seams, and falls back only on not_found', async () => {
  const pageLatest: GroupedTranscriptPage = {
    items: [
      {
        kind: 'activity',
        id: '3',
        records: [
          {
            type: 'message',
            id: '3',
            seq: 3,
            timestamp: 3,
            message: {
              role: 'toolResult',
              toolCallId: 'c1',
              toolName: 'read',
              content: [{ type: 'text', text: 'file contents' }],
              isError: false,
              timestamp: 3,
            },
          },
        ],
        calls: [{ toolCallId: 'c1', resultEntryId: '3' }],
        continuesOlder: true,
        continuesNewer: false,
      },
      {
        kind: 'entry',
        entry: {
          type: 'message',
          id: '4',
          seq: 4,
          timestamp: 4,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], timestamp: 4 },
        },
      },
    ],
    context: [],
    startCursor: '3',
    endCursor: '4',
    olderCursor: '3',
    newerCursor: null,
    generation: 0,
    revision: 4,
  };
  const pageOlder: GroupedTranscriptPage = {
    items: [
      {
        kind: 'activity',
        id: '2',
        records: [
          {
            type: 'message',
            id: '2',
            seq: 2,
            timestamp: 2,
            message: {
              role: 'assistant',
              content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }],
              timestamp: 2,
            },
          },
        ],
        calls: [{ toolCallId: 'c1', callEntryId: '2' }],
        continuesOlder: false,
        continuesNewer: true,
      },
    ],
    context: [],
    startCursor: '2',
    endCursor: '2',
    olderCursor: null,
    newerCursor: '2',
    generation: 0,
    revision: 4,
  };
  const readGrouped = vi.fn(async (req: TranscriptPageRequest) => (req.cursor === '3' ? pageOlder : pageLatest));
  const readFlat = vi.fn();
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: readFlat, readGroupedTranscriptPage: readGrouped },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    await transcript.initialize();
    expect(readFlat).not.toHaveBeenCalled();
    // Orphan toolResult is visible immediately as result-only ToolEntry with running: false.
    const before = sessionStoreFor(id).state.entries;
    const orphanTool = before.find((entry) => entry.kind === 'tool');
    expect(orphanTool).toMatchObject({
      kind: 'tool',
      id: 'tool:c1',
      toolCallId: 'c1',
      name: 'read',
      output: 'file contents',
      running: false,
      activityGroupId: '3',
    });
    const doneBefore = before.find((entry) => entry.id === '4');

    // Loading the older page merges the seam into canonical activityGroupId '2' and hydrates args in place.
    // Also verify single store publication and unchanged object identity for unaffected entry '4'.
    let publications = 0;
    const sub = sessionStoreFor(id).subscribe(() => {
      publications += 1;
    });
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(readGrouped).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(publications).toBe(1));
    await settle();
    sub.unsubscribe();
    expect(publications).toBe(1);

    const after = sessionStoreFor(id).state.entries;
    const hydratedTool = after.find((entry) => entry.kind === 'tool');
    expect(hydratedTool).toMatchObject({
      kind: 'tool',
      id: 'tool:c1',
      toolCallId: 'c1',
      name: 'read',
      args: { path: 'a.ts' },
      output: 'file contents',
      running: false,
      activityGroupId: '2',
    });
    expect(after.find((entry) => entry.id === '4')).toBe(doneBefore);
  } finally {
    transcript.dispose();
  }
});

it.each([
  ['latest', 'single page'],
  ['older', 'hidden-record seam'],
  ['newer', 'hidden-record seam'],
  ['older', 'byte-budget seam'],
  ['newer', 'byte-budget seam'],
] as const)(
  'preserves ordered tools and turn membership through the %s read (%s) and overlapping live appends',
  async (direction, seam) => {
    const message = (seq: number, turnId: string, body: Record<string, JsonValue>) => ({
      type: 'message',
      id: String(seq),
      seq,
      timestamp: seq,
      turnId,
      message: { timestamp: seq, ...body },
    });
    const custom = (seq: number, customType: string, data: JsonValue) => ({
      type: 'custom',
      id: String(seq),
      seq,
      timestamp: seq,
      customType,
      data,
    });
    const call = (seq: number, id: string, turnId = 'run-1') =>
      message(seq, turnId, {
        role: 'assistant',
        content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `${id}.ts` } }],
      });
    const result = (seq: number, toolCallId: string, turnId = 'run-1') =>
      message(seq, turnId, {
        role: 'toolResult',
        toolCallId,
        toolName: 'read',
        content: [{ type: 'text', text: `output ${toolCallId}` }],
        isError: false,
      });
    const standalone = (entry: JsonValue): GroupedTranscriptItem => ({ kind: 'entry', entry });
    const activity = (
      toolCallId: string,
      start: ReturnType<typeof call> | undefined,
      end: ReturnType<typeof result> | undefined,
    ): GroupedTranscriptItem => ({
      kind: 'activity',
      id: (start ?? end)!.id,
      records: start && end ? [start, end] : [(start ?? end)!],
      calls: [{ toolCallId, ...(start ? { callEntryId: start.id } : {}), ...(end ? { resultEntryId: end.id } : {}) }],
      continuesOlder: start === undefined,
      continuesNewer: end === undefined,
    });
    const callC = call(8, 'c');
    const resultC = result(9, 'c');
    const resultD = result(15, 'd', 'run-2');
    const prefix = [
      standalone(message(1, 'run-1', { role: 'user', content: 'Inspect' })),
      activity('a', call(2, 'a'), result(3, 'a')),
      standalone(message(4, 'run-1', { role: 'system', content: 'Refreshed instructions' })),
      activity('b', call(5, 'b'), result(6, 'b')),
      standalone(custom(7, 'po-vibe-lint/state', { status: 'ready' })),
    ];
    const suffix = [
      standalone(message(10, 'run-1', { role: 'assistant', content: [{ type: 'text', text: 'Found it.' }] })),
      standalone(
        custom(11, PO_NOTIFICATION_ENTRY_TYPE, {
          version: 1,
          level: 'error',
          title: 'Check',
          subtitle: '',
          body: 'Check failed',
        }),
      ),
      standalone(
        custom(12, 'po.agent-settled', { runId: 'run-1', entryIds: ['1', '2', '3', '5', '6', '8', '9', '10'] }),
      ),
      standalone(message(13, 'run-2', { role: 'user', content: 'Check again' })),
      activity('d', call(14, 'd', 'run-2'), resultD),
    ];
    const page = (
      items: GroupedTranscriptItem[],
      startCursor: string,
      endCursor: string,
      olderCursor: string | null,
      newerCursor: string | null,
    ): GroupedTranscriptPage => ({
      items,
      context: [],
      startCursor,
      endCursor,
      olderCursor,
      newerCursor,
      generation: 0,
      revision: 15,
    });
    // The server's byte-budget test covers the actual 8 MiB cutoff. At the client boundary,
    // represent that split with the two wire fragments, which have different transport IDs.
    const split = seam === 'byte-budget seam';
    const batchC = activity('c', callC, resultC);
    const left = split
      ? page([...prefix, activity('c', callC, undefined)], '1', '8', null, '8')
      : page(prefix, '1', '7', null, '7');
    const right = split
      ? page([activity('c', undefined, resultC), ...suffix], '9', '15', '9', null)
      : page([batchC, ...suffix], '8', '15', '8', null);
    const readGrouped = vi.fn(async (request: TranscriptPageRequest) => {
      if (request.direction === 'older' && request.cursor === right.olderCursor) return left;
      if (request.direction === 'newer' && request.cursor === left.newerCursor) return right;
      if (request.cursor !== undefined) throw new Error(`Unexpected transcript cursor: ${request.cursor}`);
      if (direction === 'older') return right;
      if (direction === 'newer') return left;
      return page([...prefix, batchC, ...suffix], '1', '15', null, null);
    });
    const readFlat = vi.fn();
    const transcript = createPagedTranscript(
      id,
      { readTranscriptPage: readFlat, readGroupedTranscriptPage: readGrouped },
      (key, frame, replay) => applySessionFrame(key, frame, { replay }),
      BACKGROUND_CONTEXT,
    );
    const tool = (
      id: string,
      callEntry: string,
      resultEntry: string,
      activityGroupId: string | undefined,
      turnId = 'run-1',
    ) => ({
      kind: 'tool',
      id: `tool:${id}`,
      toolCallId: id,
      sourceEntryId: callEntry,
      sourceEntryIds: [resultEntry],
      ...(activityGroupId === undefined ? {} : { activityGroupId }),
      turnId,
      args: { path: `${id}.ts` },
      output: `output ${id}`,
      running: false,
    });
    const expected = [
      { kind: 'user', id: '1', turnId: 'run-1', text: 'Inspect' },
      tool('a', '2', '3', '2'),
      tool('b', '5', '6', '5'),
      tool('c', '8', '9', '8'),
      { kind: 'assistant', id: '10', turnId: 'run-1', text: 'Found it.' },
      { kind: 'notice', id: '11', tone: 'error', text: 'Check failed' },
      { kind: 'settled', id: 'settled:run-1', turnId: 'run-1', entryIds: ['1', '2', '3', '5', '6', '8', '9', '10'] },
      { kind: 'user', id: '13', turnId: 'run-2', text: 'Check again' },
      tool('d', '14', '15', '14', 'run-2'),
    ];
    const entries = () => sessionStoreFor(id).state.entries;
    try {
      await transcript.initialize();
      if (direction === 'older') {
        expect(entries()[0]).toMatchObject({
          id: 'tool:c',
          activityGroupId: split ? '9' : '8',
          turnId: 'run-1',
          sourceEntryIds: ['9'],
        });
        expect(requestOlderHistory(id)).toBe(true);
      } else if (direction === 'newer') {
        if (split) {
          expect(entries().at(-1)).toMatchObject({ id: 'tool:c', activityGroupId: '8', turnId: 'run-1', result: null });
        } else {
          expect(entries().at(-1)).toMatchObject(tool('b', '5', '6', '5'));
        }
        expect(requestNewerHistory(id)).toBe(true);
      }
      await vi.waitFor(() => expect(entries()).toMatchObject(expected));

      const appended = [
        resultD,
        call(16, 'e', 'run-2'),
        result(17, 'e', 'run-2'),
        custom(18, 'po.agent-settled', { runId: 'run-2', entryIds: ['13', '14', '15', '16', '17'] }),
      ];
      transcript.publish({
        snapshot: { id } as never,
        presentation: {
          revision: 19,
          dropped: 0,
          projections: [],
          events: appended.map((entry, index) => ({
            sequence: 16 + index,
            frame: { type: 'entry_appended', entry, transcriptCursor: entry.id },
          })),
        },
      });
      // A live call-only record joins the run still open at the tail, as the server groups it.
      expect(entries()).toMatchObject([
        ...expected,
        tool('e', '16', '17', '14', 'run-2'),
        {
          kind: 'settled',
          id: 'settled:run-2',
          turnId: 'run-2',
          entryIds: ['13', '14', '15', '16', '17'],
        },
      ]);
      expect(readGrouped).toHaveBeenCalledTimes(direction === 'latest' ? 1 : 2);
      expect(readFlat).not.toHaveBeenCalled();
    } finally {
      transcript.dispose();
    }
  },
);

it('falls back to flat readTranscriptPage only on not_found, never on forbidden or unavailable', async () => {
  const flatPage: TranscriptPage = {
    entries: [
      {
        type: 'message',
        id: 'e1',
        seq: 1,
        timestamp: 1,
        message: { role: 'user', content: 'hello', timestamp: 1 },
      },
    ],
    context: [],
    startCursor: '1',
    endCursor: '1',
    olderCursor: null,
    newerCursor: null,
    generation: 0,
    revision: 1,
  };
  const readFlat = vi.fn(async () => flatPage);
  const readGroupedNotFound = vi.fn(async () => {
    throw new PoProtocolError({ code: 'not_found', message: 'po.session.transcript is not served.' });
  });
  const t1 = createPagedTranscript(
    id,
    { readTranscriptPage: readFlat, readGroupedTranscriptPage: readGroupedNotFound },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    await t1.initialize();
    expect(readGroupedNotFound).toHaveBeenCalledTimes(1);
    expect(readFlat).toHaveBeenCalledTimes(1);
    expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['e1']);
  } finally {
    t1.dispose();
  }

  // Forbidden must NOT fall back to flat readTranscriptPage.
  readFlat.mockClear();
  const readGroupedForbidden = vi.fn(async () => {
    throw new PoProtocolError({ code: 'forbidden', message: 'Denied' });
  });
  const t2 = createPagedTranscript(
    id,
    { readTranscriptPage: readFlat, readGroupedTranscriptPage: readGroupedForbidden },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    await expect(t2.initialize()).rejects.toThrow('Denied');
    expect(readFlat).not.toHaveBeenCalled();
  } finally {
    t2.dispose();
  }
});

it('stitches latest page on same-generation reconnect without dropping older loaded pages, and resets on generation change', async () => {
  const makeEntry = (entryId: string, seq: number) => ({
    type: 'message',
    id: entryId,
    seq,
    timestamp: seq,
    message: { role: 'user', content: `msg-${entryId}`, timestamp: seq },
  });
  const olderPage: TranscriptPage = {
    entries: [makeEntry('e1', 1), makeEntry('e2', 2)],
    context: [],
    startCursor: '1',
    endCursor: '2',
    olderCursor: null,
    newerCursor: '2',
    generation: 1,
    revision: 4,
  };
  const initialLatest: TranscriptPage = {
    entries: [makeEntry('e3', 3), makeEntry('e4', 4)],
    context: [],
    startCursor: '3',
    endCursor: '4',
    olderCursor: '3',
    newerCursor: null,
    generation: 1,
    revision: 4,
  };
  const stitchedLatest: TranscriptPage = {
    entries: [makeEntry('e4', 4), makeEntry('e5', 5)],
    context: [],
    startCursor: '4',
    endCursor: '5',
    olderCursor: '4',
    newerCursor: null,
    generation: 1,
    revision: 10,
  };
  const nextGenerationLatest: TranscriptPage = {
    entries: [makeEntry('g2-1', 1)],
    context: [],
    startCursor: '1',
    endCursor: '1',
    olderCursor: null,
    newerCursor: null,
    generation: 2,
    revision: 1,
  };

  let latestCalls = 0;
  const readTranscriptPage = vi.fn(async (args: { cursor?: string; direction?: string }) => {
    if (args.direction === 'older') return olderPage;
    latestCalls++;
    if (latestCalls === 1) return initialLatest;
    if (latestCalls === 2) return stitchedLatest;
    return nextGenerationLatest;
  });

  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    await transcript.initialize();
    expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['e3', 'e4']);

    // Load older page so window has [e1, e2] + [e3, e4].
    const loadedOlder = requestOlderHistory(id);
    expect(loadedOlder).toBe(true);
    await vi.waitFor(() =>
      expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['e1', 'e2', 'e3', 'e4']),
    );

    // Trigger same-generation gap reload via sequence jump: stitches e4..e5 without dropping e1..e3.
    transcript.publish({
      snapshot: { id } as never,
      presentation: {
        revision: 10,
        dropped: 0,
        projections: [],
        events: [{ sequence: 10, frame: { type: 'agent_settled' } }],
      },
    });
    await vi.waitFor(() =>
      expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']),
    );

    // Trigger generation change via revision drop: resets cleanly to new generation.
    transcript.publish({
      snapshot: { id } as never,
      presentation: {
        revision: 1,
        dropped: 0,
        projections: [],
        events: [],
      },
    });
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['g2-1']));
  } finally {
    transcript.dispose();
  }
});

// Step A3: turn-aligned item pages, cut runs, chunk-key fields, byte budgets and structured edges.
const userRecord = (entryId: string, text: string) => ({
  type: 'message',
  id: entryId,
  message: { role: 'user', content: text, timestamp: Number(entryId) },
});
const callRecord = (entryId: string, callIds: string[], prose?: string) => ({
  type: 'message',
  id: entryId,
  message: {
    role: 'assistant',
    content: [
      ...(prose === undefined ? [] : [{ type: 'text', text: prose }]),
      ...callIds.map((callId) => ({
        type: 'toolCall',
        id: callId,
        name: 'bash',
        arguments: { command: callId },
      })),
    ],
    timestamp: Number(entryId),
  },
});
const resultRecord = (entryId: string, callId: string, output = 'ok') => ({
  type: 'message',
  id: entryId,
  message: {
    role: 'toolResult',
    toolCallId: callId,
    toolName: 'bash',
    content: [{ type: 'text', text: output }],
    isError: false,
    timestamp: Number(entryId),
  },
});
const itemsPage = (items: HistoryItem[], extra: Partial<TranscriptItemsPage> = {}): TranscriptItemsPage => ({
  items,
  turnAligned: true,
  context: [],
  startCursor: 'start',
  endCursor: 'end',
  olderCursor: null,
  newerCursor: null,
  generation: 0,
  revision: 0,
  ...extra,
});
const liveCursor = (seq: number) =>
  btoa(JSON.stringify([id, 'main', 0, seq]))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
const pagedState = () => historyStore.state[id];
const unsupported = (code = 'unsupported') => new PoProtocolError({ code, message: 'not here' });

it('falls back from item pages to grouped pages to flat pages, once each, only on unsupported answers', async () => {
  const flatPage = { ...pageOf([userRecord('1', 'hello')]), newerCursor: null };
  const readTranscriptItems = vi.fn(async () => {
    throw unsupported();
  });
  const readGroupedTranscriptPage = vi.fn(async () => {
    throw unsupported('not_found');
  });
  const readTranscriptPage = vi.fn(async () => flatPage);
  const reader = { readTranscriptPage, readGroupedTranscriptPage, readTranscriptItems };
  let logical = 0;
  const measures = () => ({
    logical,
    physical:
      readTranscriptItems.mock.calls.length +
      readGroupedTranscriptPage.mock.calls.length +
      readTranscriptPage.mock.calls.length,
  });
  const transcript = createPagedTranscript(
    id,
    reader,
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
    (event) => {
      if (event.name === 'web.browser.transcript_page') logical++;
    },
  );
  try {
    await transcript.initialize();
    expect(measures()).toEqual({ logical: 1, physical: 3 });
    expect(sessionStoreFor(id).state.entries.map((entry) => entry.id)).toEqual(['1']);
    expect(requestLatestHistory(id)).toBe(true);
    await vi.waitFor(() => expect(readTranscriptPage).toHaveBeenCalledTimes(2));
    expect(readTranscriptItems).toHaveBeenCalledTimes(1);
    expect(readGroupedTranscriptPage).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(measures()).toEqual({ logical: 2, physical: 4 }));
    // Capabilities belong to the reader generation, not to the retained window.
    transcript.attachReader(reader, { preserveDetached: true });
    await transcript.initialize();
    expect(measures()).toEqual({ logical: 3, physical: 7 });
  } finally {
    transcript.dispose();
  }

  // A real failure is not a missing tier: it never falls through to grouped or flat pages.
  const failing = vi.fn(async () => {
    throw new PoProtocolError({ code: 'forbidden', message: 'no' });
  });
  const grouped = vi.fn();
  const second = createPagedTranscript(
    id,
    {
      readTranscriptPage: vi.fn(),
      readGroupedTranscriptPage: grouped,
      readTranscriptItems: failing,
    },
    () => {},
    BACKGROUND_CONTEXT,
  );
  try {
    await expect(second.initialize()).rejects.toThrow('no');
    expect(grouped).not.toHaveBeenCalled();
  } finally {
    second.dispose();
  }
});

it('normalizes a cut run, hydrates its gap through requestActivityRun, and stamps seq and ordinals on tool cards', async () => {
  const cut: HistoryItem = {
    kind: 'activity',
    id: '11',
    head: [callRecord('11', ['c0'], 'Running Step 1 verification')],
    gap: { groupCursor: 'gap-1', omittedCalls: 2 },
    records: [resultRecord('12', 'c0'), callRecord('17', ['c3']), resultRecord('18', 'c3')],
    calls: [
      { toolCallId: 'c0', callEntryId: '11', resultEntryId: '12', ordinal: 0 },
      { toolCallId: 'c3', callEntryId: '17', resultEntryId: '18', ordinal: 3 },
    ],
    ordinalBase: 'start',
    totals: { calls: 4, failed: 0, names: ['bash'], complete: true },
  };
  let finishRun!: (page: ActivityRunPage) => void;
  const readActivityRun = vi.fn(
    () =>
      new Promise<ActivityRunPage>((resolve) => {
        finishRun = resolve;
      }),
  );
  const transcript = createPagedTranscript(
    id,
    {
      readTranscriptPage: vi.fn(),
      readTranscriptItems: vi.fn(async () => itemsPage([{ kind: 'entry', entry: userRecord('10', 'Verify') }, cut])),
      readActivityRun,
    },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  const ids = () => sessionStoreFor(id).state.entries.map((entry) => entry.id);
  try {
    await transcript.initialize();
    expect(ids()).toEqual(['10', '11', 'tool:c0', 'tool:c3']);
    expect(sessionStoreFor(id).state.entries.find((entry) => entry.id === 'tool:c3')).toMatchObject({
      activityGroupId: '11',
      seq: 17,
      ordinal: 3,
      ordinalBase: 'start',
    });
    expect(pagedState()?.activityRuns?.['11']).toEqual({
      groupCursor: 'gap-1',
      omittedCalls: 2,
      ordinalBase: 'start',
      totals: { calls: 4, failed: 0, names: ['bash'], complete: true },
      loading: false,
      error: null,
    });

    expect(requestActivityRun(id, 'gap-1')).toBe(true);
    expect(requestActivityRun(id, 'gap-1')).toBe(false);
    expect(readActivityRun).toHaveBeenCalledWith({ groupCursor: 'gap-1', direction: 'older' }, BACKGROUND_CONTEXT);
    expect(pagedState()?.activityRuns?.['11']?.loading).toBe(true);
    finishRun({
      records: [callRecord('13', ['c1']), resultRecord('14', 'c1'), callRecord('15', ['c2']), resultRecord('16', 'c2')],
      calls: [
        { toolCallId: 'c1', callEntryId: '13', resultEntryId: '14' },
        { toolCallId: 'c2', callEntryId: '15', resultEntryId: '16' },
      ],
      olderCursor: null,
      newerCursor: null,
    });
    await vi.waitFor(() => expect(ids()).toEqual(['10', '11', 'tool:c0', 'tool:c1', 'tool:c2', 'tool:c3']));
    const tools = sessionStoreFor(id).state.entries.filter((entry) => entry.kind === 'tool');
    expect(tools.map((entry) => [entry.activityGroupId, entry.ordinal, entry.seq])).toEqual([
      ['11', 0, 11],
      ['11', 1, 13],
      ['11', 2, 15],
      ['11', 3, 17],
    ]);
    // The closed gap leaves only the run totals behind; no prompt or prose was duplicated.
    expect(pagedState()?.activityRuns?.['11']).toMatchObject({
      groupCursor: null,
      omittedCalls: 0,
    });
    expect(ids().filter((entryId) => entryId === '10' || entryId === '11')).toEqual(['10', '11']);

    // A live call joins the open run with the next ordinal and the seq its cursor names.
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 1,
        events: [
          {
            sequence: 1,
            frame: {
              type: 'entry_appended',
              entry: callRecord('19', ['c4']),
              transcriptCursor: liveCursor(19),
            },
          },
          {
            sequence: 2,
            frame: {
              type: 'entry_appended',
              entry: resultRecord('20', 'c4'),
              transcriptCursor: liveCursor(20),
            },
          },
        ],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    expect(sessionStoreFor(id).state.entries.find((entry) => entry.id === 'tool:c4')).toMatchObject({
      activityGroupId: '11',
      seq: 19,
      ordinal: 4,
      ordinalBase: 'start',
    });
  } finally {
    transcript.dispose();
  }
});

it('reports an activity run a reader cannot load as a retryable error', async () => {
  const transcript = createPagedTranscript(
    id,
    {
      readTranscriptPage: vi.fn(),
      readTranscriptItems: vi.fn(async () =>
        itemsPage([
          {
            kind: 'activity',
            id: '5',
            head: [callRecord('5', ['a'], 'Working')],
            gap: { groupCursor: 'gap-x', omittedCalls: 3 },
            records: [resultRecord('9', 'a')],
            calls: [{ toolCallId: 'a', callEntryId: '5', resultEntryId: '9' }],
            ordinalBase: 'unknown',
          },
        ]),
      ),
      readActivityRun: vi.fn(async () => {
        throw unsupported();
      }),
    },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  try {
    await transcript.initialize();
    expect(sessionStoreFor(id).state.entries.find((entry) => entry.kind === 'tool')).toMatchObject({
      seq: 5,
      ordinalBase: 'unknown',
    });
    expect(sessionStoreFor(id).state.entries.find((entry) => entry.kind === 'tool')?.ordinal).toBeUndefined();
    expect(requestActivityRun(id, 'gap-x')).toBe(true);
    await vi.waitFor(() =>
      expect(pagedState()?.activityRuns?.['5']).toMatchObject({
        groupCursor: 'gap-x',
        loading: false,
        error: 'not here',
      }),
    );
  } finally {
    transcript.dispose();
  }
});

it('pins a separate turn head above the window and drops it when the older page brings the real prompt', async () => {
  const run: HistoryItem = {
    kind: 'activity',
    id: '30',
    records: [callRecord('30', ['t1']), resultRecord('31', 't1')],
    calls: [{ toolCallId: 't1', callEntryId: '30', resultEntryId: '31' }],
    ordinalBase: 'unknown',
  };
  const latest = itemsPage([run], {
    turnAligned: false,
    olderCursor: 'older-1',
    turnHead: [
      { kind: 'entry', entry: userRecord('20', 'Run the long check') },
      {
        kind: 'activity',
        id: '21',
        head: [callRecord('21', ['t0'], 'Running Step 1 verification')],
        records: [],
        calls: [],
        ordinalBase: 'start',
      },
    ],
  });
  const older = itemsPage(
    [
      { kind: 'entry', entry: userRecord('20', 'Run the long check') },
      {
        kind: 'activity',
        id: '21',
        records: [callRecord('21', ['t0'], 'Running Step 1 verification'), resultRecord('22', 't0')],
        calls: [
          {
            toolCallId: 't0',
            callEntryId: '21',
            resultEntryId: '22',
            ordinal: 0,
          },
        ],
        ordinalBase: 'start',
      },
    ],
    { newerCursor: 'newer-1' },
  );
  const readTranscriptItems = vi.fn(async (request: TranscriptItemsRequest) =>
    request.direction === 'older' ? older : latest,
  );
  const transcript = createPagedTranscript(
    id,
    { readTranscriptPage: vi.fn(), readTranscriptItems },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
  );
  const ids = () => sessionStoreFor(id).state.entries.map((entry) => entry.id);
  try {
    await transcript.initialize();
    expect(ids()).toEqual(['20', '21', 'tool:t0', 'tool:t1']);
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(readTranscriptItems).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(ids()).toEqual(['20', '21', 'tool:t0', 'tool:t1']));
    expect(new Set(ids()).size).toBe(ids().length);
    expect(sessionStoreFor(id).state.entries.find((entry) => entry.id === 'tool:t0')?.sourceEntryIds).toEqual(['22']);
  } finally {
    transcript.dispose();
  }

  const missing = createPagedTranscript(
    id,
    {
      readTranscriptPage: vi.fn(),
      readTranscriptItems: vi.fn(async () =>
        itemsPage([run], {
          turnAligned: false,
          olderCursor: 'older-1',
          turnHeadMissing: true,
        }),
      ),
    },
    () => {},
    BACKGROUND_CONTEXT,
  );
  try {
    await missing.initialize();
    expect(pagedState()?.turnHeadMissing).toBe(true);
    expect(pagedState()?.canPage).toBe(true);
  } finally {
    missing.dispose();
  }
});

it('evicts inside an oversized single turn at activity-run boundaries, keeping the prompt and run heads', async () => {
  const big = 'x'.repeat(4000);
  const runA: HistoryItem = {
    kind: 'activity',
    id: '2',
    records: [
      callRecord('2', ['a'], 'First step'),
      resultRecord('3', 'a', big),
      callRecord('4', ['b']),
      resultRecord('5', 'b', big),
    ],
    calls: [
      { toolCallId: 'a', callEntryId: '2', resultEntryId: '3', ordinal: 0 },
      { toolCallId: 'b', callEntryId: '4', resultEntryId: '5', ordinal: 1 },
    ],
    ordinalBase: 'start',
  };
  const runB: HistoryItem = {
    kind: 'activity',
    id: '6',
    records: [callRecord('6', ['c'], 'Second step'), resultRecord('7', 'c', big)],
    calls: [{ toolCallId: 'c', callEntryId: '6', resultEntryId: '7', ordinal: 0 }],
    ordinalBase: 'start',
  };
  const transcript = createPagedTranscript(
    id,
    {
      readTranscriptPage: vi.fn(),
      readTranscriptItems: vi.fn(async () => itemsPage([{ kind: 'entry', entry: userRecord('1', 'Go') }, runA, runB])),
    },
    (key, frame, replay) => applySessionFrame(key, frame, { replay }),
    BACKGROUND_CONTEXT,
    undefined,
    undefined,
    { byteBudget: 8_000 },
  );
  try {
    await transcript.initialize();
    const byId = () => new Map(sessionStoreFor(id).state.entries.map((entry) => [entry.id, entry]));
    // The page alone is over budget: the older run loses its non-head records, the newest run keeps its tail.
    expect([...byId().keys()]).toEqual(['1', '2', 'tool:a', '6', 'tool:c']);
    expect(byId().get('tool:a')).toMatchObject({ running: false, output: '' });
    expect(byId().get('tool:c')).toMatchObject({ output: big });

    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 2,
        events: [
          {
            sequence: 1,
            frame: { type: 'entry_appended', entry: callRecord('8', ['d']) },
          },
          {
            sequence: 2,
            frame: {
              type: 'entry_appended',
              entry: resultRecord('9', 'd', big),
            },
          },
        ],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    // A growing live run evicts its own oldest records, never the prompt, the run heads, or the newest record.
    expect([...byId().keys()]).toEqual(['1', '2', 'tool:a', '6', 'tool:c', 'tool:d']);
    expect(byId().get('tool:c')).toMatchObject({ output: '' });
    expect(byId().get('tool:d')).toMatchObject({
      output: big,
      activityGroupId: '6',
      ordinal: 1,
    });
  } finally {
    transcript.dispose();
  }
});

it('flags live activity that arrives while detached and clears it on return to the tail', async () => {
  const { transcript, read, entries } = fixture();
  try {
    await transcript.initialize();
    for (let page = 0; page < 6; page++) {
      expect(requestOlderHistory(id)).toBe(true);
      await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe(`e${800 - page * 100}`));
    }
    expect(pagedState()?.newer).toMatchObject({
      hasMore: true,
      loading: false,
    });
    expect(pagedState()?.newerActivityWhileDetached).toBe(false);
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: 1,
        events: [
          {
            sequence: 1,
            frame: {
              type: 'entry_appended',
              entry: { ...entries[999]!, id: 'e1000' },
            },
          },
        ],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
    expect(pagedState()?.newerActivityWhileDetached).toBe(true);
    const reads = read.mock.calls.length;
    expect(requestLatestHistory(id)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(reads + 1));
    await vi.waitFor(() => expect(pagedState()?.newerActivityWhileDetached).toBe(false));
    expect(pagedState()?.newer?.hasMore).toBe(false);
  } finally {
    transcript.dispose();
  }
});

it('loads one tail page across live streams and follows the same older cursor', async () => {
  const { transcript, read, entries } = fixture();
  const append = (sequence: number, index: number) => {
    const entry = fixtureEntry(index);
    transcript.publish({
      snapshot: {},
      presentation: {
        revision: sequence,
        events: [{ sequence, frame: { type: 'entry_appended', entry } }],
        projections: [],
        dropped: 0,
      },
    } as unknown as SessionServiceState);
  };
  try {
    transcript.initializeHistory();
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe('e900'));
    expect(sessionStoreFor(id).state.entries).toHaveLength(100);
    append(4, entries.length);
    transcript.detachLive();
    transcript.initializeHistory();
    append(1, entries.length + 1);
    expect(
      sessionStoreFor(id)
        .state.entries.slice(-2)
        .map((entry) => entry.id),
    ).toEqual(['e1000', 'e1001']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe('e800'));
    expect(read.mock.calls[1]?.[0]).toMatchObject({ direction: 'older', cursor: '900' });
  } finally {
    transcript.dispose();
  }
});

it('keeps a failed first saved read retryable without waking the session', async () => {
  const { transcript, read } = fixture();
  try {
    read.mockRejectedValueOnce(new Error('page unavailable'));
    transcript.initializeHistory();
    expect(historyEdge(id, 'older').loading).toBe(true);
    await vi.waitFor(() => expect(historyEdge(id, 'older').error).toBe('page unavailable'));
    expect(retryHistory(id, 'older')).toBe(true);
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries.length).toBeGreaterThan(0));
    expect(historyEdge(id, 'older').error).toBeNull();
  } finally {
    transcript.dispose();
  }
});

it('keeps structured error and offline states per edge, retries on request, and retries offline on reconnect', async () => {
  const { transcript, read } = fixture();
  try {
    await transcript.initialize();
    read.mockRejectedValueOnce(new Error('page unavailable'));
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(historyEdge(id, 'older').error).toBe('page unavailable'));
    expect(historyEdge(id, 'older')).toEqual({
      hasMore: true,
      loading: false,
      error: 'page unavailable',
      offline: false,
    });
    expect(historyEdge(id, 'newer')).toEqual({
      hasMore: false,
      loading: false,
      error: null,
      offline: false,
    });
    expect(retryHistory(id, 'newer')).toBe(false);
    expect(retryHistory(id, 'older')).toBe(true);
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe('e800'));
    expect(historyEdge(id, 'older').error).toBeNull();

    read.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(historyEdge(id, 'older').offline).toBe(true));
    const reads = read.mock.calls.length;
    // The next authoritative state means the link is back: the offline edge reads again by itself.
    transcript.publish({
      snapshot: {},
      presentation: { revision: 0, events: [], projections: [], dropped: 0 },
    } as unknown as SessionServiceState);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(reads + 1));
    await vi.waitFor(() => expect(sessionStoreFor(id).state.entries[0]?.id).toBe('e700'));
    expect(historyEdge(id, 'older')).toEqual({
      hasMore: true,
      loading: false,
      error: null,
      offline: false,
    });
  } finally {
    transcript.dispose();
  }
});

it('joins live records to a run as the server groups them, including info notices', () => {
  const message = (body: Record<string, unknown>) => ({ type: 'message', message: body });
  const call = { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} };
  // An info notice appends to the open run on the server, so live must too.
  expect(liveActivityOf({ type: 'custom', customType: 'po-notification', data: { level: 'info' } })).toBe('append');
  expect(liveActivityOf({ type: 'custom', customType: 'po-notification', data: { level: 'error' } })).toBeNull();
  expect(liveActivityOf(message({ role: 'custom', details: { notice: 'Compacted' } }))).toBe('append');
  expect(liveActivityOf(message({ role: 'custom', customType: 'po-codemode-finished', display: true }))).toBe('append');
  expect(liveActivityOf(message({ role: 'toolResult', toolCallId: 'c1' }))).toBe('append');
  expect(liveActivityOf(message({ role: 'assistant', content: [call] }))).toBe('append');
  expect(liveActivityOf(message({ role: 'assistant', content: [{ type: 'text', text: 'Plan' }, call] }))).toBe('start');
  expect(liveActivityOf(message({ role: 'assistant', content: [{ type: 'text', text: 'Done' }] }))).toBeNull();
  // An empty or aborted step, such as one a restart cut, stays in the run; a provider error reads as text.
  expect(liveActivityOf(message({ role: 'assistant', content: [], stopReason: 'aborted' }))).toBe('append');
  expect(liveActivityOf(message({ role: 'assistant', content: [], stopReason: 'error' }))).toBeNull();
  expect(liveActivityOf(message({ role: 'user', content: 'hi' }))).toBeNull();
});

it('keeps the detached window through reader loss, expired cursors and single-flight jump failures', async () => {
  const { transcript, read } = fixture(fixtureBytes(900, 1000));
  try {
    await transcript.initialize();
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(historyEdge(id, 'newer').hasMore).toBe(true));
    const anchor = sessionStoreFor(id).state.entries;
    let finish!: (page: TranscriptPage) => void;
    const pending = new Promise<TranscriptPage>((resolve) => {
      finish = resolve;
    });
    const latest = await read.mock.results[0]!.value;
    read.mockClear();
    read.mockReturnValueOnce(pending);
    expect(requestLatestHistory(id)).toBe(true);
    expect(transcript.manual_jump_in_flight).toBe(true);
    expect(requestLatestHistory(id)).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    transcript.detachReader();
    expect(historyEdge(id, 'older').offline).toBe(true);
    expect(requestOlderHistory(id)).toBe(false);
    expect(requestLatestHistory(id)).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    const replacement = vi.fn((request: TranscriptPageRequest) => read(request));
    transcript.attachReader({ readTranscriptPage: replacement }, { preserveDetached: true });
    await transcript.initialize();
    finish(latest);
    await pending;
    expect(replacement).not.toHaveBeenCalled();
    expect(transcript.cursorValidity).toBe('unknown_after_reconnect');
    expect(transcript.newerActivity).toBe('unquantified');
    replacement.mockRejectedValueOnce(new Error('STALE_TRANSCRIPT_CURSOR'));
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(transcript.cursorValidity).toBe('expired_generation'));
    replacement.mockRejectedValueOnce(new Error('jump failed'));
    expect(requestLatestHistory(id)).toBe(true);
    expect(requestLatestHistory(id)).toBe(false);
    await vi.waitFor(() => expect(historyEdge(id, 'newer').error).toBe('jump failed'));
    expect(transcript.manual_jump_in_flight).toBe(false);
    expect(replacement).toHaveBeenCalledTimes(2);
    expect(sessionStoreFor(id).state.entries).toBe(anchor);
    expect(requestLatestHistory(id)).toBe(true);
    await vi.waitFor(() => expect(transcript.newerActivity).toBe('none'));
    expect(transcript.cursorValidity).toBe('valid');
  } finally {
    transcript.dispose();
  }
});

it('reattaches a held detached thread without rereading latest or accepting a stale jump', async () => {
  const key = threadStoreKey(id, 'child');
  const page = { ...pageOf([fixtureEntry(124)]), olderCursor: '123', newerCursor: '125' };
  const read = vi.fn(async () => page);
  const release = bindThreadReader(id, { readTranscriptPage: read }, BACKGROUND_CONTEXT);
  const replacement = vi.fn(async () => ({ ...page, newerCursor: null }));
  subscribeThread(id, 'child');
  try {
    applyThreadTranscriptFrame(id, 'child', { type: 'transcript_ready' });
    await vi.waitFor(() => expect(historyEdge(key, 'newer').hasMore).toBe(true));
    const anchor = sessionStoreFor(key).state.entries;
    expect(requestLatestHistory(key)).toBe(true);
    release();
    expect(requestOlderHistory(key)).toBe(false);
    expect(requestLatestHistory(key)).toBe(false);
    const stop = bindThreadReader(id, { readTranscriptPage: replacement }, BACKGROUND_CONTEXT);
    try {
      await Promise.resolve();
      expect(sessionStoreFor(key).state.entries).toBe(anchor);
      expect(replacement).not.toHaveBeenCalled();
      expect(requestLatestHistory(key)).toBe(true);
      await vi.waitFor(() => expect(historyEdge(key, 'newer').hasMore).toBe(false));
      expect(replacement).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  } finally {
    dropThreads(id);
    release();
  }
});

it('keeps detached paging offline across reader replacement until the browser reconnects', async () => {
  const host = new EventTarget();
  vi.stubGlobal('addEventListener', host.addEventListener.bind(host));
  vi.stubGlobal('removeEventListener', host.removeEventListener.bind(host));
  const { transcript, read } = fixture(fixtureBytes(900, 1000));
  try {
    await transcript.initialize();
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(historyEdge(id, 'newer').hasMore).toBe(true));
    const anchor = sessionStoreFor(id).state.entries;
    transcript.detachReader();
    host.dispatchEvent(new Event('offline'));
    const replacement = vi.fn((request: TranscriptPageRequest) => read(request));
    transcript.attachReader({ readTranscriptPage: replacement }, { preserveDetached: true });
    await transcript.initialize();
    expect(historyEdge(id, 'older').offline).toBe(true);
    expect(requestOlderHistory(id)).toBe(false);
    expect(requestLatestHistory(id)).toBe(false);
    host.dispatchEvent(new Event('online'));
    expect(replacement).not.toHaveBeenCalled();
    expect(sessionStoreFor(id).state.entries).toBe(anchor);
    expect(requestOlderHistory(id)).toBe(true);
    await vi.waitFor(() => expect(transcript.cursorValidity).toBe('valid'));
    expect(replacement).toHaveBeenCalledOnce();
    expect(transcript.newerActivity).toBe('unquantified');
  } finally {
    transcript.dispose();
    vi.unstubAllGlobals();
  }
});

it('keeps resident transcript window and turn-head seq metadata bounded across heavy live eviction', async () => {
  const { transcript } = fixture(2000);
  try {
    await transcript.initialize();
    const events: Array<{ sequence: number; frame: Record<string, unknown> }> = [];
    const total = 1500;
    for (let i = 1; i <= total; i += 1) {
      events.push({
        sequence: i,
        frame: {
          type: 'entry_appended',
          entry: {
            type: 'message',
            id: `evict-${i}`,
            seq: i + 1,
            parentId: i === 1 ? 'head-0' : `evict-${i - 1}`,
            timestamp: i + 1,
            message: { role: 'user', content: `payload-${i}-${'x'.repeat(24)}`, timestamp: i + 1 },
          },
          transcriptCursor: String(i + 1),
        },
      });
    }
    transcript.publish({
      snapshot: {},
      presentation: { revision: events.length, events, projections: [], dropped: 0 },
    } as unknown as SessionServiceState);

    const resident = sessionStoreFor(id).state.entries;
    expect(resident.length).toBeGreaterThan(0);
    expect(resident.length).toBeLessThan(total);
    expect(resident.some((entry) => entry.id === 'evict-1')).toBe(false);
    expect(resident.some((entry) => entry.id === `evict-${total}`)).toBe(true);
    const ids = resident.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  } finally {
    transcript.dispose();
  }
});
