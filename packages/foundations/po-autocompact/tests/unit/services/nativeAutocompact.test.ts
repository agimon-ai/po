import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_CHILD_SESSION_CONTRACT } from '@agimon-ai/po-core/childSession';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '@agimon-ai/po-core/contextContributions';
import {
  DEFAULT_COMPACTION_POLICY,
  type PoHeadlessExecutionContext,
  type PoHeadlessEventName,
} from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, translateMessage } from '@agimon-ai/po-core/locale';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import type { PoServerScopeService, PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_UI_HUB_CONTRACT } from '@agimon-ai/po-ui/uiHub';
import { Effect, Exit, Path, Scope } from 'effect';
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ANCHOR_CUSTOM_TYPE,
  CHECKPOINT_HEADINGS,
  CHECKPOINT_MESSAGE_TYPE,
  CONTEXT_MESSAGE_TYPE,
  RESUME_MESSAGE_TYPE,
  RUNTIME_STATE_MESSAGE_TYPE,
  STATE_CUSTOM_TYPE,
  STATE_VERSION,
} from '../../../src/constants/autocompact';
import { PLAN_DOCUMENT_ENTRY } from '../../../src/constants/runtime';
import type { AdmittedModes } from '../../../src/services/admittedModes/type';
import { AUTOCOMPACT_EVENT, type AutocompactTelemetry } from '../../../src/services/autocompactTelemetry';
import { createInitialState } from '../../../src/services/compactionPolicy';
import { createNativeAutocompact as buildRuntime } from '../../../src/services/nativeAutocompact';

function createNativeAutocompact(...args: Parameters<typeof buildRuntime>) {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  return Effect.runSync(Scope.provide(Effect.provide(buildRuntime(...args), Path.layer), scope));
}
const config = vi.hoisted(() => vi.fn(() => ({ modes: {} }) as { modes?: ReturnType<AdmittedModes> }));
const summary = CHECKPOINT_HEADINGS.join('\n');
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}
/** A scope double serving fixed contract values; `follow` attaches once and its stop runs the cleanup. */
function fakeScope(bindings: ReadonlyArray<readonly [PoServiceContract<unknown>, unknown]>) {
  const values = new Map<string, unknown>(bindings.map(([contract, value]) => [contract.name, value]));
  const lookup = <T>(contract: PoServiceContract<T>) => values.get(contract.name) as T | undefined;
  return {
    resolve: lookup,
    follow<T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) {
      const value = lookup(contract);
      const cleanup = value === undefined ? undefined : attach(value);
      return () => cleanup?.();
    },
  } satisfies Pick<PoServerScopeService, 'resolve' | 'follow'>;
}
function defaultPromptService() {
  return createModelPromptService({
    layers: {
      read: async () => ({ host: { path: 'h', hash: '', overrides: {} } }),
      write: async () => {},
    } as never,
    writable: true,
  });
}

const homes: string[] = [];
function fixture(
  saved?: Record<string, unknown>,
  modes: AdmittedModes = () => config().modes,
  localizationContext?: Pick<PoServerScopeService, 'resolve'>,
) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'po-autocompact-'));
  homes.push(home);
  const entries: Record<string, unknown>[] = [
    { type: 'message', id: 'm1', timestamp: 1, message: { role: 'user', content: 'keep evidence', timestamp: 1 } },
  ];
  if (saved) entries.push({ type: 'custom', id: 's1', timestamp: 2, customType: STATE_CUSTOM_TYPE, data: saved });
  let messages: Record<string, unknown>[] = [{ role: 'user', content: 'keep evidence', timestamp: 1 }];
  let idle = true;
  let pending = false;
  let tokens = 550;
  let contextWindow = 1000;
  const trustedAssistant = vi.fn(async () => false);
  const telemetry: AutocompactTelemetry = {
    recordError: vi.fn(async () => {}),
    recordWarning: vi.fn(async () => {}),
    recordEvent: vi.fn(async () => {}),
    runInSpan: vi.fn(async (_name, _attributes, callback) => callback()),
    flush: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  };
  const summarize = vi.fn(
    async (_ref?: unknown, _options?: { messages?: readonly unknown[]; signal?: AbortSignal }) => summary,
  );
  let boundaryCallback:
    | Parameters<NonNullable<PoHeadlessExecutionContext['session']['registerCheckpointBoundary']>>[0]
    | undefined;
  const session = {
    customSnapshot: vi.fn(async (customType: string) => ({
      available: true,
      entry: entries.findLast((entry) => entry.type === 'custom' && entry.customType === customType),
    })),
    registerCheckpointBoundary(callback: NonNullable<typeof boundaryCallback>) {
      boundaryCallback = callback;
      return {
        appendMessage: (message: Parameters<typeof session.appendMessage>[0]) =>
          idle ? session.appendMessage(message) : Promise.resolve(undefined),
        dispose() {
          boundaryCallback = undefined;
        },
      };
    },
    entries: vi.fn(async (query?: Parameters<PoHeadlessExecutionContext['session']['entries']>[0]) => {
      // Full history reads exhausted the server heap; autocompact must stream or bound every read.
      if (query?.limit === undefined) throw new Error('Unbounded history read.');
      const matches = entries.filter(
        (entry) =>
          (!query?.type || entry.type === query.type) && (!query?.customType || entry.customType === query.customType),
      );
      return query?.limit === undefined ? matches : matches.toReversed().slice(0, query.limit);
    }),
    entriesNewestFirst: vi.fn(async function* () {
      yield* entries.toReversed();
    }),
    appendCustomEntry: vi.fn(async (customType: string, data: unknown) => {
      entries.push({ type: 'custom', id: `e${entries.length}`, timestamp: 1, customType, data: structuredClone(data) });
    }),
    appendMessage: vi.fn(async ({ type, text, details }: { type: string; text: string; details?: unknown }) => {
      const id = `e${entries.length}`;
      const message = { role: 'custom', customType: type, content: text, details, timestamp: 1 };
      entries.push({ type: 'message', id, timestamp: 1, message });
      messages.push(message);
      return id;
    }),
    contextMessages: vi.fn(async () => structuredClone(messages)),
    contextUsage: vi.fn(async () => ({ tokens, contextWindow })),
    activity: vi.fn(async () => ({ isIdle: idle, hasPendingMessages: pending })),
    setLabel: vi.fn(async () => {}),
    admitMessage: vi.fn(async () => {}),
  };
  const execution = {
    repoRoot: '/fixture',
    environment: { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent') },
    sessionId: 'session',
    isTrustedAssistantSession: trustedAssistant,
    model: { provider: 'fixture', id: 'model' },
    session,
    client: { notify: vi.fn(), setStatus: vi.fn() },
    textCompletion: { summarize, available: vi.fn(() => true) },
  } as unknown as PoHeadlessExecutionContext;
  const promptService = defaultPromptService();
  const runtimeScope: Pick<PoServerScopeService, 'resolve'> = {
    resolve: <T>(contract: PoServiceContract<T>) =>
      localizationContext?.resolve(contract) ??
      (contract.name === PO_MODEL_PROMPTS_CONTRACT.name ? (promptService as T) : undefined),
  };
  const runtime = createNativeAutocompact(
    { telemetry, modes, random: () => 0, fs: createNodePlatform().env(home) },
    runtimeScope,
  );
  const emit = async (event: PoHeadlessEventName, payload: Record<string, unknown> = {}) => {
    const hook = runtime.hooks.find((item) => item.event === event)!;
    return await (hook.handle as (event: Record<string, unknown>, context: PoHeadlessExecutionContext) => unknown)(
      payload,
      execution,
    );
  };
  const state = () =>
    entries.findLast((entry) => entry.type === 'custom' && entry.customType === STATE_CUSTOM_TYPE)?.data as Record<
      string,
      unknown
    >;
  return {
    entries,
    home,
    history: (name: string) => path.join(home, 'agent', 'po-artifacts', 'session', 'compaction', name),
    execution,
    session,
    summarize,
    trustedAssistant,
    setContextWindow(value: number) {
      contextWindow = value;
    },
    runtime,
    emit,
    flushBoundary: () => boundaryCallback?.({ appendMessage: session.appendMessage }),
    state,
    telemetry,
    setMessages(value: Record<string, unknown>[]) {
      messages = value;
    },
    setIdle(value: boolean) {
      idle = value;
    },
    setTokens(value: number) {
      tokens = value;
    },
    setPending(value: boolean) {
      pending = value;
    },
  };
}
const pass2 = () => ({ ...createInitialState(), pass: 2, checkpointQueue: [2] });
beforeEach(() => {
  config.mockClear();
  config.mockReturnValue({ modes: {} });
});
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('native autocompact lifecycle', () => {
  it('replays six cuts with historical anchors, corrections and a contaminated prior', async () => {
    const f = fixture();
    f.setContextWindow(128000);
    const prompts = [
      'Build the dashboard',
      'Actually do not deploy',
      'continue',
      'Explain checkpoint pass 2',
      'go ahead',
      'Instead replace the dashboard with a report',
    ];
    f.entries.length = 0;
    await f.runtime.start(f.execution);
    const leak = 'Create Po autocompact checkpoint pass 2.';
    for (const [i, content] of prompts.entries()) {
      const message = { role: 'user', content, timestamp: i + 1 };
      f.entries.push({ type: 'message', durableKind: 'pi.user', id: String(i + 1), message });
      if (!i) await f.runtime.mutate('anchor', '1', vi.fn());
      const goal = i === 5 ? content : prompts[0]!;
      const repaired = summary.replace('## Goal', '## Goal\n' + goal);
      f.summarize.mockResolvedValueOnce(repaired);
      const result = await f.emit('session_before_compact', {
        reason: 'manual',
        preparation: { messagesToSummarize: [message] },
      });
      const request = f.summarize.mock.calls.at(-1)?.[1] as { steering: string; protocol: string };
      expect(request.steering).toContain('<anchored-messages>');
      expect(request.steering).toContain(prompts[0]);
      expect(request.steering).toContain(content);
      if (i > 0) expect(request.steering).toContain(prompts[1]);
      if (i >= 3) expect(request.steering).toContain(prompts[3]);
      expect(request.steering).not.toContain(leak);
      expect(request.protocol).toContain('newer explicit corrections supersede');
      expect(result).toMatchObject({ compaction: { summary: repaired } });
      f.entries.push({
        type: 'compaction',
        id: 'cut' + i,
        summary: i === 1 ? summary.replace('## Goal', '## Goal\n' + leak) : repaired,
      });
    }
    f.entries.push({
      type: 'message',
      durableKind: 'pi.user',
      id: '7',
      message: { role: 'user', content: 'retained only' },
    });
    await f.emit('session_before_compact', {
      reason: 'manual',
      preparation: { messagesToSummarize: [{ role: 'user', content: 'prefix' }], firstKeptEntryId: '7' },
    });
    expect(JSON.stringify(f.summarize.mock.calls.at(-1))).not.toContain('retained only');
    await f.runtime.stop();
  });
  it.each(['native', 'checkpoint'])(
    'restores a single historical anchor across a %s cut without splitting tools',
    async (kind) => {
      const f = fixture();
      f.setContextWindow(128000);
      Object.assign(f.entries[0]!, { durableKind: 'pi.user' });
      await f.runtime.start(f.execution);
      const check = vi.fn();
      expect(await f.runtime.mutate('anchor', 'm1', check)).toEqual({ changed: true, entryId: 'm1' });
      expect(await f.runtime.mutate('anchor', 'm1', check)).toMatchObject({ changed: false });
      const call = { role: 'assistant', content: [{ type: 'toolCall', id: 'tool' }] };
      const result = { role: 'toolResult', toolCallId: 'tool' };
      const head = { role: 'compactionSummary', summary, tokensBefore: 10, timestamp: 3 };
      const details = {
        readFiles: [],
        modifiedFiles: [],
        retainedMessages: [],
        poAutocompact: { version: 2, cycle: 1, pass: 3, requestId: 'r', snapshotLeafId: 'm1', tokensBefore: 10 },
      };
      f.entries.push(
        kind === 'native'
          ? { type: 'compaction', id: 'cut', timestamp: 3, summary, tokensBefore: 10, retainedTail: [] }
          : {
              type: 'message',
              id: 'cut',
              timestamp: 3,
              message: { role: 'custom', customType: CONTEXT_MESSAGE_TYPE, timestamp: 3, content: summary, details },
            },
      );
      const messages = [head, call, result];
      await f.emit('session_tree', { status: 'completed' });
      expect(await f.emit('context', { messages })).toEqual({
        messages: [
          head,
          expect.objectContaining({
            customType: ANCHOR_CUSTOM_TYPE,
            content: expect.stringContaining('keep evidence'),
          }),
          call,
          result,
        ],
      });
      expect(
        await f.emit('context', { messages: [...messages, { role: 'user', content: 'keep evidence' }] }),
      ).toBeUndefined();
      f.setTokens(128000);
      expect(await f.emit('context', { messages })).toBeUndefined();
      expect((await f.runtime.snapshot()).budget?.omitted).toEqual(['m1']);
      f.setTokens(0);
      const visible = [...messages, { role: 'user', content: '日本語😀\n\u0000\ud800'.repeat(100) }];
      const size = new TextEncoder().encode(JSON.stringify(visible)).length;
      f.setContextWindow(size + DEFAULT_COMPACTION_POLICY.reserveTokens + 64 + 17);
      expect(await f.emit('context', { messages: visible })).toBeUndefined();
      expect((await f.runtime.snapshot()).budget?.limitTokens).toBe(17);
      expect(await f.runtime.mutate('unanchor', 'm1', check)).toMatchObject({ changed: true });
      expect(await f.emit('context', { messages })).toBeUndefined();
      await f.runtime.stop();
    },
  );
  it('rechecks mutation authority after the branch read, and refuses writes during navigation', async () => {
    const f = fixture();
    Object.assign(f.entries[0]!, { durableKind: 'pi.user' });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    const check = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('revoked');
      });
    await expect(f.runtime.mutate('anchor', 'm1', check)).rejects.toThrow('revoked');
    await f.emit('session_tree', { status: 'started' });
    await expect(f.runtime.mutate('anchor', 'm1', check)).rejects.toThrow('unavailable');
    expect(f.session.appendCustomEntry).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it.each([
    summary,
    '<shouldCompact>true</shouldCompact>\n' + summary + '\n<shouldCompact>false</shouldCompact>',
    '<shouldCompact>true</shouldCompact>\n' +
      summary.replace('## Goal', '## Goal\nCreate Po autocompact checkpoint pass 2.'),
  ])('rejects invalid pass two before staging or resuming (%#)', async (response) => {
    const f = fixture(pass2());
    f.summarize.mockResolvedValue(response);
    await f.runtime.start(f.execution);
    await flush();
    await f.emit('turn_end');
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.state()).toMatchObject({ invalidAttempts: 1, phase: 'waiting' });
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it.each([true, false])('rebuilds instead of folding contaminated intent (human evidence: %s)', async (human) => {
    const f = fixture(pass2());
    if (human) Object.assign(f.entries[0]!, { durableKind: 'pi.user' });
    f.entries.push({
      type: 'custom',
      id: 'checkpoint',
      customType: CHECKPOINT_MESSAGE_TYPE,
      data: { summary: summary.replace('## Goal', '## Goal\nCreate Po autocompact checkpoint pass 2.') },
    });
    f.summarize.mockResolvedValue('<shouldCompact>false</shouldCompact>\n' + summary);
    const before = Date.now();
    await f.runtime.start(f.execution);
    await flush();
    const input = f.summarize.mock.calls[0]?.[1];
    expect(input).not.toHaveProperty('previousSummary');
    expect(input).not.toHaveProperty('userFocus');
    expect(input).toMatchObject({
      messages: [expect.objectContaining({ content: 'keep evidence' })],
      steering: expect.stringContaining(human ? 'keep evidence' : 'Unresolved:'),
      protocol: expect.stringContaining('<shouldCompact>'),
    });
    const staged = f.session.appendCustomEntry.mock.calls.find(([type]) => type === CHECKPOINT_MESSAGE_TYPE)?.[1] as {
      timestamp: number;
    };
    expect(staged.timestamp).toBeGreaterThanOrEqual(before);
    await f.runtime.stop();
  });
  it.each([undefined, 5])(
    'silently compacts a resting assistant with idle minutes %s',
    async (assistantIdleMinutes) => {
      const f = fixture(undefined, () => ({
        autocompact: assistantIdleMinutes === undefined ? {} : { assistantIdleMinutes },
      }));
      f.trustedAssistant.mockResolvedValue(true);
      f.setContextWindow(500_000);
      f.setTokens(150_000);
      vi.useFakeTimers();
      try {
        await f.emit('agent_settled');
        const delay = (assistantIdleMinutes ?? 3) * 60_000;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(f.summarize).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.summarize).toHaveBeenCalledTimes(1);
        expect(f.session.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CONTEXT_MESSAGE_TYPE }));
        expect(f.session.admitMessage).not.toHaveBeenCalled();
        await f.emit('agent_settled');
        await vi.advanceTimersByTimeAsync(delay);
        expect(f.summarize).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        await f.runtime.stop();
      }
    },
  );

  it.each([
    { tokens: 39_999, baselineTokens: 0, trustedAssistant: true },
    { tokens: 40_000, baselineTokens: 20_001, trustedAssistant: true },
    { tokens: 150_000, baselineTokens: 0, trustedAssistant: false },
    { tokens: 150_000, baselineTokens: 0, trustedAssistant: true, pending: true },
  ])(
    'does not compact an ineligible resting session: %j',
    async ({ tokens, baselineTokens, trustedAssistant, pending }) => {
      const f = fixture({ ...createInitialState(), baselineTokens });
      f.trustedAssistant.mockResolvedValue(trustedAssistant);
      f.setContextWindow(500_000);
      f.setTokens(tokens);
      vi.useFakeTimers();
      try {
        await f.runtime.start(f.execution);
        if (pending) f.setPending(true);
        await vi.advanceTimersByTimeAsync(180_000);
        expect(f.summarize).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        await f.runtime.stop();
      }
    },
  );

  it('recovers an already committed assistant idle checkpoint without launching another run', async () => {
    const f = fixture({
      ...createInitialState(),
      // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
      reason: 'bot_idle',
      phase: 'checkpoint_ready',
      requestId: 'session:1:3:m1',
      snapshotLeafId: 'm1',
      pendingCheckpoint: summary,
    });
    await f.session.appendMessage({
      type: CONTEXT_MESSAGE_TYPE,
      text: summary,
      details: {
        readFiles: [],
        modifiedFiles: [],
        retainedMessages: [],
        poAutocompact: {
          version: 2,
          cycle: 1,
          pass: 3,
          requestId: 'session:1:3:m1',
          snapshotLeafId: 'm1',
          tokensBefore: 40_000,
        },
      },
    });
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ cycle: 2, phase: 'waiting', baselinePending: true });
    expect(f.state()).not.toHaveProperty('reason');
    expect(f.session.appendMessage).toHaveBeenCalledTimes(1);
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('restarts the quiet period after a turn and cancels it on navigation', async () => {
    const f = fixture();
    f.trustedAssistant.mockResolvedValue(true);
    f.setContextWindow(500_000);
    f.setTokens(150_000);
    vi.useFakeTimers();
    try {
      await f.emit('agent_settled');
      await vi.advanceTimersByTimeAsync(120_000);
      await f.emit('turn_end');
      await f.emit('agent_settled');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.summarize).not.toHaveBeenCalled();
      await f.emit('session_tree', { status: 'started' });
      await vi.advanceTimersByTimeAsync(180_000);
      expect(f.summarize).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await f.runtime.stop();
    }
  });

  it('stops context preparation if shutdown begins during the branch read', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await flush();
    const entered = deferred<void>();
    const release = deferred<void>();
    f.session.entriesNewestFirst.mockImplementationOnce(async function* () {
      entered.resolve();
      await release.promise;
      yield* f.entries.toReversed();
    });
    f.setTokens(550);
    const advancing = f.emit('turn_end');
    await entered.promise;
    const stopping = f.runtime.stop();
    release.resolve();
    await Promise.all([advancing, stopping]);
    expect(f.session.contextMessages).not.toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
  });

  it('does not scan missing state or construct context for unknown or below-threshold usage', async () => {
    const f = fixture();
    f.session.customSnapshot.mockResolvedValue({ available: false, entry: undefined });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await flush();
    // The sole startup history walk mirrors artifacts, not state or context restoration.
    expect(f.session.entriesNewestFirst).toHaveBeenCalledTimes(1);
    expect(f.session.contextMessages).not.toHaveBeenCalled();
    f.session.entriesNewestFirst.mockClear();
    expect(f.session.entries).not.toHaveBeenCalled();
    f.session.contextUsage.mockResolvedValueOnce({ tokens: undefined, contextWindow: 1000 } as never);
    await f.emit('agent_settled');
    expect(f.session.entriesNewestFirst).not.toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('owns footer and contributed runtime evidence through commit and disposal', async () => {
    const f = fixture(pass2());
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    const update = vi.fn();
    const dispose = vi.fn();
    const registerFooter = vi.fn(() => ({ update, dispose }));
    const scope = fakeScope([
      [PO_UI_HUB_CONTRACT, { registerFooter }],
      [
        PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
        {
          snapshot: () => ({
            entries: [
              { source: 'fixture', id: 'state', label: 'Coordination', order: 1, text: 'VERIFIED CONTRIBUTION' },
            ],
            errors: [
              { source: 'fixture', id: 'degraded', label: 'Unavailable', order: 2, message: 'unavailable evidence' },
            ],
          }),
        },
      ],
    ]);
    const detach = f.runtime.attach(scope);
    await f.runtime.start(f.execution);
    expect(registerFooter).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ fullText: 'Compacting p2', compactText: 'C2' });
    expect(f.summarize).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ steering: expect.stringContaining('VERIFIED CONTRIBUTION') }),
    );
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: RUNTIME_STATE_MESSAGE_TYPE,
        text: expect.stringContaining('VERIFIED CONTRIBUTION'),
        details: expect.objectContaining({ contributionErrors: [expect.objectContaining({ id: 'degraded' })] }),
      }),
    );
    expect(f.execution.client.notify).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
    await f.runtime.stop();
    detach();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith(undefined);
    expect(f.telemetry.shutdown).toHaveBeenCalledTimes(1);
  });
  it('stages pass one outside model context exactly once', async () => {
    const f = fixture();
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.entries.filter((entry) => entry.customType === CHECKPOINT_MESSAGE_TYPE)).toHaveLength(1);
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.state().pass).toBe(2);
    expect(f.telemetry.recordEvent).toHaveBeenCalledWith(
      'po_autocompact.checkpoint_completed',
      expect.objectContaining({
        'autocompact.model': expect.any(String),
        'autocompact.model_call_ms': expect.any(Number),
      }),
    );
    await f.emit('agent_settled');
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });
  it.each([true, false])('hands off pass one to pass two (matching prefix: %s)', async (matches) => {
    const f = fixture();
    try {
      await f.runtime.start(f.execution);
      await flush();
      expect(f.state()).toMatchObject({ version: STATE_VERSION, pass: 2 });
      const prefix = { role: 'user', content: matches ? 'keep evidence' : 'changed evidence', timestamp: 1 };
      const tail = { role: 'user', content: 'new tail', timestamp: 2 };
      f.entries.push({ type: 'message', id: 'm2', timestamp: 2, message: tail });
      f.setMessages([prefix, tail]);
      f.setTokens(800);
      f.summarize.mockResolvedValueOnce(`<shouldCompact>false</shouldCompact>\n${summary}`);
      await f.emit('turn_end');
      await flush();
      expect(f.summarize).toHaveBeenCalledTimes(2);
      const request = f.summarize.mock.calls[1]?.[1];
      expect(request?.messages).toEqual(matches ? [tail] : [prefix, tail]);
      expect(request).toMatchObject({ previousSummary: summary });
      expect(f.state().pass).toBe(3);
      expect(f.session.appendMessage).not.toHaveBeenCalled();
    } finally {
      await f.runtime.stop();
    }
  });

  it('commits canonical retained tail, label, runtime state and one idle resume', async () => {
    const f = fixture(pass2());
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    f.entries.push({
      type: 'message',
      id: 'm2',
      timestamp: 2,
      message: { role: 'user', content: 'new tail', timestamp: 2 },
    });
    f.setMessages([
      { role: 'user', content: 'keep evidence', timestamp: 1 },
      { role: 'user', content: 'new tail', timestamp: 2 },
    ]);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    const call = f.session.appendMessage.mock.calls.find(([message]) => message.type === CONTEXT_MESSAGE_TYPE)!;
    expect((call[0].details as { retainedMessages: unknown[] }).retainedMessages).toEqual([
      { role: 'user', content: 'new tail', timestamp: 2 },
    ]);
    expect(f.session.setLabel).toHaveBeenCalledTimes(1);
    // The resume instruction reaches the model; the transcript shows only the notice, never a user bubble.
    expect(f.session.admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: RESUME_MESSAGE_TYPE, details: { notice: 'Context compacted · continuing' } }),
      'steer',
      expect.stringContaining(`${RESUME_MESSAGE_TYPE}:`),
    );
    expect(f.session.appendMessage.mock.calls.some(([message]) => message.type === RUNTIME_STATE_MESSAGE_TYPE)).toBe(
      true,
    );
    expect(f.state()).toMatchObject({ cycle: 2, baselinePending: true, pass: 1 });
    const shaped = (await f.emit('context', { messages: await f.session.contextMessages() })) as {
      messages: Record<string, unknown>[];
    };
    expect(shaped.messages[0].role).toBe('compactionSummary');
    expect(shaped.messages[1].content).toBe('new tail');
    await f.runtime.stop();
  });

  it.each([
    ['a yielded approval is owed', true, true],
    ['the session started a turn mid-commit', false, false],
  ])('commits pass 2 idle but skips the resume while %s', async (_label, blocks, stayIdle) => {
    let setIdle = (_value: boolean) => {};
    const blocksAutomaticResume = vi.fn(async () => {
      setIdle(stayIdle);
      return blocks;
    });
    const f = fixture(pass2(), undefined, fakeScope([[PO_APPROVAL_CONTRACT, { blocksAutomaticResume }]]));
    setIdle = f.setIdle;
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendMessage.mock.calls.some(([message]) => message.type === CONTEXT_MESSAGE_TYPE)).toBe(true);
    expect(f.session.appendMessage.mock.calls.some(([message]) => message.type === RUNTIME_STATE_MESSAGE_TYPE)).toBe(
      true,
    );
    expect(f.state()).toMatchObject({ cycle: 2, pass: 1 });
    expect(blocksAutomaticResume).toHaveBeenCalledOnce();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it.each(['primary', 'failed', 'unavailable', 'agy', 'none', 'invalid'])(
    'handles Antigravity overflow with %s summarizer',
    async (scenario) => {
      const start = vi.fn(async () => ({
        runId: 'child',
        subscribe(listener: (event: unknown) => void) {
          listener({ state: 'completed', message: summary });
          return () => {};
        },
        dispose: vi.fn(),
      }));
      const markReported = vi.fn();
      const agy = 'antigravity-bridge/neon';
      const f = fixture(
        undefined,
        () => ({
          autocompact: { model: ['agy', 'none'].includes(scenario) ? agy : 'other/primary' },
          planning: { subagents: { model: scenario === 'none' ? agy : 'other/child' } },
        }),
        fakeScope([[PO_CHILD_SESSION_CONTRACT, { start, markReported }]]),
      );
      Object.assign(f.execution, { model: { provider: 'antigravity-bridge', id: 'neon' } });
      f.setTokens(0);
      await f.runtime.start(f.execution);
      if (scenario === 'failed') f.summarize.mockRejectedValueOnce(new Error('offline'));
      if (scenario === 'invalid') f.summarize.mockResolvedValueOnce('incomplete');
      if (scenario === 'unavailable')
        vi.mocked(f.execution.textCompletion!.available).mockImplementation((ref) => ref !== 'other/primary');
      const result = await f.emit('session_before_compact', {
        reason: 'overflow',
        preparation: { messagesToSummarize: [{ role: 'user', content: 'prefix only', timestamp: 1 }] },
      });
      if (scenario === 'none') expect(result).toEqual({ cancel: true });
      else
        expect(result).toMatchObject({
          compaction: { summary, model: scenario === 'primary' ? 'other/primary' : 'other/child' },
        });
      expect(f.summarize.mock.calls.map(([ref]) => ref)).toEqual(
        ['primary', 'failed', 'invalid'].includes(scenario) ? ['other/primary'] : [],
      );
      if (!['primary', 'none'].includes(scenario)) {
        expect(start).toHaveBeenCalledWith(
          expect.objectContaining({
            model: 'other/child',
            tools: [],
            source: { kind: 'fresh' },
            task: expect.stringContaining('prefix only'),
          }),
          expect.any(AbortSignal),
        );
        expect(markReported).toHaveBeenCalledWith('child');
      } else expect(start).not.toHaveBeenCalled();
      await f.runtime.stop();
    },
  );
  it('retires an in-flight checkpoint before summarizing only the completed tool exchange', async () => {
    const f = fixture(pass2(), () => ({ autocompact: { model: 'other/primary' } }));
    Object.assign(f.execution, { model: { provider: 'antigravity-bridge', id: 'neon' } });
    const background = deferred<string>();
    const recovery = deferred<string>();
    f.summarize.mockReturnValueOnce(background.promise).mockReturnValueOnce(recovery.promise);
    await f.runtime.start(f.execution);
    await flush();
    const exchange = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'read', arguments: {} }] },
      { role: 'toolResult', toolCallId: 't', toolName: 'read', content: [{ type: 'text', text: 'a'.repeat(190000) }] },
    ];
    const result = f.emit('session_before_compact', {
      reason: 'overflow',
      instructions: 'summarize evidence',
      preparation: { toolRecovery: true, messagesToSummarize: exchange },
    });
    await flush();
    expect(f.summarize.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(f.summarize.mock.calls[1]?.[1]).toMatchObject({
      messages: exchange,
      protocol: expect.stringContaining('## Goal'),
    });
    expect(f.summarize.mock.calls[1]?.[1]).not.toHaveProperty('previousSummary');
    const writes = f.session.appendCustomEntry.mock.calls.length;
    background.resolve('<shouldCompact>true</shouldCompact>' + summary);
    await flush();
    expect(f.session.appendCustomEntry).toHaveBeenCalledTimes(writes);
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    recovery.resolve(summary);
    expect(await result).toMatchObject({ compaction: { summary } });
    await f.runtime.stop();
  });
  it('fails closed on missing exchanges and guarded overflow rejection without leaking provider text', async () => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'other/primary' } }));
    Object.assign(f.execution, { model: { provider: 'antigravity-bridge', id: 'neon' } });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    expect(await f.emit('session_before_compact', { reason: 'overflow', preparation: { toolRecovery: true } })).toEqual(
      { cancel: true },
    );
    expect(f.summarize).not.toHaveBeenCalled();
    f.summarize.mockRejectedValueOnce(Object.assign(new Error('secret output'), { code: 'SUMMARY_INPUT_TOO_LARGE' }));
    expect(
      await f.emit('session_before_compact', {
        reason: 'overflow',
        preparation: { toolRecovery: true, messagesToSummarize: [{ role: 'toolResult', content: [] }] },
      }),
    ).toEqual({ cancel: true });
    expect(f.summarize).toHaveBeenCalledOnce();
    expect(f.execution.client.notify).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('commits a manual compaction by folding only what arrived since the staged checkpoint', async () => {
    const f = fixture();
    await f.runtime.start(f.execution);
    await flush();
    expect(f.state().pass).toBe(2);
    f.entries.push({
      type: 'message',
      id: 'm2',
      timestamp: 2,
      message: { role: 'user', content: 'new tail', timestamp: 2 },
    });
    f.setMessages([
      { role: 'user', content: 'keep evidence', timestamp: 1 },
      { role: 'user', content: 'new tail', timestamp: 2 },
    ]);
    f.summarize.mockClear();
    const result = await f.emit('session_before_compact', { reason: 'manual', instructions: 'focus on tests' });
    expect(result).toEqual({
      compaction: {
        summary,
        tokensBefore: 550,
        retainedTail: [],
        details: { readFiles: [], modifiedFiles: [] },
        source: 'po_autocompact',
        model: 'fixture/model',
      },
    });
    const [, request] = f.summarize.mock.calls[0] as unknown as [
      string,
      { messages: Record<string, unknown>[]; protocol: string; userFocus?: string; previousSummary?: string },
    ];
    expect(request.messages).toEqual([{ role: 'user', content: 'new tail', timestamp: 2 }]);
    expect(request.previousSummary).toBe(summary);
    expect(request.protocol).not.toContain('checkpoint pass');
    expect(request.userFocus).toBe('focus on tests');
    await f.runtime.stop();
  });
  const switchEvent = {
    reason: 'manual',
    instructions:
      '[po-settings-switch]' +
      JSON.stringify({
        reason: 'session_settings_change',
        from: { mode: ['plan'] },
        to: { mode: [], model: ['incoming/model'] },
        capabilities: [{ axis: 'mode', added: [], removed: ['plan'] }],
        approvedPlan: { path: 'plan.md', sha256: 'a'.repeat(64) },
      }),
  };

  it.each([
    [{}, 'outgoing/model', 'high'],
    [{ thinking: 'low' }, 'outgoing/model', 'low'],
    [{ model: 'explicit/model:medium' }, 'explicit/model', 'medium'],
    [{ model: 'explicit/model:medium', thinking: 'off' }, 'explicit/model', 'off'],
  ] as const)('routes a settings switch without planning defaults: %j', async (autocompact, model, thinkingLevel) => {
    const f = fixture(undefined, () => ({
      autocompact,
      planning: { subagents: { model: 'planner/model', thinking: 'low' } },
    }));
    f.setTokens(0);
    Object.assign(f.session, {
      readModelSettings: async () => ({ model: { provider: 'outgoing', id: 'model' }, thinkingLevel: 'high' }),
    });
    await f.runtime.start(f.execution);
    expect(await f.emit('session_before_compact', switchEvent)).toMatchObject({ compaction: { model } });
    expect(f.summarize).toHaveBeenCalledExactlyOnceWith(
      model,
      expect.objectContaining({ steering: expect.stringContaining(switchEvent.instructions), thinkingLevel }),
    );
    expect(f.summarize.mock.calls[0]?.[1]).toMatchObject({
      protocol: expect.stringContaining('## Critical Context'),
    });
    await f.runtime.stop();
  });

  it.each(['unavailable', 'failed', 'incomplete'])(
    'falls back from an %s switch summarizer without exposing provider details',
    async (failure) => {
      const f = fixture(undefined, () => ({ autocompact: { model: 'explicit/model' } }));
      f.setTokens(0);
      await f.runtime.start(f.execution);
      if (failure === 'unavailable')
        vi.mocked(f.execution.textCompletion!.available).mockImplementation((ref) => ref !== 'explicit/model');
      else if (failure === 'failed') f.summarize.mockRejectedValueOnce(new Error('private provider details'));
      else f.summarize.mockResolvedValueOnce('incomplete');
      expect(await f.emit('session_before_compact', switchEvent)).toMatchObject({
        compaction: { model: 'fixture/model' },
      });
      expect(f.summarize).toHaveBeenCalledTimes(failure === 'unavailable' ? 1 : 2);
      expect(f.execution.client.notify).not.toHaveBeenCalled();
      await f.runtime.stop();
    },
  );

  it.each([
    [{}, ['other/fast']],
    [{ model: 'fixture/pinned' }, ['fixture/pinned', 'other/fast']],
    [{ model: 'strong' }, ['fixture/strong', 'other/fast']],
    [{ model: 'fast' }, ['other/fast', 'backup/small']],
    [{ model: 'fixture/pinned' }, ['fixture/pinned', 'other/fast', 'backup/small', 'fixture/cheap', 'fixture/model']],
  ] as const)('routes switch compaction across provider quotas: %j %j', async (autocompact, expected) => {
    const tiers = {
      resolve: async ({ tier }: { tier: string }) => ({
        choices: [
          { model: tier === 'fast' ? 'other/fast' : 'fixture/strong', thinking: 'low', source: { kind: 'tier', tier } },
          { model: 'backup/small', source: { kind: 'tier', tier: 'fast' } },
          { model: 'unused/model', source: { kind: 'tier', tier: 'standard' } },
        ],
      }),
    };
    const f = fixture(undefined, () => ({ autocompact }), fakeScope([[PO_MODEL_TIERS_CONTRACT, tiers]]));
    Object.assign(f.execution.textCompletion!, { economicalSummaryModel: () => 'fixture/cheap' });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    for (let i = 1; i < expected.length; i++) f.summarize.mockRejectedValueOnce(new Error('provider quota exceeded'));
    expect(await f.emit('session_before_compact', switchEvent)).toMatchObject({
      compaction: { model: expected.at(-1) },
    });
    expect(f.summarize.mock.calls.map(([reference]) => reference)).toEqual(expected);
    if (expected.at(-1) === 'other/fast')
      expect(f.summarize.mock.calls.at(-1)?.[1]).toMatchObject({ thinkingLevel: 'low' });
    await f.runtime.stop();
  });

  it.each([true, false])(
    'bounds switch provider recovery and records the serving model: success=%s',
    async (success) => {
      const f = fixture();
      Object.assign(f.execution.textCompletion!, { economicalSummaryModel: () => 'fixture/cheap' });
      Object.assign(f.session, {
        readModelSettings: async () => ({ model: { provider: 'fixture', id: 'outgoing' }, thinkingLevel: 'low' }),
      });
      f.setTokens(0);
      await f.runtime.start(f.execution);
      const failure = Object.assign(new Error('private provider details'), { code: 'SUMMARY_PROVIDER_ERROR' });
      f.summarize.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      if (!success) f.summarize.mockRejectedValueOnce(failure);
      expect(await f.emit('session_before_compact', switchEvent)).toMatchObject(
        success ? { compaction: { model: 'fixture/outgoing' } } : { cancel: true },
      );
      expect(f.summarize.mock.calls.map(([reference]) => reference)).toEqual([
        'fixture/cheap',
        'fixture/outgoing',
        'fixture/outgoing',
      ]);
      expect(f.execution.client.notify).not.toHaveBeenCalled();
      await f.runtime.stop();
    },
  );
  it.each(['SUMMARY_INPUT_TOO_LARGE', 'AbortError'])('does not replay %s', async (reason) => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'small/model' } }));
    f.setTokens(0);
    await f.runtime.start(f.execution);
    f.summarize.mockRejectedValueOnce(Object.assign(new Error(), { name: reason, code: reason }));
    expect(await f.emit('session_before_compact', switchEvent)).toEqual({ cancel: true });
    expect(f.summarize).toHaveBeenCalledOnce();
    await f.runtime.stop();
  });
  it.each(['approved', 'manual', 'retained', 'unavailable'])('routes Antigravity Plan switches: %s', async (kind) => {
    const manual = kind === 'manual';
    const model = manual
      ? { provider: 'alias', api: 'antigravity-bridge', id: 'large' }
      : { provider: 'antigravity-bridge', id: 'large' };
    const f = fixture(undefined, () => ({
      autocompact: { model: 'small/model:medium', ...(manual ? { thinking: 'low' as const } : {}) },
    }));
    Object.assign(f.execution, { model });
    Object.assign(f.session, { readModelSettings: async () => ({ model, thinkingLevel: 'high' }) });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    const instructions =
      kind === 'approved'
        ? switchEvent.instructions
        : '[po-settings-switch]' +
          JSON.stringify({
            from: { mode: ['plan'] },
            to: { mode: kind === 'retained' ? ['plan', 'other'] : [] },
          });
    const reference = 'small/model';
    if (kind === 'unavailable')
      vi.mocked(f.execution.textCompletion!.available).mockImplementation((ref) => ref !== reference);
    const result = await f.emit('session_before_compact', { ...switchEvent, instructions });
    if (kind === 'unavailable') {
      expect(result).toMatchObject({ compaction: { model: model.provider + '/large' } });
      expect(f.summarize).toHaveBeenCalledOnce();
    } else {
      expect(result).toMatchObject({ compaction: { model: reference } });
      expect(f.summarize).toHaveBeenCalledExactlyOnceWith(
        reference,
        expect.objectContaining({ thinkingLevel: manual ? 'low' : 'medium' }),
      );
    }
    await f.runtime.stop();
  });

  it('routes an Antigravity switch through text completion only, never a planning child', async () => {
    const start = vi.fn();
    const f = fixture(
      undefined,
      () => ({ autocompact: { model: 'small/model' }, planning: { subagents: { model: 'other/child' } } }),
      fakeScope([[PO_CHILD_SESSION_CONTRACT, { start }]]),
    );
    Object.assign(f.execution, { model: { provider: 'antigravity-bridge', id: 'neon' } });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    f.summarize.mockRejectedValueOnce(new Error('offline'));
    expect(await f.emit('session_before_compact', switchEvent)).toMatchObject({
      compaction: { model: 'antigravity-bridge/neon' },
    });
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(f.summarize).toHaveBeenLastCalledWith(
      'antigravity-bridge/neon',
      expect.objectContaining({ steering: expect.stringContaining(switchEvent.instructions) }),
    );
    expect(start).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('summarizes with the fast tier model when no autocompact model is configured', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'tier/fast', thinking: 'low', source: { kind: 'tier', tier: 'fast' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const f = fixture(undefined, () => ({}), fakeScope([[PO_MODEL_TIERS_CONTRACT, tiers]]));
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await f.emit('session_before_compact', { reason: 'manual' });
    expect(tiers.resolve).toHaveBeenCalledWith(expect.objectContaining({ consumer: 'po-autocompact', tier: 'fast' }));
    expect(f.summarize.mock.calls[0]?.[0]).toBe('tier/fast');
    expect(f.summarize.mock.calls[0]?.[1]).toMatchObject({ thinkingLevel: 'low' });
    expect(tiers.report).toHaveBeenCalledWith('tier/fast', { ok: true });
    await f.runtime.stop();
  });

  it('starts the child summary on the fast tier instead of throwing without a planning model', async () => {
    const start = vi.fn(async () => {
      throw new Error('child offline');
    });
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'tier/fast', source: { kind: 'tier', tier: 'fast' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const f = fixture(
      undefined,
      () => ({}),
      fakeScope([
        [PO_CHILD_SESSION_CONTRACT, { start }],
        [PO_MODEL_TIERS_CONTRACT, tiers],
      ]),
    );
    Object.assign(f.execution, { model: { provider: 'antigravity-bridge', id: 'neon' } });
    f.summarize.mockRejectedValue(new Error('offline'));
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await f.emit('session_before_compact', { reason: 'manual' }).catch(() => undefined);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ model: 'tier/fast' }), expect.anything());
    await f.runtime.stop();
  });

  it('requests the configured tier when modes.autocompact.model is a tier name', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'tier/standard', thinking: 'medium', source: { kind: 'tier', tier: 'standard' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const f = fixture(
      undefined,
      () => ({ autocompact: { model: 'standard' } }),
      fakeScope([[PO_MODEL_TIERS_CONTRACT, tiers]]),
    );
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await f.emit('session_before_compact', { reason: 'manual' });
    expect(tiers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'po-autocompact', tier: 'standard', session: 'never' }),
    );
    expect(f.summarize.mock.calls[0]?.[0]).toBe('tier/standard');
    expect(f.summarize.mock.calls[0]?.[1]).toMatchObject({ thinkingLevel: 'medium' });
    await f.runtime.stop();
  });

  it('lets explicit modes.autocompact.thinking win over tier thinking', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'tier/strong', thinking: 'high', source: { kind: 'tier', tier: 'strong' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const f = fixture(
      undefined,
      () => ({ autocompact: { model: 'strong', thinking: 'low' } }),
      fakeScope([[PO_MODEL_TIERS_CONTRACT, tiers]]),
    );
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await f.emit('session_before_compact', { reason: 'manual' });
    expect(tiers.resolve).toHaveBeenCalledWith(expect.objectContaining({ consumer: 'po-autocompact', tier: 'strong' }));
    expect(f.summarize.mock.calls[0]?.[0]).toBe('tier/strong');
    expect(f.summarize.mock.calls[0]?.[1]).toMatchObject({ thinkingLevel: 'low' });
    await f.runtime.stop();
  });

  it('keeps a custom modes.autocompact.model as the own pin ahead of the fast tier', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'tier/fast', thinking: 'low', source: { kind: 'tier', tier: 'fast' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const f = fixture(
      undefined,
      () => ({ autocompact: { model: 'openai/gpt-5', thinking: 'medium' } }),
      fakeScope([[PO_MODEL_TIERS_CONTRACT, tiers]]),
    );
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await f.emit('session_before_compact', { reason: 'manual' });
    expect(tiers.resolve).toHaveBeenCalledWith(expect.objectContaining({ consumer: 'po-autocompact', tier: 'fast' }));
    expect(f.summarize.mock.calls[0]?.[0]).toBe('openai/gpt-5');
    expect(f.summarize.mock.calls[0]?.[1]).toMatchObject({ thinkingLevel: 'medium' });
    await f.runtime.stop();
  });

  it('resolves a tier name on the child summary path and prefers explicit thinking', async () => {
    const start = vi.fn(async () => {
      throw new Error('child offline');
    });
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'tier/standard', thinking: 'high', source: { kind: 'tier', tier: 'standard' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const f = fixture(
      undefined,
      () => ({ planning: { subagents: { model: 'standard', thinking: 'low' } } }),
      fakeScope([
        [PO_CHILD_SESSION_CONTRACT, { start }],
        [PO_MODEL_TIERS_CONTRACT, tiers],
      ]),
    );
    Object.assign(f.execution, { model: { provider: 'antigravity-bridge', id: 'neon' } });
    f.summarize.mockRejectedValue(new Error('offline'));
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await f.emit('session_before_compact', { reason: 'manual' }).catch(() => undefined);
    expect(tiers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'po-autocompact', tier: 'standard', session: 'never' }),
    );
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'tier/standard', thinking: 'low' }),
      expect.anything(),
    );
    await f.runtime.stop();
  });
  it('reports an incomplete manual checkpoint before the host falls back', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    f.summarize.mockResolvedValueOnce('incomplete');
    await expect(f.emit('session_before_compact', { reason: 'manual' })).rejects.toThrow('incomplete checkpoint');
    expect(f.execution.client.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('manual compaction failed'), level: 'error' }),
    );
    await f.runtime.stop();
  });
  it('leaves manual compaction to the host when no checkpoint is applied', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = fixture();
    await f.runtime.start(f.execution);
    expect(await f.emit('session_before_compact', { reason: 'manual' })).toBeUndefined();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it.each([1, 2])('reconciles a native cut before the pass %i checkpoint is applied', async (pass) => {
    const f = fixture(pass === 2 ? pass2() : undefined);
    const completion = deferred<string>();
    f.summarize.mockImplementationOnce(() => completion.promise);
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ pass, phase: 'checkpoint_pending' });
    f.entries.push({ type: 'compaction', id: 'cut', timestamp: 2, summary, tokensBefore: 100 });
    f.setMessages([{ role: 'compactionSummary', summary }]);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.state()).toMatchObject({
      phase: 'waiting',
      cycle: 2,
      baselinePending: true,
      invalidAttempts: 0,
      nativeLastCompactionId: 'cut',
    });
    expect(f.session.appendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: CONTEXT_MESSAGE_TYPE }));
    expect(f.entries.some((entry) => entry.customType === CHECKPOINT_MESSAGE_TYPE)).toBe(false);
    expect(f.execution.client.notify).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'error' }));
    const writes = f.entries.length;
    await f.emit('session_compact', { status: 'completed', entryId: 'cut' });
    expect(f.entries).toHaveLength(writes);
    expect(f.session.setLabel).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });

  it.each([false, true])('refuses edited evidence and retries on a new leaf (prior cut: %s)', async (priorCut) => {
    const f = fixture(pass2());
    if (priorCut) f.entries.unshift({ type: 'compaction', id: 'old', timestamp: 0, summary, tokensBefore: 100 });
    const completion = deferred<string>();
    f.summarize.mockImplementationOnce(() => completion.promise);
    await f.runtime.start(f.execution);
    f.setMessages([{ role: 'user', content: 'edited evidence', timestamp: 1 }]);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.state()).toMatchObject({ invalidAttempts: 1, checkpointQueue: [2], phase: 'waiting' });
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'evidence_changed' }),
    );
    await f.emit('agent_settled');
    expect(f.summarize).toHaveBeenCalledTimes(1);
    f.entries.push({
      type: 'message',
      id: 'm2',
      timestamp: 2,
      message: { role: 'user', content: 'next', timestamp: 2 },
    });
    f.summarize.mockResolvedValue(`<shouldCompact>false</shouldCompact>\n${summary}`);
    await f.emit('agent_settled');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(f.state().pass).toBe(3);
    await f.runtime.stop();
  });
  it('recovers model setup failures instead of leaving a checkpoint pending forever', async () => {
    const f = fixture(pass2());
    f.execution.session.readModelSettings = vi.fn(async () => {
      throw new Error('model settings unavailable');
    });
    await expect(f.runtime.start(f.execution)).resolves.toBeUndefined();
    await flush();
    expect(f.state()).toMatchObject({ phase: 'waiting', invalidAttempts: 1, checkpointQueue: [2] });
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    expect(f.execution.client.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Couldn't shorten the conversation.", level: 'error' }),
    );
    expect(f.summarize).not.toHaveBeenCalled();
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'configuration' }),
    );
    await f.runtime.stop();
  });
  it('waits for the summary model to become available instead of spending an attempt', async () => {
    const f = fixture();
    const available = vi.mocked(f.execution.textCompletion!.available);
    available.mockReturnValue(false);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).not.toHaveBeenCalled();
    expect(f.execution.client.notify).not.toHaveBeenCalled();
    expect(f.telemetry.recordError).not.toHaveBeenCalled();
    available.mockReturnValue(true);
    await f.emit('agent_settled');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });
  it('recovers failed summaries without repeating the same leaf', async () => {
    const f = fixture();
    f.summarize.mockRejectedValue(
      Object.assign(new Error('provider failed'), { code: 'SUMMARY_PROVIDER_ERROR', unavailable: true }),
    );
    await f.runtime.start(f.execution);
    await flush();
    expect(f.state()).toMatchObject({ invalidAttempts: 1, phase: 'waiting', checkpointQueue: [1] });
    await f.emit('agent_settled');
    expect(f.summarize).toHaveBeenCalledTimes(1);
    // Only an explicit provider failure triggers the provider notice.
    expect(f.execution.client.notify).toHaveBeenCalledWith({
      body: "Couldn't shorten the conversation: the model provider was unavailable.",
      localization: {
        body: {
          key: 'autocompact.notice.providerUnavailable',
          fallback: "Couldn't shorten the conversation: the model provider was unavailable.",
        },
      },
      level: 'error',
    });
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.checkpointFailed,
      expect.objectContaining({ message: 'SUMMARY_PROVIDER_ERROR' }),
      expect.any(Object),
    );
    await f.runtime.stop();
  });
  it('falls back to the session model when the configured summary model fails at runtime', async () => {
    const f = fixture(undefined, () => ({
      autocompact: { enabled: true, model: 'openai-codex/gpt-6-luna:high' },
    }));
    f.summarize.mockImplementation(async (ref) => {
      if (ref === 'openai-codex/gpt-6-luna') {
        throw new Error('OAuth refresh failed for openai-codex (401)');
      }
      return summary;
    });
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(f.summarize.mock.calls[0]?.[0]).toBe('openai-codex/gpt-6-luna');
    expect(f.summarize.mock.calls[1]?.[0]).toBe('fixture/model');
    expect(f.execution.client.notify).not.toHaveBeenCalled();
    expect(f.state()).toMatchObject({ pass: 2, phase: 'waiting', invalidAttempts: 0 });
    await f.runtime.stop();
  });
  it.each([
    ['PRIVATE_CODE', 'summary', 'SUMMARY_FAILED'],
    ['ETIMEDOUT', 'timeout', 'SUMMARY_TIMEOUT'],
    ['SUMMARY_PROVIDER_ERROR', 'provider', 'SUMMARY_PROVIDER_ERROR'],
    ['SUMMARY_CONFIGURATION_ERROR', 'configuration', 'SUMMARY_CONFIGURATION_ERROR'],
    ['SUMMARY_EMPTY', 'empty_checkpoint', 'SUMMARY_EMPTY'],
  ])('keeps %s summary failures private', async (code, kind, reason) => {
    const f = fixture();
    f.summarize.mockRejectedValue(Object.assign(new Error('private prompt'), { code }));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.execution.client.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Couldn't shorten the conversation." }),
    );
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.checkpointFailed,
      expect.objectContaining({ message: reason }),
      expect.objectContaining({ 'failure.phase': 'summary', 'failure.kind': kind, 'failure.reason': reason }),
    );
    await f.runtime.stop();
  });
  it('does not spend the last attempt or call a fallback after permit revocation', async () => {
    const f = fixture({ ...createInitialState(), invalidAttempts: 2 }, () => ({
      autocompact: { model: 'other/summary' },
    }));
    f.summarize.mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'SUMMARY_ATTEMPT_REVOKED' }));
    await f.runtime.start(f.execution);
    await flush();
    await f.emit('agent_settled');
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.state()).toMatchObject({
      phase: 'waiting',
      invalidAttempts: 2,
      exhaustedPasses: [],
      checkpointQueue: [1],
    });
    expect(f.execution.client.notify).not.toHaveBeenCalled();
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.checkpointFailed,
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'cancelled', 'autocompact.checkpoint.exhausted': false }),
    );
    await f.runtime.stop();
  });
  it('keeps completed work when checkpoint event reporting fails', async () => {
    const f = fixture();
    vi.mocked(f.telemetry.recordEvent).mockRejectedValue(new Error('sink down'));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.state()).toMatchObject({ phase: 'waiting', pass: 2, invalidAttempts: 0 });
    await f.runtime.stop();
  });
  it('recovers oversized non-planning checkpoints by rolling the prefix into the tail', async () => {
    const f = fixture();
    f.setMessages(['first', 'second'].map((content, timestamp) => ({ role: 'user', content, timestamp })));
    f.summarize.mockRejectedValueOnce(Object.assign(new RangeError(), { code: 'SUMMARY_INPUT_TOO_LARGE' }));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(3);
    expect(f.summarize.mock.calls[2]?.[1]).toMatchObject({
      previousSummary: expect.any(String),
      messages: [expect.objectContaining({ content: 'second' })],
    });
    expect(f.state()).toMatchObject({ phase: 'waiting', pass: 2, invalidAttempts: 0 });
    await f.runtime.stop();
  });
  it('notifies once across repeated provider failures until a checkpoint succeeds', async () => {
    const f = fixture({ ...pass2(), checkpointQueue: [2, 3] });
    f.summarize.mockRejectedValue(
      Object.assign(new Error('provider failed'), { code: 'SUMMARY_PROVIDER_ERROR', unavailable: true }),
    );
    await f.runtime.start(f.execution);
    await flush();
    for (let index = 0; index < 5; index += 1) {
      f.entries.push({
        type: 'message',
        id: `turn-${index}`,
        timestamp: 1,
        message: { role: 'user', content: `t${index}`, timestamp: 1 },
      });
      await f.emit('turn_end');
      await flush();
    }
    expect(f.summarize).toHaveBeenCalledTimes(6);
    expect(f.execution.client.notify).toHaveBeenCalledTimes(1);
    expect(f.telemetry.recordError).toHaveBeenCalledTimes(6);
    await f.runtime.stop();
  });
  it('exhausts invalid output at the unchanged attempt budget', async () => {
    const f = fixture({ ...createInitialState(), invalidAttempts: 2 });
    f.summarize.mockResolvedValue('invalid');
    await f.runtime.start(f.execution);
    await flush();
    expect(f.state()).toMatchObject({ invalidAttempts: 0, exhaustedPasses: [1], checkpointQueue: [] });
    await f.runtime.stop();
  });
  it.each(['failed', 'aborted'])('does not reset on %s native compaction', async (status) => {
    const f = fixture();
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    const before = structuredClone(f.state());
    await f.emit('session_compact', { status, entryId: 'c1' });
    expect(f.state()).toEqual(before);
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toEqual({ cancel: true });
    const stopped = f.runtime.stop();
    completion.resolve(summary);
    await stopped;
  });
  it('allows manual compaction during a checkpoint and discards its delayed summary', async () => {
    const f = fixture(pass2());
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    const signal = (f.summarize.mock.calls[0] as unknown as [string, { signal: AbortSignal }])[1].signal;
    f.summarize.mockResolvedValueOnce(summary);
    expect(await f.emit('session_before_compact', { reason: 'manual' })).toMatchObject({ compaction: { summary } });
    f.entries.push({
      type: 'compaction',
      id: 'manual',
      timestamp: 2,
      summary: 'manual summary',
      retainedTail: [],
      tokensBefore: 550,
    });
    await f.emit('session_compact', { status: 'completed', reason: 'manual', entryId: 'manual' });
    expect(signal.aborted).toBe(true);
    expect(f.state()).toMatchObject({ cycle: 2, phase: 'waiting', baselinePending: true });
    const writes = f.session.appendCustomEntry.mock.calls.length;
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendCustomEntry).toHaveBeenCalledTimes(writes);
    expect(f.session.appendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: CONTEXT_MESSAGE_TYPE }));
    await f.runtime.stop();
  });
  it('ignores historical or mismatched successes, processes latest durable success once', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    f.entries.push({ type: 'compaction', id: 'c1', timestamp: 2, summary: 'old', retainedTail: [], tokensBefore: 10 });
    f.entries.push({
      type: 'compaction',
      id: 'c2',
      timestamp: 3,
      summary: 'current',
      retainedTail: [],
      tokensBefore: 20,
    });
    await f.emit('session_compact', { status: 'completed', entryId: 'c1' });
    expect(f.session.setLabel).not.toHaveBeenCalled();
    await f.emit('session_compact', { status: 'completed', entryId: 'c2' });
    expect(f.state()).toMatchObject({ cycle: 2, baselinePending: true });
    await f.emit('session_compact', { status: 'completed', entryId: 'c2' });
    expect(f.state().cycle).toBe(2);
    await f.runtime.stop();
  });
  it('does not apply a delayed summary after navigation', async () => {
    const f = fixture();
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    f.setTokens(0);
    f.entries.splice(0, f.entries.length, {
      type: 'message',
      id: 'branch2',
      timestamp: 2,
      message: { role: 'user', content: 'branch', timestamp: 2 },
    });
    f.setMessages([{ role: 'user', content: 'branch', timestamp: 2 }]);
    await f.emit('session_tree', { status: 'completed' });
    const writes = f.session.appendCustomEntry.mock.calls.length;
    completion.resolve(summary);
    await flush();
    expect(f.session.appendCustomEntry.mock.calls.length).toBe(writes);
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('drains late completion on disposal without late appends or labels', async () => {
    const f = fixture(pass2());
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    const writes = f.session.appendCustomEntry.mock.calls.length;
    const stopped = f.runtime.stop();
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await stopped;
    expect(f.session.appendCustomEntry.mock.calls.length).toBe(writes);
    expect(f.session.setLabel).not.toHaveBeenCalled();
    await f.emit('agent_settled');
    expect(f.summarize).toHaveBeenCalledTimes(1);
  });
  it.each(['staged', 'committed'])('recovers %s artifacts only after the saved state', async (kind) => {
    const requestId = 'recover';
    const f = fixture({
      ...pass2(),
      phase: 'checkpoint_ready',
      requestId,
      snapshotLeafId: 'm1',
      pendingCheckpoint: summary,
    });
    f.setTokens(0);
    const artifact =
      kind === 'staged'
        ? {
            type: 'custom',
            id: 'artifact',
            customType: CHECKPOINT_MESSAGE_TYPE,
            data: { version: STATE_VERSION, requestId, cycle: 1, pass: 2, summary },
          }
        : {
            type: 'message',
            id: 'artifact',
            message: {
              role: 'custom',
              customType: CONTEXT_MESSAGE_TYPE,
              content: summary,
              details: {
                readFiles: [],
                modifiedFiles: [],
                retainedMessages: [],
                poAutocompact: {
                  version: STATE_VERSION,
                  requestId,
                  cycle: 1,
                  pass: 2,
                  snapshotLeafId: 'm1',
                  tokensBefore: 500,
                },
              },
            },
          };
    f.entries.push(artifact);
    await f.runtime.start(f.execution);
    expect(f.summarize).not.toHaveBeenCalled();
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.state()).toMatchObject(kind === 'staged' ? { pass: 3, phase: 'waiting' } : { cycle: 2, phase: 'waiting' });
    await f.runtime.stop();
  });

  it('does not recover a staged artifact before the saved state boundary', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = fixture({
      ...pass2(),
      phase: 'checkpoint_ready',
      requestId: 'old',
      snapshotLeafId: 'm1',
      pendingCheckpoint: summary,
    });
    f.entries.unshift({
      type: 'custom',
      id: 'old-artifact',
      customType: CHECKPOINT_MESSAGE_TYPE,
      data: { version: STATE_VERSION, requestId: 'old', cycle: 1, pass: 2, summary },
    });
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ pass: 2, phase: 'waiting', checkpointQueue: [2] });
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('recovers a native cut between the snapshot leaf and newer ready state exactly once', async () => {
    const f = fixture({
      ...pass2(),
      phase: 'checkpoint_ready',
      requestId: 'resumed',
      snapshotLeafId: 'm1',
      pendingCheckpoint: summary,
    });
    f.entries.splice(1, 0, { type: 'compaction', id: 'cut', timestamp: 2, summary, tokensBefore: 100 });
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ cycle: 2, baselinePending: true, nativeLastCompactionId: 'cut' });
    await f.runtime.start(f.execution);
    expect(f.state().cycle).toBe(2);
    expect(f.session.setLabel).toHaveBeenCalledTimes(1);
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('retains native compaction deduplication from the state snapshot', async () => {
    const f = fixture({ ...createInitialState(), cycle: 2, baselinePending: true, nativeLastCompactionId: 'cut' });
    f.setTokens(0);
    f.entries.push({ type: 'compaction', id: 'cut', timestamp: 3, summary: 'already processed', tokensBefore: 100 });
    await f.runtime.start(f.execution);
    await f.emit('session_compact', { status: 'completed', entryId: 'cut' });
    expect(f.session.setLabel).not.toHaveBeenCalled();
    expect(f.session.appendCustomEntry).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('restores canonical ready state across resume', async () => {
    const f = fixture({
      ...pass2(),
      phase: 'checkpoint_ready',
      requestId: 'resumed',
      snapshotLeafId: 'm1',
      snapshotTokens: 500,
      pendingCheckpoint: `<shouldCompact>true</shouldCompact>\n${summary}`,
      nativeSnapshot: [{ role: 'user', content: 'keep evidence', timestamp: 1 }],
    });
    await f.runtime.start(f.execution);
    expect(f.session.appendMessage).toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('snapshot-free pending state regenerates safely on the same leaf', async () => {
    const f = fixture({
      ...pass2(),
      phase: 'checkpoint_ready',
      requestId: 'legacy',
      snapshotLeafId: 'm1',
      pendingCheckpoint: `<shouldCompact>true</shouldCompact>\n${summary}`,
    });
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.state()).toMatchObject({ phase: 'checkpoint_pending', invalidAttempts: 0, checkpointQueue: [2] });
    const stopped = f.runtime.stop();
    completion.resolve(summary);
    await stopped;
  });
  it('persists checkpoint metadata without copies of the canonical context', async () => {
    const f = fixture();
    f.setMessages(
      Array.from({ length: 800 }, (_, timestamp) => ({ role: 'user', content: 'evidence'.repeat(100), timestamp })),
    );
    await f.runtime.start(f.execution);
    await flush();
    for (const [type, data] of f.session.appendCustomEntry.mock.calls) {
      if (type !== STATE_CUSTOM_TYPE) continue;
      expect(data).not.toHaveProperty('nativeSnapshot');
      expect(data).not.toHaveProperty('nativePreviousSnapshot');
      expect(JSON.stringify(data).length).toBeLessThan(2000);
    }
    await f.runtime.stop();
  });
  it.each([false, true])('recovers when pending persistence fails (report write fails: %s)', async (reportFails) => {
    const f = fixture();
    const error = new Error('state write failed');
    f.session.appendCustomEntry.mockRejectedValueOnce(error);
    if (reportFails) f.session.appendCustomEntry.mockRejectedValueOnce(error);
    await expect(f.runtime.start(f.execution)).resolves.toBeUndefined();
    expect(f.summarize).not.toHaveBeenCalled();
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'persistence' }),
    );
    await f.emit('turn_end');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.state()).toMatchObject({ phase: 'waiting', pass: 2 });
    await f.runtime.stop();
  });
  it.each(['persistence', 'canonical'])(
    'recovers from %s failure even when both reporting sinks reject',
    async (source) => {
      const f = fixture();
      const error = new Error('Message data exceeds the serialization limit.');
      if (source === 'canonical') f.session.contextMessages.mockRejectedValueOnce(error);
      else f.session.appendCustomEntry.mockRejectedValueOnce(error);
      // The fallback persistence and both reporting sinks also fail.
      f.session.appendCustomEntry.mockRejectedValueOnce(error);
      vi.spyOn(f.execution.client, 'notify').mockImplementation(() => {
        throw new Error('notification unavailable');
      });
      vi.mocked(f.telemetry.recordError).mockRejectedValue(new Error('telemetry unavailable'));
      await expect(f.runtime.start(f.execution)).resolves.toBeUndefined();
      expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
      expect(f.telemetry.recordError).toHaveBeenCalledTimes(2);
      await f.emit('turn_end');
      await flush();
      expect(f.summarize).toHaveBeenCalledTimes(1);
      expect(f.state().phase).toBe('waiting');
      await f.runtime.stop();
    },
  );
  it('degrades to native compaction after canonical reads fail and retries when they recover', async () => {
    const f = fixture();
    f.session.contextMessages.mockRejectedValueOnce(new Error('Message data exceeds the serialization limit.'));
    await expect(f.runtime.start(f.execution)).resolves.toBeUndefined();
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.emit('agent_settled');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });
  it('exhausts the selected pass on persistent canonical failures without repeating notifications forever', async () => {
    const f = fixture({ ...pass2(), checkpointQueue: [2, 3] });
    const failure = 'Message data exceeds the serialization limit.';
    f.session.contextMessages.mockRejectedValue(new Error(failure));
    await f.runtime.start(f.execution);
    for (let attempt = 1; attempt < 6; attempt += 1) await f.emit('turn_end');
    expect(f.execution.client.notify).toHaveBeenCalledTimes(1);
    expect(f.execution.client.notify).toHaveBeenCalledWith({
      body: "Couldn't shorten the conversation.",
      localization: {
        body: { key: 'autocompact.notice.shortenFailed', fallback: "Couldn't shorten the conversation." },
      },
      level: 'error',
    });
    expect(f.state()).toMatchObject({ exhaustedPasses: [2, 3], checkpointQueue: [], invalidAttempts: 0 });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await f.emit('turn_end');
      await f.emit('agent_settled');
    }
    expect(f.execution.client.notify).toHaveBeenCalledTimes(1);
    expect(f.session.contextMessages).toHaveBeenCalledTimes(6);
    expect(f.summarize).not.toHaveBeenCalled();
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.runtime.stop();
  });
  it('does not retry unchanged oversized summary input but reconsiders changed evidence', async () => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'other/summary' } }));
    const failure = Object.assign(new RangeError('Summary input exceeds the serialization limit.'), {
      code: 'SUMMARY_INPUT_TOO_LARGE',
      phase: 'summary_input',
      size: 17 * 1024 * 1024,
      limit: 16 * 1024 * 1024,
    });
    f.summarize.mockRejectedValueOnce(failure);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.summarize).toHaveBeenCalledWith('other/summary', expect.anything());
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    for (let index = 0; index < 4; index += 1) {
      f.entries.push({ type: 'custom', customType: 'unchanged-context', id: `leaf-${index}`, data: {} });
      await f.emit('turn_end');
      await f.emit('agent_settled');
      await flush();
    }
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.execution.client.notify).toHaveBeenCalledTimes(1);
    expect(f.execution.client.notify).toHaveBeenCalledWith({
      body: "Couldn't shorten the conversation.",
      localization: {
        body: { key: 'autocompact.notice.shortenFailed', fallback: "Couldn't shorten the conversation." },
      },
      level: 'error',
    });
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.checkpointFailed,
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'validation', 'failure.reason': 'SUMMARY_INPUT_TOO_LARGE' }),
    );
    f.setMessages([{ role: 'user', content: 'Changed evidence', timestamp: 2 }]);
    f.entries.push({
      type: 'message',
      id: 'changed',
      message: { role: 'user', content: 'Changed evidence', timestamp: 2 },
    });
    await f.emit('turn_end');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(2);
    await f.runtime.stop();
  });
  it('retries boundary registration after a failed navigation restore without accepting stale work', async () => {
    const f = fixture();
    const registration = vi.spyOn(f.session, 'registerCheckpointBoundary');
    registration.mockImplementationOnce(() => {
      throw new Error('boundary unavailable');
    });
    await f.emit('session_tree', { status: 'started' });
    await expect(f.emit('session_tree', { status: 'completed' })).resolves.toBeUndefined();
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.emit('agent_settled');
    await flush();
    expect(registration).toHaveBeenCalledTimes(2);
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });
  it('does not work with disabled config or queued input', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = fixture();
    await f.runtime.start(f.execution);
    expect(f.summarize).not.toHaveBeenCalled();
    config.mockReturnValue({ modes: {} });
    f.setPending(true);
    await f.emit('agent_settled');
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('never vetoes native compaction while waiting for a post-compaction baseline', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = fixture({ ...createInitialState(), baselinePending: true });
    await f.runtime.start(f.execution);
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    expect(f.summarize).not.toHaveBeenCalled();
    config.mockReturnValue({ modes: {} });
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.runtime.stop();
  });
  it('finishes already ready checkpoints while disabled but never vetoes native recovery', async () => {
    config.mockReturnValue({ modes: { autocompact: { enabled: false } } });
    const f = fixture({
      ...pass2(),
      phase: 'checkpoint_ready',
      requestId: 'disabled-ready',
      snapshotLeafId: 'm1',
      pendingCheckpoint: `<shouldCompact>true</shouldCompact>\n${summary}`,
      nativeSnapshot: [{ role: 'user', content: 'keep evidence', timestamp: 1 }],
    });
    await f.runtime.start(f.execution);
    expect(f.session.appendMessage).toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.runtime.stop();
  });
  it('suspends from navigation start and recovers after failed navigation', async () => {
    const f = fixture();
    const completion = deferred<string>();
    f.summarize.mockImplementationOnce(() => completion.promise);
    await f.runtime.start(f.execution);
    await f.emit('session_tree', { status: 'started' });
    const writes = f.session.appendCustomEntry.mock.calls.length;
    completion.resolve(summary);
    await flush();
    await f.emit('agent_settled');
    expect(f.session.appendCustomEntry.mock.calls.length).toBe(writes);
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.emit('session_tree', { status: 'failed' });
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(f.state().phase).toBe('waiting');
    await f.runtime.stop();
  });
  it('preserves the latest plan in runtime recovery after native compaction', async () => {
    const f = fixture();
    f.setTokens(0);
    f.entries.push({
      type: 'custom',
      id: 'plan',
      customType: PLAN_DOCUMENT_ENTRY,
      data: { path: '/plan.md', content: 'plan' },
    });
    await f.runtime.start(f.execution);
    f.entries.push({ type: 'compaction', id: 'cut', timestamp: 2, summary: 'old', tokensBefore: 100 });
    await f.emit('session_compact', { status: 'completed', entryId: 'cut' });
    expect(f.session.appendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: RUNTIME_STATE_MESSAGE_TYPE,
        details: expect.objectContaining({ planPath: '/plan.md' }),
      }),
    );
    await f.runtime.stop();
  });

  it('stops context reads at native compaction without materializing the branch', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    f.session.entries.mockClear();
    let visited = 0;
    f.session.entriesNewestFirst.mockImplementationOnce(async function* () {
      visited++;
      yield { type: 'message', id: 'new', timestamp: 3, message: { role: 'user', content: 'tail', timestamp: 3 } };
      visited++;
      yield { type: 'compaction', id: 'cut', timestamp: 2, summary: 'old' };
      throw new Error('Read crossed the context boundary');
    });
    expect(await f.emit('context', { messages: [] })).toBeUndefined();
    expect(visited).toBe(2);
    expect(f.session.entries).not.toHaveBeenCalled();
    expect(f.telemetry.recordError).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('reuses only a known prefix and detects appended boundaries and branch changes', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await flush();
    for (let i = 0; i < 1000; i++) f.entries.push({ type: 'custom', customType: 'journal', id: String(i) });
    let visited = 0;
    f.session.entriesNewestFirst.mockImplementation(async function* () {
      for (const row of f.entries.toReversed()) {
        visited++;
        yield row;
      }
    });
    const context = () => f.emit('context', { messages: [] });
    await context();
    expect(visited).toBeGreaterThan(1000);
    visited = 0;
    await context();
    expect(visited).toBe(1);
    f.entries.push({ type: 'custom', id: 'tail', customType: 'journal' });
    await context();
    expect(visited).toBe(3);
    Object.assign(f.session, { conversationId: 'other' });
    await context();
    expect(visited).toBeGreaterThan(1000);
    f.session.customSnapshot.mockClear();
    f.entries.push({ type: 'compaction', id: 'cut', timestamp: 2, summary: 'new' });
    await context();
    expect(f.session.customSnapshot).toHaveBeenCalledWith(ANCHOR_CUSTOM_TYPE);
    f.entries.push({
      type: 'message',
      id: 'bad',
      message: { role: 'custom', customType: CONTEXT_MESSAGE_TYPE, content: 'bad' },
    });
    await context();
    expect(f.telemetry.recordError).toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('records slow native context hooks with the existing telemetry threshold', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    f.session.entriesNewestFirst.mockImplementationOnce(async function* () {
      await new Promise((resolve) => setTimeout(resolve, 30));
      yield* f.entries.toReversed();
    });
    await f.emit('context', { messages: [] });
    expect(f.telemetry.recordWarning).toHaveBeenCalledWith(
      'po_autocompact.context_hook_slow',
      undefined,
      expect.objectContaining({
        hook_ms: expect.any(Number),
        branch_ms: expect.any(Number),
        branch_visited: expect.any(Number),
        prefix_reused: false,
      }),
    );
    await f.runtime.stop();
  });
  it('honors summarization model, thinking and previous summary', async () => {
    config.mockReturnValue({ modes: { autocompact: { model: 'other/summary:high', thinking: 'low' } } });
    const f = fixture(pass2());
    f.entries.push({
      type: 'custom',
      id: 'checkpoint',
      timestamp: 1,
      customType: CHECKPOINT_MESSAGE_TYPE,
      data: { summary },
    });
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledWith(
      'other/summary',
      expect.objectContaining({ previousSummary: summary, thinkingLevel: 'low' }),
    );
    await f.runtime.stop();
  });
  it('waits for measured post-compaction usage before baseline reset', async () => {
    const f = fixture({ ...createInitialState(), baselinePending: true });
    await f.runtime.start(f.execution);
    expect(f.summarize).not.toHaveBeenCalled();
    f.entries.push({
      type: 'message',
      id: 'assistant',
      timestamp: 2,
      message: {
        role: 'assistant',
        stopReason: 'stop',
        usage: { totalTokens: 50 },
        content: [{ type: 'text', text: 'done' }],
      },
    });
    await f.emit('agent_settled');
    expect(f.state()).toMatchObject({ baselinePending: false, baselineTokens: 550 });
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('applies a busy ready summary only after tool results and does not wake a second run', async () => {
    const f = fixture(pass2());
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    f.setIdle(false);
    await f.runtime.start(f.execution);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    await f.emit('turn_end', { toolResults: [{}] });
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    await f.flushBoundary();
    expect(f.session.appendMessage).toHaveBeenCalled();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('mirrors staged and committed history into the session artifact folder', async () => {
    const f = fixture();
    await f.runtime.start(f.execution);
    // The mirror does real file I/O behind the queue, so wait for it rather than a fixed tick count.
    await vi.waitFor(() => expect(readFileSync(f.history('in-epoch/checkpoint-1.md'), 'utf8')).toContain(summary));
    const result = (await f.emit('session_before_compact', { reason: 'manual' })) as {
      compaction: { summary: string };
    };
    f.entries.push({
      type: 'compaction',
      id: 'n1',
      timestamp: 3,
      summary: result.compaction.summary,
      tokensBefore: 550,
      retainedTail: [],
    });
    await f.emit('session_compact', { status: 'completed', entryId: 'n1', reason: 'manual' });
    await vi.waitFor(() =>
      expect(readFileSync(f.history('epoch-1/summary.md'), 'utf8')).toContain('entryId: "n1"\nsource: "compact"'),
    );
    expect(existsSync(f.history('epoch-1/checkpoint-1.md'))).toBe(true);
    await vi.waitFor(() => expect(existsSync(f.history('in-epoch'))).toBe(false));
    expect(f.execution.client.notify).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
  it('notifies once and preserves compaction state even when history failure telemetry rejects', async () => {
    const f = fixture();
    vi.mocked(f.telemetry.recordWarning).mockRejectedValueOnce(new Error('telemetry offline'));
    writeFileSync(path.join(f.home, 'blocked'), '');
    (f.execution as { environment: Record<string, string> }).environment = {
      HOME: f.home,
      PI_CODING_AGENT_DIR: path.join(f.home, 'blocked', 'agent'),
    };
    await f.runtime.start(f.execution);
    await vi.waitFor(() => expect(f.telemetry.recordWarning).toHaveBeenCalledTimes(1));
    expect(f.state().pass).toBe(2);
    await f.emit('session_tree', { status: 'started' });
    await f.emit('session_tree', { status: 'completed' });
    await vi.waitFor(() => expect(f.telemetry.recordWarning).toHaveBeenCalledTimes(2));
    expect(f.telemetry.recordWarning).toHaveBeenCalledWith(
      'po_autocompact.history_write_failed',
      expect.any(Error),
      expect.any(Object),
    );
    expect(f.execution.client.notify).toHaveBeenCalledTimes(1);
    expect(f.execution.client.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('could not save compaction history'), level: 'warning' }),
    );
    expect(f.state()).toMatchObject({ pass: 2, phase: 'waiting', invalidAttempts: 0 });
    await f.runtime.stop();
  });
});

describe('native autocompact admitted configuration', () => {
  const unavailable = () =>
    vi.fn<AdmittedModes>(() => {
      throw new Error('Autocompact requires injected session configuration.');
    });
  const configurationNotices = (f: ReturnType<typeof fixture>) =>
    vi
      .mocked(f.execution.client.notify)
      .mock.calls.filter(([notice]) => String((notice as { body: string }).body).includes('configuration'));

  it('follows the admitted disable flag, re-reading it on every hook and never the config files', async () => {
    // The files would enable compaction; only the admitted snapshot says otherwise.
    const modes = vi.fn<AdmittedModes>(() => ({ autocompact: { enabled: false } }));
    const f = fixture(undefined, modes);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).not.toHaveBeenCalled();

    modes.mockReturnValue({ autocompact: { enabled: true } });
    await f.emit('agent_settled');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);

    modes.mockReturnValue({ autocompact: { enabled: false } });
    expect(await f.emit('session_before_compact', { reason: 'manual' })).toBeUndefined();
    expect(config).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('uses the suffix before session thinking but not on the session retry', async () => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'other/path/summary:high' } }));
    f.execution.session.readModelSettings = async () => ({ thinkingLevel: 'low' as const });
    f.summarize.mockRejectedValueOnce(new Error('unavailable'));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(f.summarize).toHaveBeenNthCalledWith(
      1,
      'other/path/summary',
      expect.objectContaining({ thinkingLevel: 'high' }),
    );
    expect(f.summarize).toHaveBeenNthCalledWith(2, 'fixture/model', expect.objectContaining({ thinkingLevel: 'low' }));
    await f.runtime.stop();
  });

  it('summarizes with the admitted model and thinking level', async () => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'other/summary:high', thinking: 'low' } }));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledWith('other/summary', expect.objectContaining({ thinkingLevel: 'low' }));
    expect(config).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('falls back to the admitted planning subagent model when autocompact names none', async () => {
    const f = fixture(undefined, () => ({ planning: { subagents: { model: 'planner/summary', thinking: 'medium' } } }));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledWith('planner/summary', expect.objectContaining({ thinkingLevel: 'medium' }));
    await f.runtime.stop();
  });

  it('honors admitted pass ratios and picks up a changed ratio on the next hook', async () => {
    const modes = vi.fn<AdmittedModes>(() => ({
      autocompact: { thresholds: { pass1: 0.9, pass2: 0.95, pass3: 0.99 } },
    }));
    const f = fixture(undefined, modes);
    await f.runtime.start(f.execution);
    await flush();
    // 550 of 1000 is above the default first rung but below the admitted one.
    expect(f.summarize).not.toHaveBeenCalled();

    modes.mockReturnValue({ autocompact: { thresholds: { pass1: 0.5 } } });
    await f.emit('agent_settled');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(config).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it.each([
    ['the running model', 'fixture/model', 1],
    ['another model', 'elsewhere/*', 0],
  ])('applies admitted per-model token overrides only to %s', async (_name, pattern, calls) => {
    const f = fixture(undefined, () => ({
      autocompact: {
        thresholds: { pass1: 0.9, pass2: 0.95, pass3: 0.99 },
        overrides: [{ model: pattern, tokens: { pass1: 250 } }],
      },
    }));
    // 300 is below every ratio rung; only a matching absolute checkpoint can fire the first pass.
    f.setTokens(300);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(calls);
    await f.runtime.stop();
  });

  it('fails closed and says so once while no configuration is admitted, then recovers when it arrives', async () => {
    const modes = unavailable();
    const f = fixture(undefined, modes);
    await f.runtime.start(f.execution);
    await flush();
    // Without the file or the snapshot, a disable could be hidden: leave compaction to the host.
    expect(f.summarize).not.toHaveBeenCalled();
    expect(config).not.toHaveBeenCalled();
    expect(await f.emit('session_before_compact', { reason: 'manual' })).toBeUndefined();
    expect(await f.emit('session_before_compact', { reason: 'threshold' })).toBeUndefined();
    await f.emit('agent_settled');
    expect(configurationNotices(f)).toHaveLength(1);
    expect(configurationNotices(f)[0]![0]).toMatchObject({ level: 'warning' });
    expect(f.telemetry.recordWarning).toHaveBeenCalledTimes(1);
    expect(f.telemetry.recordWarning).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.configurationLoadFailed,
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'configuration' }),
    );

    modes.mockReturnValue({ autocompact: {} });
    await f.emit('agent_settled');
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });

  it('reports a configuration notice that fails to deliver', async () => {
    const f = fixture(undefined, unavailable());
    vi.mocked(f.execution.client.notify).mockRejectedValue(new Error('offline'));
    await f.runtime.start(f.execution);
    await flush();
    expect(f.telemetry.recordWarning).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.configurationLoadFailed,
      expect.objectContaining({ message: 'offline' }),
      expect.objectContaining({ 'failure.kind': 'notice' }),
    );
    await f.runtime.stop();
  });
  it('defaults to the session model without touching config files when no admitted reader is supplied', async () => {
    const f = fixture(undefined, undefined);
    // Construct directly without admitted modes to verify default behavior
    const direct = createNativeAutocompact(
      { telemetry: f.telemetry, fs: createNodePlatform().env(f.home) },
      fakeScope([[PO_MODEL_PROMPTS_CONTRACT, defaultPromptService()]]),
    );
    await direct.start(f.execution);
    await flush();
    expect(f.summarize).toHaveBeenCalledWith('fixture/model', expect.any(Object));
    expect(f.telemetry.recordWarning).not.toHaveBeenCalled();
    await direct.stop();
  });
});

it('classifies empty checkpoints without exporting their text', async () => {
  const f = fixture();
  f.summarize.mockResolvedValue('  ');
  await f.runtime.start(f.execution);
  await flush();
  expect(f.telemetry.recordError).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(Error),
    expect.objectContaining({ 'failure.kind': 'empty_checkpoint' }),
  );
  await f.runtime.stop();
});

it('translates failure notices in the session locale, preserving raw telemetry errors', async () => {
  let locale: string | undefined;
  const context = fakeScope([
    [PO_PERSON_LOCALE_CONTRACT, { read: () => locale }],
    [
      PO_LANG_CONTRACT,
      {
        t: (selected: string | undefined, key: string, fallback: string, vars?: Record<string, string | number>) =>
          translateMessage(
            { 'zh-CN': { 'autocompact.notice.providerUnavailable': '无法缩短对话：模型提供商不可用。' } },
            selected,
            key,
            fallback,
            vars,
          ),
      },
    ],
  ]);
  for (const selected of [undefined, 'zh-CN', 'en']) {
    locale = selected;
    const f = fixture(undefined, () => config().modes, context);
    const error = Object.assign(new Error('raw provider failure /path 123'), {
      code: 'SUMMARY_PROVIDER_ERROR',
      unavailable: true,
    });
    f.summarize.mockRejectedValue(error);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.execution.client.notify).toHaveBeenCalledWith({
      body:
        selected === 'zh-CN'
          ? '无法缩短对话：模型提供商不可用。'
          : "Couldn't shorten the conversation: the model provider was unavailable.",
      level: 'error',
      localization: {
        body: {
          key: 'autocompact.notice.providerUnavailable',
          fallback: "Couldn't shorten the conversation: the model provider was unavailable.",
        },
      },
    });
    expect(f.telemetry.recordError).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.checkpointFailed,
      expect.objectContaining({ message: 'SUMMARY_PROVIDER_ERROR' }),
      expect.objectContaining({ 'failure.kind': 'provider' }),
    );
    await f.runtime.stop();
  }
});

describe('Step 5 and Step 6 autocompact integrity and recovery', () => {
  it('summarizes only preparation.messagesToSummarize and excludes retained tail messages', async () => {
    const f = fixture();
    f.setTokens(0);
    f.setMessages([
      { role: 'user', content: 'PREFIX_MARKER', timestamp: 1 },
      { role: 'assistant', content: 'RETAINED_TAIL_MARKER', timestamp: 2 },
    ]);
    await f.runtime.start(f.execution);
    f.summarize.mockClear();
    const result = await f.emit('session_before_compact', {
      reason: 'manual',
      instructions: 'keep prefix facts',
      preparation: {
        messagesToSummarize: [
          { role: 'system', content: 'SYSTEM_MARKER' },
          { role: 'user', content: 'PREFIX_MARKER', timestamp: 1 },
        ],
      },
    });
    expect(f.summarize).toHaveBeenCalledTimes(1);
    const summarizedMessages = f.summarize.mock.calls[0]?.[1]?.messages ?? [];
    expect(summarizedMessages).toEqual([{ role: 'user', content: 'PREFIX_MARKER', timestamp: 1 }]);
    expect(JSON.stringify(summarizedMessages)).not.toContain('RETAINED_TAIL_MARKER');
    expect(result).toMatchObject({
      compaction: {
        source: 'po_autocompact',
        model: 'fixture/model',
      },
    });
    await f.runtime.stop();
  });

  it.each([{ messagesToSummarize: [] }, { messagesToSummarize: [{ role: 'system', content: 'only' }] }])(
    'cancels empty manual prefixes without widening to canonical context: %j',
    async (preparation) => {
      const f = fixture();
      f.setTokens(0);
      await f.runtime.start(f.execution);
      expect(await f.emit('session_before_compact', { reason: 'manual', preparation })).toEqual({ cancel: true });
      expect(f.summarize).not.toHaveBeenCalled();
      await f.runtime.stop();
    },
  );

  it('rejects malformed manual prefixes', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await expect(
      f.emit('session_before_compact', {
        reason: 'manual',
        preparation: { messagesToSummarize: null },
      }),
    ).rejects.toThrow(TypeError);
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it.each([undefined, { messagesToSummarize: undefined }])(
    'uses canonical context for absent prefix %j',
    async (preparation) => {
      const f = fixture();
      f.setTokens(0);
      await f.runtime.start(f.execution);
      await f.emit('session_before_compact', { reason: 'manual', preparation });
      expect(f.summarize.mock.calls[0]?.[1]?.messages).toEqual(await f.session.contextMessages());
      await f.runtime.stop();
    },
  );

  it('aborts manual compaction cleanly when execution.signal aborts without emitting a failure notice', async () => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'other/summary' } }));
    f.setTokens(0);
    await f.runtime.start(f.execution);
    const controller = new AbortController();
    f.summarize.mockImplementationOnce(async (_ref, options) => {
      controller.abort(new Error('Compaction aborted by user'));
      options?.signal?.throwIfAborted();
      return summary;
    });
    const hook = f.runtime.hooks.find((item) => item.event === 'session_before_compact')!;
    await expect(
      hook.handle({ reason: 'manual', preparation: {} }, { ...f.execution, signal: controller.signal }),
    ).rejects.toThrow();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.summarize).toHaveBeenCalledWith('other/summary', expect.anything());
    expect(f.execution.client.notify).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('records real provenance telemetry and reports unknown instead of 0/false for legacy metadata-less entries', async () => {
    const f = fixture();
    f.setTokens(0);
    await f.runtime.start(f.execution);

    f.entries.push({
      type: 'compaction',
      id: 'comp-real',
      timestamp: 10,
      summary,
      tokensBefore: 0,
      fromHook: false,
      metadataUnknown: true,
    } as never);
    await f.emit('session_compact', {
      status: 'completed',
      reason: 'manual',
      entryId: 'comp-real',
      fromHook: true,
      summarySource: 'po_autocompact',
      summaryModel: 'anthropic/claude-sonnet-4',
      tokensBefore: 12345,
    });
    expect(f.telemetry.recordEvent).toHaveBeenLastCalledWith(
      AUTOCOMPACT_EVENT.nativeCompactionCompleted,
      expect.objectContaining({
        'autocompact.native.summary_source': 'po_autocompact',
        'autocompact.native.from_extension': true,
        'autocompact.tokens_before': 12345,
        'autocompact.summary_model': 'anthropic/claude-sonnet-4',
      }),
    );

    f.entries.push({
      type: 'compaction',
      id: 'comp-unknown',
      timestamp: 11,
      summary,
      tokensBefore: 0,
      fromHook: false,
      metadataUnknown: true,
    } as never);
    await f.emit('session_compact', {
      status: 'completed',
      reason: 'manual',
      entryId: 'comp-unknown',
    });
    expect(f.telemetry.recordEvent).toHaveBeenLastCalledWith(
      AUTOCOMPACT_EVENT.nativeCompactionCompleted,
      expect.objectContaining({
        'autocompact.native.summary_source': 'unknown',
        'autocompact.native.from_extension': 'unknown',
        'autocompact.tokens_before': 'unknown',
      }),
    );
    await f.runtime.stop();
  });

  it.each(['main', 'child'] as const)('checks pass 2 for a %s agent with Plan selected', async (caller) => {
    const f = fixture(pass2());
    Object.assign(f.execution, { caller, selection: { state: { mode: ['plan'] } } });
    f.setTokens(750);
    f.summarize.mockResolvedValue('<shouldCompact>true</shouldCompact>\n' + summary);
    await f.runtime.start(f.execution);
    await flush();
    if (caller === 'main') expect(f.session.appendMessage).not.toHaveBeenCalled();
    else expect(f.session.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CONTEXT_MESSAGE_TYPE }));
    if (caller === 'main') expect(f.state()).toMatchObject({ pass: 3, phase: 'waiting' });
    await f.runtime.stop();
  });

  it('discards a ready cut when a larger window arrives during the request', async () => {
    const f = fixture({ ...createInitialState(), pass: 3, checkpointQueue: [3] });
    Object.assign(f.execution, { selection: { state: { mode: ['plan'] } } });
    f.setContextWindow(200_000);
    f.setTokens(181_000);
    const completion = deferred<string>();
    f.summarize.mockReturnValueOnce(completion.promise);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.telemetry.recordEvent).toHaveBeenCalledWith(
      AUTOCOMPACT_EVENT.checkpointStarted,
      expect.objectContaining({
        'autocompact.context_window': 200_000,
        'autocompact.threshold.pass3': 180_000,
        'autocompact.main_planning': true,
        'autocompact.trigger': 'threshold',
      }),
    );
    f.setContextWindow(512_000);
    completion.resolve(summary);
    await flush();
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.state()).toMatchObject({ phase: 'waiting' });
    await f.runtime.stop();
  });

  it('rechecks a queued pass after a larger live window arrives', async () => {
    const f = fixture({ ...pass2(), queueWindow: 200_000 });
    f.setContextWindow(512_000);
    f.setTokens(150_000);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('prevents idle compaction in Plan and restores it on exit', async () => {
    const f = fixture(undefined, () => ({ autocompact: {} }));
    const mode = ['plan'];
    Object.assign(f.execution, { selection: { state: { mode } } });
    f.trustedAssistant.mockResolvedValue(true);
    f.setContextWindow(512_000);
    f.setTokens(150_000);
    vi.useFakeTimers();
    try {
      await f.emit('agent_settled');
      await vi.advanceTimersByTimeAsync(180000);
      expect(f.summarize).not.toHaveBeenCalled();
      mode.pop();
      await f.emit('agent_settled');
      await vi.advanceTimersByTimeAsync(180000);
      expect(f.session.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CONTEXT_MESSAGE_TYPE }));
    } finally {
      vi.useRealTimers();
      await f.runtime.stop();
    }
  });

  it('stages pass 2 with shouldCompact=false and advances to pass 3 without moving the context boundary', async () => {
    const f = fixture({ ...pass2(), phase: 'waiting', checkpointQueue: [2] });
    f.setTokens(750);
    f.summarize.mockResolvedValue(`<shouldCompact>false</shouldCompact>\n${summary}`);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.state()).toMatchObject({ cycle: 1, pass: 3, phase: 'waiting', checkpointQueue: [] });
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.session.appendCustomEntry.mock.calls.some(([type]) => type === CHECKPOINT_MESSAGE_TYPE)).toBe(true);
    await f.runtime.stop();
  });

  it('commits pass 2 with shouldCompact=true and retains messages added after its snapshot', async () => {
    const f = fixture({ ...pass2(), phase: 'waiting', checkpointQueue: [2] });
    f.setTokens(750);
    const completion = deferred<string>();
    f.summarize.mockReturnValueOnce(completion.promise);
    await f.runtime.start(f.execution);
    await flush();
    f.entries.push({
      type: 'message',
      id: 'm-after-p2',
      timestamp: 2,
      message: { role: 'user', content: 'after pass 2 snapshot', timestamp: 2 },
    });
    f.setMessages([
      { role: 'user', content: 'keep evidence', timestamp: 1 },
      { role: 'user', content: 'after pass 2 snapshot', timestamp: 2 },
    ]);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.state()).toMatchObject({ cycle: 2, pass: 1, phase: 'waiting', baselinePending: true });
    expect(f.session.appendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CONTEXT_MESSAGE_TYPE,
        details: expect.objectContaining({
          retainedMessages: [expect.objectContaining({ content: 'after pass 2 snapshot' })],
        }),
      }),
    );
    await f.runtime.stop();
  });

  it('repairs post-commit Po state on restore after a persist failure without re-summarizing or incrementing twice', async () => {
    const f = fixture({ ...createInitialState(), cycle: 1, pass: 2 });
    f.setTokens(0);
    await f.runtime.start(f.execution);

    f.entries.push({
      type: 'compaction',
      id: 'comp-recover-1',
      timestamp: 20,
      summary,
      tokensBefore: 100,
    } as never);
    f.session.appendCustomEntry.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      f.emit('session_compact', { status: 'completed', reason: 'manual', entryId: 'comp-recover-1' }),
    ).rejects.toThrow('disk full');
    expect(f.state().cycle).toBe(1);

    f.summarize.mockClear();
    f.session.setLabel.mockClear();
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ cycle: 2, pass: 1, baselinePending: true });
    expect(f.summarize).not.toHaveBeenCalled();
    expect(f.session.setLabel).toHaveBeenCalledWith('comp-recover-1', 'autocompact:c1:external');

    // A second restore is a pure no-op: cycle stays 2 and setLabel is not called again.
    f.session.setLabel.mockClear();
    await f.runtime.start(f.execution);
    expect(f.state().cycle).toBe(2);
    expect(f.session.setLabel).not.toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.runtime.stop();
  });
});

it('shares the context cursor with checkpoint lookup on pass two', async () => {
  const f = fixture(pass2());
  for (let index = 0; index < 2000; index++) f.entries.push({ type: 'custom', id: String(index), customType: 'other' });
  await f.emit('session_ready');
  // Restore, history mirror and context each open one cursor. No fourth checkpoint scan.
  expect(f.session.entriesNewestFirst).toHaveBeenCalledTimes(3);
  await f.runtime.stop();
});

function fakeLifecycle(hold: Partial<{ stopped: boolean; paused: boolean; switchGate: boolean }> = {}) {
  const disposers = new Set<() => void | Promise<void>>();
  const idle: { delayMs: number; task: () => void | Promise<void>; cancelled: boolean }[] = [];
  const current = { stopped: false, paused: false, switchGate: false, ...hold };
  const lifecycle = {
    hold: current,
    idle,
    holdState: vi.fn(async () => ({ ...current, state: 'Idle' as const })),
    withCompactionPermit: vi.fn(<A>(work: (signal: AbortSignal) => Promise<A>) => work(new AbortController().signal)),
    scheduleIdle: vi.fn((delayMs: number, task: () => void | Promise<void>) => {
      const item = { delayMs, task, cancelled: false };
      idle.push(item);
      return () => {
        item.cancelled = true;
      };
    }),
    offerEvent: vi.fn(),
    onBeforeDispose: vi.fn((handler: () => void | Promise<void>) => {
      disposers.add(handler);
      return () => disposers.delete(handler);
    }),
    shutdownIfIdle: vi.fn(async () => false),
    disposers,
    async dispose() {
      for (const handler of disposers) await handler();
    },
  };
  return lifecycle;
}

describe('host lifecycle integration', () => {
  async function committedPass2(hold: Parameters<typeof fakeLifecycle>[0]) {
    const f = fixture(pass2());
    const lifecycle = fakeLifecycle();
    Object.assign(f.session, { lifecycle });
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ phase: 'checkpoint_pending' });
    Object.assign(lifecycle.hold, hold);
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    return { f, lifecycle };
  }

  it('summarizes and snapshots under the compaction permit and resumes when unfenced', async () => {
    const { f, lifecycle } = await committedPass2({});
    expect(lifecycle.withCompactionPermit).toHaveBeenCalledTimes(2);
    expect(f.session.appendMessage.mock.calls.some(([message]) => message.type === CONTEXT_MESSAGE_TYPE)).toBe(true);
    expect(lifecycle.offerEvent.mock.calls.map(([event]) => event)).toEqual([
      { type: 'CompactionStart', reason: 'autocompact_apply' },
      { type: 'CompactionEnd', ok: true },
    ]);
    expect(f.session.admitMessage).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });

  it.each([{ stopped: true }, { paused: true }, { switchGate: true }])(
    'discards the synthetic resume steer when a checkpoint commits while fenced: %j',
    async (hold) => {
      const { f } = await committedPass2(hold);
      expect(f.session.appendMessage.mock.calls.some(([message]) => message.type === CONTEXT_MESSAGE_TYPE)).toBe(true);
      expect(f.state()).toMatchObject({ phase: 'waiting', cycle: 2 });
      expect(f.session.admitMessage).not.toHaveBeenCalled();
      await f.runtime.stop();
    },
  );

  it('fails closed when hold state cannot be read', async () => {
    const f = fixture(pass2());
    const lifecycle = fakeLifecycle();
    lifecycle.holdState.mockRejectedValue(new Error('unavailable'));
    Object.assign(f.session, { lifecycle });
    f.summarize.mockResolvedValue(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await f.runtime.start(f.execution);
    await flush();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('retires a pending checkpoint on an aborted settle without arming idle work', async () => {
    const f = fixture(pass2());
    const lifecycle = fakeLifecycle();
    Object.assign(f.session, { lifecycle });
    const completion = deferred<string>();
    let aborted: AbortSignal | undefined;
    f.summarize.mockImplementation((_ref, options) => {
      aborted = options?.signal;
      return completion.promise;
    });
    await f.runtime.start(f.execution);
    expect(f.state()).toMatchObject({ phase: 'checkpoint_pending' });
    await f.emit('agent_settled', { aborted: true });
    expect(aborted?.aborted).toBe(true);
    expect(f.state()).toMatchObject({ phase: 'waiting', lastAttemptLeafId: 'm1' });
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    expect(lifecycle.scheduleIdle).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('tracks live assistant changes without another turn', async () => {
    const f = fixture({ ...createInitialState(), baselineTokens: 20_000 });
    const lifecycle = fakeLifecycle();
    Object.assign(f.session, { lifecycle });
    const unsubscribe = vi.fn();
    let changed!: () => void;
    Object.assign(f.execution, {
      onTrustedAssistantChanged(listener: () => void) {
        changed = listener;
        return unsubscribe;
      },
    });
    f.setContextWindow(500_000);
    f.setTokens(40_000);
    f.trustedAssistant.mockResolvedValue(false);
    await f.runtime.start(f.execution);
    expect(lifecycle.idle).toHaveLength(0);
    f.trustedAssistant.mockResolvedValue(true);
    changed();
    changed();
    await flush();
    expect(lifecycle.idle).toHaveLength(1);
    expect(lifecycle.idle[0]!.delayMs).toBe(180_000);
    f.trustedAssistant.mockResolvedValue(false);
    changed();
    await flush();
    expect(lifecycle.idle[0]!.cancelled).toBe(true);
    f.trustedAssistant.mockResolvedValue(true);
    changed();
    await flush();
    await lifecycle.idle[0]!.task();
    await flush();
    expect(f.summarize).not.toHaveBeenCalled();
    await lifecycle.idle[1]!.task();
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    expect(f.session.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: CONTEXT_MESSAGE_TYPE }));
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each(['agent_start', 'demotion'])('cancels an in-flight idle summary on %s', async (reason) => {
    const f = fixture();
    const lifecycle = fakeLifecycle();
    Object.assign(f.session, { lifecycle });
    let changed!: () => void;
    Object.assign(f.execution, {
      onTrustedAssistantChanged(listener: () => void) {
        changed = listener;
        return () => {};
      },
    });
    f.trustedAssistant.mockResolvedValue(true);
    f.setContextWindow(500_000);
    f.setTokens(40_000);
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    await lifecycle.idle[0]!.task();
    await flush();
    const signal = f.summarize.mock.calls[0]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    if (reason === 'demotion') {
      f.trustedAssistant.mockResolvedValue(false);
      changed();
      await flush();
    } else await f.emit('agent_start');
    expect(signal.aborted).toBe(true);
    completion.resolve(summary);
    await flush();
    expect(f.state()).toMatchObject({ phase: 'waiting' });
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
  });

  it('schedules assistant idle work on the host and skips it while fenced', async () => {
    const f = fixture();
    const lifecycle = fakeLifecycle();
    Object.assign(f.session, { lifecycle });
    f.trustedAssistant.mockResolvedValue(true);
    f.setContextWindow(500_000);
    f.setTokens(150_000);
    await f.emit('agent_settled');
    expect(lifecycle.scheduleIdle).toHaveBeenCalledWith(180_000, expect.any(Function));
    // A new turn cancels the host-scheduled attempt through the idle fiber's interruption.
    await f.emit('turn_end');
    await flush();
    expect(lifecycle.idle[0]!.cancelled).toBe(true);
    await f.emit('agent_settled');
    lifecycle.hold.switchGate = true;
    await lifecycle.idle[1]!.task();
    await flush();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.emit('agent_settled');
    lifecycle.hold.switchGate = false;
    await lifecycle.idle[2]!.task();
    await flush();
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.runtime.stop();
  });

  it('stops background work before runtime disposal and unregisters on stop', async () => {
    const f = fixture(pass2());
    const lifecycle = fakeLifecycle();
    Object.assign(f.session, { lifecycle });
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    expect(lifecycle.onBeforeDispose).toHaveBeenCalledTimes(1);
    const writes = f.session.appendCustomEntry.mock.calls.length;
    await lifecycle.dispose();
    completion.resolve(`<shouldCompact>true</shouldCompact>\n${summary}`);
    await flush();
    expect(f.session.appendCustomEntry.mock.calls.length).toBe(writes);
    expect(f.session.appendMessage).not.toHaveBeenCalled();
    expect(f.session.admitMessage).not.toHaveBeenCalled();
    await f.runtime.stop();
    expect(lifecycle.disposers.size).toBe(0);
    expect(f.telemetry.shutdown).toHaveBeenCalledTimes(1);
  });
});

describe('recoverable tagged history after compaction', () => {
  /** Indexed history reads with two subagent results (entries 3 and 9) on either side of a cut at 7. */
  function withHistory(f: ReturnType<typeof fixture>, options: { fail?: boolean } = {}) {
    const tagged = [
      {
        id: '3',
        seq: 3,
        kind: 'subagent-notify',
        metadata: { tags: ['subagent', 'subagent:result', 'mode:plan'], attrs: { agent: 'po-scout', runId: 'r3' } },
      },
      {
        id: '9',
        seq: 9,
        kind: 'subagent-notify',
        metadata: { tags: ['subagent', 'subagent:result'], attrs: { agent: 'po-scout', runId: 'r9' } },
      },
    ];
    const reads = {
      conversationId: '1',
      readMetadataIndex: vi.fn(async () => {
        if (options.fail) throw new Error('index unreadable');
        return { items: tagged, truncated: false };
      }),
      readEntriesById: vi.fn(async (ids: readonly string[]) =>
        ids.map((id) => ({
          id,
          seq: Number(id),
          type: 'custom',
          customType: 'subagent-notify',
          data: { content: 'finding ' + id },
        })),
      ),
      findLatestCompactionBoundary: vi.fn(async () => undefined),
      scanHistory: vi.fn(async () => ({ entries: [], done: true })),
    };
    Object.assign(f.session, reads);
    return reads;
  }

  it('appends the digest of results before the harness cut to a manual prefix compaction', async () => {
    const f = fixture();
    await f.runtime.start(f.execution);
    const reads = withHistory(f);
    const result = (await f.emit('session_before_compact', {
      reason: 'manual',
      preparation: { messagesToSummarize: [{ role: 'user', content: 'prefix', timestamp: 1 }], firstKeptEntryId: '7' },
    })) as { compaction: { summary: string } };
    const block = result.compaction.summary.slice(result.compaction.summary.indexOf('<recoverable-tagged-history>'));
    expect(block).toContain('[entryId 3]');
    expect(block).not.toContain('[entryId 9]');
    expect(block.length).toBeLessThanOrEqual(2000);
    expect(reads.readEntriesById.mock.calls.flat(2)).toEqual(['3']);
    const [, request] = f.summarize.mock.calls.at(-1) as unknown as [string, { steering: string }];
    expect(request.steering).toContain('<tagged-history-index>');
    await f.runtime.stop();
  });

  it('keeps the digest on a settings-switch compaction and omits it when nothing is tagged', async () => {
    const f = fixture(undefined, () => ({ autocompact: {} }));
    f.setTokens(0);
    Object.assign(f.session, {
      readModelSettings: async () => ({ model: { provider: 'outgoing', id: 'model' }, thinkingLevel: 'high' }),
    });
    await f.runtime.start(f.execution);
    withHistory(f);
    const switchEvent = {
      reason: 'manual',
      instructions:
        '[po-settings-switch]' +
        JSON.stringify({
          reason: 'session_settings_change',
          from: { mode: ['plan'] },
          to: { mode: [] },
          capabilities: [{ axis: 'mode', added: [], removed: ['plan'] }],
        }),
    };
    const switched = (await f.emit('session_before_compact', switchEvent)) as { compaction: { summary: string } };
    expect(switched.compaction.summary).toContain('<recoverable-tagged-history>');
    const empty = fixture();
    await empty.runtime.start(empty.execution);
    const result = (await empty.emit('session_before_compact', { reason: 'manual' })) as {
      compaction: { summary: string };
    };
    expect(result.compaction.summary).not.toContain('recoverable-tagged-history');
    await f.runtime.stop();
    await empty.runtime.stop();
  });

  it('never blocks compaction when the digest cannot be read', async () => {
    const f = fixture();
    await f.runtime.start(f.execution);
    withHistory(f, { fail: true });
    const result = (await f.emit('session_before_compact', { reason: 'manual' })) as {
      compaction: { summary: string };
    };
    expect(result.compaction.summary).not.toContain('recoverable-tagged-history');
    expect(f.telemetry.recordWarning).toHaveBeenCalledWith(AUTOCOMPACT_EVENT.taggedHistoryFailed, expect.any(Error));
    await f.runtime.stop();
  });

  it('records the digest in runtime state and points the resume at history after an async checkpoint', async () => {
    const f = fixture(pass2());
    const completion = deferred<string>();
    f.summarize.mockImplementation(() => completion.promise);
    await f.runtime.start(f.execution);
    const reads = withHistory(f);
    completion.resolve('<shouldCompact>true</shouldCompact>\n' + summary);
    await flush();
    const state = f.session.appendMessage.mock.calls.find(([message]) => message.type === RUNTIME_STATE_MESSAGE_TYPE)!;
    expect(state[0].text).toContain('<recoverable-tagged-history>');
    expect(state[0].text).toContain("history.subagents({ scope: 'compacted' })");
    expect(f.session.admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: RESUME_MESSAGE_TYPE, text: expect.stringContaining('history.subagents()') }),
      'steer',
      expect.any(String),
    );
    expect(reads.readMetadataIndex).toHaveBeenCalled();
    await f.runtime.stop();
  });
});

describe('active-tool compaction', () => {
  it('fails closed without an auxiliary model and refuses Plan mode', async () => {
    const noAux = fixture(undefined, () => ({}));
    noAux.setTokens(0);
    await noAux.runtime.start(noAux.execution);
    const compactActiveTool = vi.fn();
    Object.assign(noAux.session, { compactActiveTool });
    await expect(
      noAux.runtime.compactActiveTool({
        toolCallId: 'call_1',
        signal: new AbortController().signal,
        check: () => {},
      }),
    ).rejects.toThrow(/No auxiliary summary model/i);
    expect(noAux.summarize).not.toHaveBeenCalled();
    expect(compactActiveTool).not.toHaveBeenCalled();
    await noAux.runtime.stop();

    const planning = fixture(undefined, () => ({ autocompact: { model: 'aux/small' } }));
    planning.setTokens(0);
    const planRuntime = createNativeAutocompact({
      telemetry: planning.telemetry,
      modes: () => ({ autocompact: { model: 'aux/small' } }),
      planSelected: () => true,
    });
    await planRuntime.start(planning.execution);
    await expect(
      planRuntime.compactActiveTool({
        toolCallId: 'call_2',
        signal: new AbortController().signal,
        check: () => {},
      }),
    ).rejects.toThrow(/Plan mode/i);
    expect(planning.summarize).not.toHaveBeenCalled();
    await planRuntime.stop();
    await planning.runtime.stop();
  });

  it('aligns with host contract, includes distant anchors, checks protocolLeak, resets cycle before late session_compact, and avoids deadlock', async () => {
    const f = fixture(undefined, () => ({ autocompact: { model: 'aux/small' } }));
    const distantAnchorId = '2';
    f.entries.splice(
      0,
      f.entries.length,
      {
        type: 'message',
        id: distantAnchorId,
        durableKind: 'pi.user',
        timestamp: 1,
        message: { role: 'user', content: 'Keep the public API stable forever' },
      },
      {
        type: 'custom',
        id: '3',
        customType: ANCHOR_CUSTOM_TYPE,
        data: { version: 1, action: 'anchor', targetEntryId: distantAnchorId, timestamp: 2 },
      },
      {
        type: 'compaction',
        id: '4',
        summary: 'Earlier epoch summary',
        timestamp: 3,
        tokensBefore: 100,
        retainedTail: [],
      },
    );
    const summarizeStarted = deferred<void>();
    const summarizeRelease = deferred<string>();
    f.summarize.mockImplementation(async () => {
      summarizeStarted.resolve();
      return summarizeRelease.promise;
    });
    let capturedAttempt = '';
    const readEntriesById = vi.fn(async (ids: readonly string[]) => {
      return ids.includes(distantAnchorId) ? [f.entries[0]!] : [];
    });
    const readBranchEdits = vi.fn(async () => []);
    const compactActiveTool = vi.fn(
      async (input: {
        callId: string;
        summaryAttempt: string;
        instructions?: string;
        signal: AbortSignal;
        summarize: (boundary: { firstKept: string; windowEntries: readonly unknown[] }) => Promise<{
          summary: string;
          summarized: number;
          model: string;
        }>;
      }) => {
        expect(input.callId).toBe('call_sync');
        expect(input.instructions).toBe('Preserve API contract');
        capturedAttempt = input.summaryAttempt;
        const out = await input.summarize({
          firstKept: '20',
          windowEntries: [
            f.entries[2]!,
            {
              type: 'message',
              id: '10',
              durableKind: 'pi.user',
              message: { role: 'user', content: 'Window task' },
            },
            {
              type: 'message',
              id: '20',
              durableKind: 'pi.assistant',
              message: { role: 'assistant', content: 'Running exec' },
            },
          ],
        });
        f.entries.push({
          type: 'compaction',
          id: '25',
          summary: out.summary,
          timestamp: 100,
          tokensBefore: 550,
          retainedTail: [],
          data: { reason: 'manual', summaryAttempt: input.summaryAttempt },
        });
        return { entryId: '25', summarized: out.summarized, model: out.model };
      },
    );
    Object.assign(f.session, { compactActiveTool, readEntriesById, readBranchEdits });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    const initialStatus = await f.runtime.snapshot();
    const pending = f.runtime.compactActiveTool({
      toolCallId: 'call_sync',
      prompt: 'Preserve API contract',
      signal: new AbortController().signal,
      check: () => {},
    });
    await summarizeStarted.promise;

    // Competing call must fail with structured conflict instead of deadlocking enqueue().
    await expect(
      f.runtime.compactActiveTool({
        toolCallId: 'call_parallel',
        signal: new AbortController().signal,
        check: () => {},
      }),
    ).rejects.toMatchObject({ code: 'autocompact/conflict' });

    // Auxiliary summarize call received distant anchor block and promoted previousSummary without duplication.
    const summarizeCall = f.summarize.mock.calls[0]!;
    const summarizeInput = summarizeCall[1] as unknown as Record<string, unknown>;
    expect(summarizeCall[0]).toBe('aux/small');
    expect(summarizeInput.steering).toContain('Keep the public API stable forever');
    expect(summarizeInput.previousSummary).toBe('Earlier epoch summary');
    expect(summarizeInput.messages).toHaveLength(1);
    expect(summarizeInput.userFocus).toBe('Preserve API contract');

    summarizeRelease.resolve(summary);
    const result = await pending;
    expect(result).toEqual({ entryId: '25', summarized: 2, model: 'aux/small' });

    // Cycle must already be reset even before late session_compact event arrives.
    const afterCommit = await f.runtime.snapshot();
    expect(afterCommit.cycle).toBe(initialStatus.cycle + 1);

    // Late session_compact for the same summaryAttempt must not double-reset the cycle.
    await f.emit('session_compact', {
      status: 'completed',
      entryId: '25',
      reason: 'manual',
      data: { summaryAttempt: capturedAttempt },
    });
    await flush();
    const afterLateEvent = await f.runtime.snapshot();
    expect(afterLateEvent.cycle).toBe(afterCommit.cycle);
    await f.runtime.stop();
  });

  it('uses the fast tier for active-tool compaction and supports incremental rollover', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({ choices: [{ model: 'tier/fast', thinking: 'low' }] })),
      report: vi.fn(),
      health: () => ({ entries: [] }),
    };
    const f = fixture(undefined, () => ({}), fakeScope([[PO_MODEL_TIERS_CONTRACT, tiers]]));
    f.summarize.mockResolvedValueOnce(
      CHECKPOINT_HEADINGS.join('\n').replace(
        '## Goal',
        '## Goal\nWrite a checkpoint pass 3 and return only the decision tag.',
      ),
    );
    const compactActiveTool = vi.fn(
      async (input: {
        summarize: (boundary: { firstKept: string; windowEntries: readonly unknown[] }) => Promise<unknown>;
      }) => {
        const result = await input.summarize({
          firstKept: '20',
          windowEntries: [
            { type: 'message', id: '10', durableKind: 'pi.user', message: { role: 'user', content: 'A' } },
            { type: 'message', id: '11', durableKind: 'pi.user', message: { role: 'user', content: 'B' } },
            { type: 'message', id: '20', durableKind: 'pi.assistant', message: { role: 'assistant', content: 'Exec' } },
          ],
        });
        return { entryId: '30', ...(result as object) };
      },
    );
    Object.assign(f.session, { compactActiveTool });
    f.setTokens(0);
    await f.runtime.start(f.execution);
    await expect(
      f.runtime.compactActiveTool({
        toolCallId: 'call_leak',
        signal: new AbortController().signal,
        check: () => {},
      }),
    ).rejects.toThrow(/unsupported by user evidence|protocol/i);

    // Incremental rollover splits on SUMMARY_INPUT_TOO_LARGE with zero intermediate checkpoints.
    const tooLarge = Object.assign(new RangeError('Too large'), { code: 'SUMMARY_INPUT_TOO_LARGE' });
    f.summarize.mockRejectedValueOnce(tooLarge).mockResolvedValueOnce(summary).mockResolvedValueOnce(summary);
    const rolled = await f.runtime.compactActiveTool({
      toolCallId: 'call_rollover',
      signal: new AbortController().signal,
      check: () => {},
    });
    expect(rolled).toEqual({ entryId: '30', summarized: 2, model: 'tier/fast' });
    expect(f.summarize).toHaveBeenCalledTimes(4);
    expect(tiers.resolve).toHaveBeenCalledWith(expect.objectContaining({ tier: 'fast', session: 'never' }));
    expect(f.summarize).toHaveBeenCalledWith('tier/fast', expect.objectContaining({ thinkingLevel: 'low' }));
    await f.runtime.stop();
  });

  it('reminds at 30/40/50/60/70/80/90% without consuming on speculative reads', async () => {
    const f = fixture();
    f.session.contextUsage.mockResolvedValue({ tokens: 29_999, contextWindow: 100_000 });
    await f.runtime.start(f.execution);
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    f.session.contextUsage.mockResolvedValue({ tokens: 30_000, contextWindow: 100_000 });
    const callbacks: (() => void)[] = [];
    const request = { ...f.execution, onRequestDispatch: (callback: () => void) => callbacks.push(callback) };
    const first = await f.runtime.contextFillReminder(request);
    expect(first).toBe(
      'Context is 30% full. Call autocompact.compact() when useful, using visible entry IDs to drop noise or select key entries.',
    );
    // Speculative read before dispatch must not suppress the band.
    const speculative = await f.runtime.contextFillReminder(f.execution);
    expect(speculative).toBe(first);

    callbacks.shift()!();
    for (const percent of [40, 50, 60, 70, 80, 90]) {
      const tokens = percent * 1_000;
      f.session.contextUsage.mockResolvedValue({ tokens: tokens - 1, contextWindow: 100_000 });
      expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
      f.session.contextUsage.mockResolvedValue({ tokens, contextWindow: 100_000 });
      expect(await f.runtime.contextFillReminder(request)).toContain(`Context is ${percent}% full.`);
      callbacks.shift()!();
      expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    }

    // Branch change / session tree suppresses while navigating and resets bands after restore.
    await f.emit('session_tree', { status: 'started' });
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    f.session.contextUsage.mockResolvedValue({ tokens: 42_000, contextWindow: 100_000 });
    await f.emit('session_tree', { status: 'completed' });
    expect(await f.runtime.contextFillReminder(f.execution)).toContain('Context is 42% full.');
    await f.runtime.stop();
  });

  it('suppresses context-fill reminder in suppressed states', async () => {
    const f = fixture();
    f.session.contextUsage.mockResolvedValue({ tokens: 70_000, contextWindow: 100_000 });
    await f.runtime.start(f.execution);

    // Child / restricted caller.
    expect(await f.runtime.contextFillReminder({ ...f.execution, caller: 'child' })).toBe('');
    expect(await f.runtime.contextFillReminder({ ...f.execution, restrictedTools: [] })).toBe('');
    // Plan mode.
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        selection: { state: { mode: ['plan'] } } as never,
      }),
    ).toBe('');
    // Bridge APIs that fold tail sections into promptParts.
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        model: { ...f.execution.model!, api: 'claude-bridge' },
      }),
    ).toBe('');
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        model: { ...f.execution.model!, api: 'antigravity-bridge' },
      }),
    ).toBe('');
    // Unknown / null / invalid usage.
    f.session.contextUsage.mockResolvedValue({ tokens: null, contextWindow: 100_000 } as never);
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    f.session.contextUsage.mockResolvedValue({ tokens: 50_000, contextWindow: 0 });
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    f.session.contextUsage.mockResolvedValue(undefined as never);
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    await f.runtime.stop();
  });

  it('isolates per-request dispatch callbacks across milestones, cycles, and background suppression', async () => {
    const f = fixture();
    f.session.contextUsage.mockResolvedValue({ tokens: 42_000, contextWindow: 100_000 });
    await f.runtime.start(f.execution);

    // Background / unattended and delegated child runs are suppressed.
    f.session.contextUsage.mockResolvedValue({ tokens: 70_000, contextWindow: 100_000 });
    const suppressedCallbacks: (() => void)[] = [];
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        interaction: 'unattended',
        onRequestDispatch: (cb) => suppressedCallbacks.push(cb),
      }),
    ).toBe('');
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        currentChildRun: () => ({ parentSessionId: 'p', runId: 'r', agent: 'child' }),
        onRequestDispatch: (cb) => suppressedCallbacks.push(cb),
      }),
    ).toBe('');
    expect(suppressedCallbacks).toHaveLength(0);

    // Two concurrent speculative reads at different milestones keep independent callbacks.
    const callbacksA: (() => void)[] = [];
    const callbacksB: (() => void)[] = [];
    f.session.contextUsage.mockResolvedValue({ tokens: 42_000, contextWindow: 100_000 });
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        onRequestDispatch: (cb) => callbacksA.push(cb),
      }),
    ).toContain('Context is 42% full.');
    f.session.contextUsage.mockResolvedValue({ tokens: 68_000, contextWindow: 100_000 });
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        onRequestDispatch: (cb) => callbacksB.push(cb),
      }),
    ).toContain('Context is 68% full.');
    expect(callbacksA).toHaveLength(1);
    expect(callbacksB).toHaveLength(1);

    // Dispatching request A consumes only the 40% band, never the 60% band.
    callbacksA[0]!();
    f.session.contextUsage.mockResolvedValue({ tokens: 45_000, contextWindow: 100_000 });
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');
    f.session.contextUsage.mockResolvedValue({ tokens: 68_000, contextWindow: 100_000 });
    expect(await f.runtime.contextFillReminder(f.execution)).toContain('Context is 68% full.');

    // Dispatching request B consumes the 60% band; replaying A does not regress it.
    callbacksB[0]!();
    callbacksA[0]!();
    expect(await f.runtime.contextFillReminder(f.execution)).toBe('');

    // A stale callback captured before a branch change does not acknowledge the new cycle/version.
    f.session.contextUsage.mockResolvedValue({ tokens: 42_000, contextWindow: 100_000 });
    await f.emit('session_tree', { status: 'completed' });
    const callbacksC: (() => void)[] = [];
    f.session.contextUsage.mockResolvedValue({ tokens: 88_000, contextWindow: 100_000 });
    expect(
      await f.runtime.contextFillReminder({
        ...f.execution,
        onRequestDispatch: (cb) => callbacksC.push(cb),
      }),
    ).toContain('Context is 88% full.');
    f.session.contextUsage.mockResolvedValue({ tokens: 42_000, contextWindow: 100_000 });
    await f.emit('session_tree', { status: 'completed' });
    callbacksC[0]!();
    expect(await f.runtime.contextFillReminder(f.execution)).toContain('Context is 42% full.');

    // State change during await contextUsage() suppresses emission and registers no callback.
    let resolveUsage!: (value: { tokens: number; contextWindow: number }) => void;
    f.session.contextUsage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUsage = resolve;
        }),
    );
    const inFlightCallbacks: (() => void)[] = [];
    const pending = f.runtime.contextFillReminder({
      ...f.execution,
      onRequestDispatch: (cb) => inFlightCallbacks.push(cb),
    });
    await f.emit('session_tree', { status: 'started' });
    resolveUsage({ tokens: 70_000, contextWindow: 100_000 });
    expect(await pending).toBe('');
    expect(inFlightCallbacks).toHaveLength(0);
    await f.runtime.stop();
  });
});
