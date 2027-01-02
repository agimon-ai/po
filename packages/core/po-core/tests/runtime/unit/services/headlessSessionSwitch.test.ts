import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Type } from 'typebox';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../src/schemas/hostServiceContracts';
import type { SessionSwitchCoordinator, SessionSwitchValues } from '../../../../src/schemas/sessionSwitch';
import { bindGenerationContext } from '../../../../src/server/generationGate';
import { PoServerScope } from '../../../../src/server/serverScope';
import { HeadlessHost } from '../../../../src/systems/main/adapters/headlessHost';
import { bindSessionSwitch } from '../../../../src/systems/main/adapters/headlessSessionSwitch';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (close.length) await close.pop()!();
});
async function previewFixture(pause?: () => Promise<void>, mode: string[] = [], tokens = 50000) {
  const hostScope = await PoServerScope.open('host');
  bindGenerationContext(createNodePlatform().asyncContext);
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const scope = await PoServerScope.open('session', hostScope);
  const owner = {
    packageName: '@test/tools',
    entry: './server.ts',
    module: './server.mjs',
    scopes: ['session'] as const,
    required: true,
    owners: [
      { preset: 'default', layer: 'default' },
      { preset: 'alias', layer: 'default' },
    ],
  };
  const activate = vi.fn();
  const host = new HeadlessHost(scope, {
    candidates: [owner],
    selection: { preset: 'default', activeLayers: [], domains: [], state: { mode } },
    context: (selection) => ({ selection }) as never,
    resolveSelection: (selection) =>
      selection.preset === 'alias' ? { ...selection, domains: ['equivalent'] } : selection,
    validateSelection: activate,
    applyTools: () => {},
    applyResources: () => {},
  });
  close.push(async () => {
    await host.close();
    await scope.dispose();
  });
  host.setAvailableSources([owner.packageName]);
  const service = host.forOwner(owner, () => {});
  const read = vi.fn(() => 'unsafe');
  service.registerResource({ kind: 'context', name: 'dynamic', when: { domain: 'unsafe' }, read });
  service.registerResource({
    kind: 'context',
    name: 'tail',
    when: { domain: 'equivalent' },
    requestTail: true,
    read,
    preview: read,
  });
  service.registerResource({
    kind: 'context',
    name: 'persona',
    read: () => 'current',
    preview: async ({ selection }) => {
      if (selection.profile === 'slow') await pause?.();
      if (selection.profile === 'unreadable') throw new Error('Unavailable preview');
      return selection.profile ?? 'current';
    },
  });
  service.registerTool({
    name: 'same',
    when: { domain: 'opaque' },
    get description() {
      return read();
    },
    parameters: Type.Object({}),
    execute: async () => ({ content: [] }),
  });
  for (const [domain, schema] of [
    ['equivalent', Type.String()],
    ['design', Type.Number()],
    [undefined, Type.String()],
  ] as const) {
    service.registerTool({
      name: 'same',
      description: 'same',
      parameters: Type.Object({ value: schema }),
      ...(domain ? { when: { domain } } : {}),
      execute: async () => ({ content: [] }),
    });
  }
  for (const id of ['goal', 'voice-auto']) {
    service.registerTool({
      name: id === 'goal' ? 'goal_status' : 'voice_status',
      description: 'Read mode status',
      parameters: Type.Object({}),
      when: { state: { mode: id } },
      execute: async () => ({ content: [] }),
    });
  }
  await host.select({});
  activate.mockClear();
  return { ...fixture(tokens, 100000, 'interactive', host), activate, read };
}
function fixture(tokens = 50_000, contextWindow = 100_000, interaction = 'interactive', headlessHost?: HeadlessHost) {
  const contextBudget = vi.fn(async (): Promise<{ tokens: number; userTokens: number; messageTokens?: number }> => ({
    tokens,
    userTokens: 0,
  }));
  const admitCompact = vi.fn(async () => ({ status: 'noop' }));
  const release = vi.fn();
  const state = { thinkingLevel: 'low', fastMode: false, model: { provider: 'test', id: 'old' } };
  const journal: unknown[] = [];
  const runtime = {
    sessionId: 's',
    conversationId: 'main',
    settingsSwitch: undefined as SessionSwitchCoordinator | undefined,
    readAgentSelection: async () => state,
    readState: async () => state,
    getContextUsage: vi.fn(async () => ({ contextWindow })),
    availableModels: async () => [{ provider: 'test', id: 'new', contextWindow }],
    reserveSettingsSwitch: () => ({ release, waitForIdle: async () => {} }),
    admitCompact,
    lane: { contextBudget },
    appendCustomEntryOnce: async (_: string, data: unknown) => {
      journal.push(data);
    },
    customSnapshot: async () => ({
      available: true,
      entry: journal.length ? { data: journal.at(-1) } : undefined,
    }),
  };
  const selection = { modes: [], domains: [] as string[], preset: 'default', profile: null };
  const options = { environment: {}, interaction, allowProfileHandoff: true };
  const shared = {
    platform: createNodePlatform(),
    runtime,
    headlessHost,
    toolGuidance: [],
    projectContextFiles: [],
    isAssistant: false,
    readPersonTimeZone: () => undefined,
    options,
    reportFailure: vi.fn(),
    mcpLifecycle: new AbortController(),
  };
  const binding = bindSessionSwitch(
    shared as unknown as Parameters<typeof bindSessionSwitch>[0],
    {
      settleHost: async () => {},
      async *entriesNewestFirst() {
        yield { type: 'compaction', id: '42' };
      },
      readAppliedContext: () => ({ session: { revision: 1 }, selection }),
    } as unknown as Parameters<typeof bindSessionSwitch>[1],
  );
  const unbind = binding.bind();
  close.push(async () => {
    await binding.close();
    unbind();
  });
  const coordinator = runtime.settingsSwitch!;
  const apply = vi.fn(async () => {});
  const request = (to: SessionSwitchValues) =>
    coordinator.request({
      from: { model: ['test/old'], thinking: ['low'], fast: ['false'], domains: [] },
      to,
      authority: 'session.setModel',
      apply,
      validate: async () => {},
    });
  return {
    runtime,
    options,
    unbind,
    contextBudget,
    admitCompact,
    request,
    apply,
    selection,
    journal,
    binding,
    coordinator,
    release,
    shared,
  };
}
describe('production session switch binding', () => {
  it.each([39_999, 40_000, 40_001])(
    'counts only messages against the switch threshold at %i',
    async (messageTokens) => {
      const f = await previewFixture();
      f.contextBudget.mockResolvedValue({ tokens: 95_000, userTokens: 5000, messageTokens });
      expect((await (await f.request({ mode: ['goal'] })).settled).phase).toBe('complete');
      expect(f.admitCompact).toHaveBeenCalledTimes(messageTokens > 40_000 ? 1 : 0);
      expect(f.apply).toHaveBeenCalledOnce();
    },
  );
  it.each([true, false])('compacts large contexts before mode enabled=%s', async (enabled) => {
    const mode = enabled ? [] : ['goal'];
    const f = await previewFixture(undefined, mode, 40_001);
    Object.assign(f.selection, { modes: mode });
    const waiting = barrier();
    const started = barrier();
    f.admitCompact.mockImplementationOnce(async () => {
      started.resolve();
      await waiting.promise;
      return { status: 'noop' };
    });
    const admission = await f.coordinator.request({
      from: { mode },
      to: { mode: enabled ? ['goal'] : [] },
      authority: 'mode:goal',
      apply: f.apply,
      validate: async () => {},
    });
    await started.promise;
    expect(f.apply).not.toHaveBeenCalled();
    waiting.resolve();
    expect((await admission.settled).phase).toBe('complete');
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it.each([true, false])('keeps large histories intact for Voice enabled=%s', async (enabled) => {
    const mode = enabled ? ['goal'] : ['goal', 'voice-auto'];
    const f = await previewFixture(undefined, mode, 40_001);
    Object.assign(f.selection, { modes: mode });
    const admission = await f.coordinator.request({
      from: { mode },
      to: { mode: enabled ? ['goal', 'voice-auto'] : ['goal'] },
      authority: 'mode:voice-auto',
      runtimeIntent: { key: 'runtime:voice', alwaysApply: true },
      apply: f.apply,
      validate: async () => {},
    });
    expect((await admission.settled).phase).toBe('complete');
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
  it('still compacts when Voice and Goal change together', async () => {
    const f = await previewFixture();
    expect((await (await f.request({ mode: ['voice-auto', 'goal'] })).settled).phase).toBe('complete');
    expect(f.admitCompact).toHaveBeenCalledOnce();
  });
  it('skips mode changes with an identical prompt and tool set', async () => {
    const f = await previewFixture();
    expect((await (await f.request({ mode: ['silent'] })).settled).phase).toBe('complete');
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
  it('holds queued sends through publication after compaction and after the owner write', async () => {
    const f = await previewFixture(undefined, [], 40_001);
    const compacted = barrier();
    const applied = barrier();
    const first = barrier();
    const second = barrier();
    let pending: Promise<void> | undefined;
    Object.assign(f.options, {
      switchPublication: {
        async prepare<T>(signal: AbortSignal, run: (check: () => void) => Promise<T>) {
          if (pending === first.promise) compacted.resolve();
          if (pending === second.promise) applied.resolve();
          await pending;
          return run(() => signal.throwIfAborted());
        },
      },
    });
    f.admitCompact.mockImplementationOnce(async () => {
      pending = first.promise;
      return { status: 'noop' };
    });
    f.apply.mockImplementationOnce(async () => {
      pending = second.promise;
    });
    const admission = await f.request({ domains: ['design'] });
    await compacted.promise;
    expect(f.apply).not.toHaveBeenCalled();
    first.resolve();
    await applied.promise;
    expect(f.release).not.toHaveBeenCalled();
    second.resolve();
    expect((await admission.settled).phase).toBe('complete');
    expect(f.apply).toHaveBeenCalledOnce();
    expect(f.admitCompact).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledWith(true);
  });
  it.each([true, false])('settles a mode change that restarts its own MCP surface, replaced=%s', async (replaced) => {
    const f = await previewFixture();
    let applied = false;
    Object.assign(f.options, {
      switchPublication: {
        async prepare<T>(signal: AbortSignal, run: (check: () => void) => Promise<T>) {
          if (applied) {
            applied = false;
            f.shared.mcpLifecycle.abort();
            // Closing the session aborts the lifecycle without a replacement.
            if (replaced) f.shared.mcpLifecycle = new AbortController();
          }
          return run(() => signal.throwIfAborted());
        },
      },
    });
    f.apply.mockImplementationOnce(async () => {
      applied = true;
    });
    const admission = await f.request({ mode: ['silent'] });
    expect((await admission.settled).phase).toBe(replaced ? 'complete' : 'failed');
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it('waits for package publication before reading the switch source or reserving the lane', async () => {
    const f = fixture();
    const entered = barrier();
    const published = barrier();
    const read = vi.spyOn(f.runtime, 'readState');
    Object.assign(f.options, {
      switchPublication: {
        async prepare<T>(signal: AbortSignal, run: (check: () => void) => Promise<T>) {
          entered.resolve();
          await published.promise;
          return run(() => signal.throwIfAborted());
        },
      },
    });
    const pending = f.request({ thinking: ['high'] });
    await entered.promise;
    expect(read).not.toHaveBeenCalled();
    expect(f.journal).toHaveLength(0);
    published.resolve();
    expect((await (await pending).settled).phase).toBe('complete');
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it('refuses permanent profile changes in no-profile Cloud rooms without blocking sampler settings', async () => {
    const f = fixture();
    f.options.allowProfileHandoff = false;
    expect((await (await f.request({ profile: ['private'] })).settled).phase).toBe('failed');
    expect(f.admitCompact).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
    const g = fixture();
    g.options.allowProfileHandoff = false;
    expect((await (await g.request({ thinking: ['high'] })).settled).phase).toBe('complete');
  });
  it.each(['off', 'pending-off'])('revalidates before compaction after admission while %s', async (state) => {
    const f = fixture(105_000);
    let participation = 'on';
    Object.assign(f.runtime, { assistantParticipation: async () => participation });
    f.contextBudget.mockImplementationOnce(async () => {
      participation = state;
      return { tokens: 105_000, userTokens: 0 };
    });
    expect((await (await f.request({ model: ['test/new'] })).settled).phase).toBe('failed');
    expect(f.admitCompact).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('does not apply settings if participation changes during final fit verification', async () => {
    const f = fixture();
    let enabled = true;
    Object.assign(f.runtime, { assistantParticipation: async () => (enabled ? 'on' : 'off') });
    f.contextBudget.mockResolvedValueOnce({ tokens: 1000, userTokens: 0 }).mockImplementationOnce(async () => {
      enabled = false;
      return { tokens: 1000, userTokens: 0 };
    });
    expect((await (await f.request({ model: ['test/new'] })).settled).phase).toBe('failed');
    expect(f.contextBudget).toHaveBeenCalledTimes(2);
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([{ thinking: ['high'] }, { fast: ['true'] }])('skips even the budget read for %j', async (to) => {
    const f = fixture();
    expect((await (await f.request(to)).settled).phase).toBe('complete');
    expect(f.contextBudget).not.toHaveBeenCalled();
  });
  it('does not compact a long conversation when switching to a larger window', async () => {
    const f = fixture();
    expect((await (await f.request({ model: ['test/new'] })).settled).phase).toBe('complete');
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
  it.each([
    [80_000, true],
    [79_999, false],
    [0, false],
    [Infinity, false],
  ] as const)('checks the live window %i including room for changed instructions', async (contextWindow, fits) => {
    const f = await previewFixture();
    f.runtime.getContextUsage.mockResolvedValue({ contextWindow });
    f.admitCompact.mockRejectedValue(new Error('Compaction failed'));
    const result = await (await f.request({ profile: ['other'] })).settled;
    expect(result).toMatchObject({ phase: 'failed', canSkipCompaction: fits });
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([
    [100_000, 50_000, true],
    [40_000, 50_000, false],
    [0, 50_000, false],
    [100_000, NaN, false],
    [100_000, -1, false],
  ] as const)('checks the target window %i against a fresh budget of %i', async (contextWindow, tokens, fits) => {
    const f = await previewFixture();
    f.runtime.availableModels = async () => [{ provider: 'test', id: 'new', contextWindow }];
    f.admitCompact.mockImplementationOnce(async () => {
      f.contextBudget.mockResolvedValue({ tokens, userTokens: 0 });
      throw new Error('Compaction failed');
    });
    const result = await (await f.request({ model: ['test/new'], profile: ['other'] })).settled;
    expect(result).toMatchObject({ phase: 'failed', canSkipCompaction: fits });
    expect(f.runtime.getContextUsage).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('refuses the model if the checkpoint still does not fit', async () => {
    const f = fixture(12000, 8000);
    expect((await (await f.request({ model: ['test/new'] })).settled).phase).toBe('failed');
    expect(f.admitCompact).toHaveBeenCalledOnce();
    expect(f.apply).not.toHaveBeenCalled();
  });
  it('uses live committed domains, not the stale source supplied by a caller', async () => {
    const f = fixture();
    f.selection.domains.push('design');
    expect((await f.request({ domains: ['design'] })).status).toBe('unchanged');
    expect(f.apply).not.toHaveBeenCalled();
  });
  it.each([40_000, 40_001])('falls back to the allowance for unknown windows at %i', async (tokens) => {
    const f = fixture(tokens, 0);
    expect((await (await f.request({ model: ['test/new'] })).settled).phase).toBe('complete');
    expect(f.admitCompact).toHaveBeenCalledTimes(tokens === 40_000 ? 0 : 1);
  });
  it.each([
    { preset: ['alias'] },
    { domains: ['unsafe'] },
    { domains: ['opaque'] },
    { profile: ['current'] },
    { profile: ['unreadable'] },
  ])('skips equivalent or unpreviewable changes %j without activation', async (to) => {
    const f = await previewFixture();
    expect((await (await f.request(to)).settled).phase).toBe('complete');
    expect(f.contextBudget).not.toHaveBeenCalled();
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it.each([{ profile: ['other'] }, { domains: ['design'], thinking: ['high'], fast: ['true'] }])(
    'detects committed prompt and schema changes %j',
    async (to) => {
      const f = await previewFixture();
      expect((await (await f.request(to)).settled).phase).toBe('complete');
      expect(f.admitCompact).toHaveBeenCalledOnce();
      expect(f.activate).not.toHaveBeenCalled();
    },
  );
  it('does not apply the capability allowance to an equivalent selection mixed with a provider change', async () => {
    const f = await previewFixture();
    f.runtime.availableModels = async () => [{ provider: 'other', id: 'old', contextWindow: 100_000 }];
    const to = { preset: ['alias'], model: ['other/old'], thinking: ['high'], fast: ['true'] };
    expect((await (await f.request(to)).settled).phase).toBe('complete');
    expect(f.contextBudget).toHaveBeenCalledTimes(2);
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
  it('does not estimate a context change from an unresolved model identifier', async () => {
    const f = fixture();
    await (
      await f.request({ model: ['unavailable/model'] })
    ).settled;
    expect(f.contextBudget).not.toHaveBeenCalled();
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
  it('does not let a superseded unresponsive preview delay the final selection or read its budget', async () => {
    const entered = barrier();
    const blocked = barrier();
    const f = await previewFixture(() => {
      entered.resolve();
      return blocked.promise;
    });
    try {
      const first = await f.request({ profile: ['slow'] });
      await entered.promise;
      const final = await f.request({ profile: ['current'] });
      await vi.waitFor(() => expect(f.apply).toHaveBeenCalledOnce());
      await Promise.all([first.settled, final.settled]);
    } finally {
      blocked.resolve();
    }
    expect(f.contextBudget).not.toHaveBeenCalled();
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
  it('retains capability compaction when a mixed batch fits the target model', async () => {
    const f = await previewFixture();
    expect((await (await f.request({ domains: ['design'], model: ['test/new'] })).settled).phase).toBe('complete');
    expect(f.admitCompact).toHaveBeenCalledOnce();
  });
  it('accepts a smaller model when the post-checkpoint estimate fits', async () => {
    const f = fixture(8000, 8000);
    f.contextBudget.mockResolvedValueOnce({ tokens: 8001, userTokens: 7900 });
    expect((await (await f.request({ model: ['test/new'] })).settled).phase).toBe('complete');
    expect(f.admitCompact).toHaveBeenCalledOnce();
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it('discards the obsolete window decision when a model changes during budget lookup', async () => {
    const f = fixture(12000, 8000);
    const entered = barrier();
    const unblock = barrier();
    f.contextBudget.mockImplementationOnce(async () => {
      entered.resolve();
      await unblock.promise;
      return { tokens: 12000, userTokens: 0 };
    });
    const first = await f.request({ model: ['test/new'] });
    await entered.promise;
    const next = await f.request({ model: ['test/old'], thinking: ['high'] });
    unblock.resolve();
    expect((await first.settled).phase).toBe('complete');
    expect((await next.settled).phase).toBe('complete');
    expect(f.admitCompact).not.toHaveBeenCalled();
  });
});

const applying = {
  session: 's',
  branch: 'main',
  id: 'switch',
  authority: 'session.setModelSettings',
  phase: 'applying',
  from: { thinking: ['high'] },
  to: { thinking: ['low'] },
  seq: 7,
};
describe('production session switch restart', () => {
  it('probes only the journal and leaves interrupted switches for restore', async () => {
    const f = fixture();
    const selection = vi.spyOn(f.runtime, 'readAgentSelection');
    expect(await f.binding.canAdmitOpening()).toBe(true);
    const complete = { ...applying, phase: 'complete' };
    for (const receipt of [
      applying,
      { ...complete, held: true },
      { ...complete, queued: { id: 'next', to: {} } },
      { ...complete, failedAxes: ['thinking'] },
      { ...complete, persistenceFailed: true },
      { ...complete, branch: 'other' },
      { phase: 'complete' },
    ]) {
      f.journal.push(receipt);
      expect(await f.binding.canAdmitOpening()).toBe(false);
      expect(f.journal.at(-1)).toBe(receipt);
    }
    f.journal.push(complete);
    expect(await f.binding.canAdmitOpening()).toBe(true);
    expect(selection).not.toHaveBeenCalled();
  });
  it('defers when the journal is unavailable or unreadable', async () => {
    const f = fixture();
    vi.spyOn(f.runtime, 'customSnapshot')
      .mockResolvedValueOnce({ available: false, entry: undefined })
      .mockRejectedValueOnce(new Error('unavailable'));
    expect(await f.binding.canAdmitOpening()).toBe(false);
    expect(await f.binding.canAdmitOpening()).toBe(false);
  });
  it('reconciles a committed summary missing its receipt without replaying the write', async () => {
    const f = fixture(50000, 0);
    const switchCheckpoint = vi.fn(async () => '42');
    Object.assign(f.runtime, { switchCheckpoint });
    const to = { model: ['test/new'] };
    f.journal.push({
      ...applying,
      phase: 'compacting',
      summaryAttempt: 'attempt-7',
      from: { model: ['test/old'] },
      to,
    });
    await f.binding.restore();
    expect(switchCheckpoint).toHaveBeenCalledWith('attempt-7');
    expect(f.coordinator.current()).toMatchObject({ phase: 'failed', held: true, retryable: false });
    expect(f.apply).not.toHaveBeenCalled();
    expect((await (await f.request(to)).settled).phase).toBe('complete');
    expect(f.admitCompact).not.toHaveBeenCalled();
    expect(f.apply).toHaveBeenCalledOnce();
  });
  it('persists completion only for a matching sampler read-back', async () => {
    const f = fixture();
    f.journal.push(applying);
    await f.binding.restore();
    expect(f.journal.at(-1)).toMatchObject({ phase: 'complete' });
    expect(f.coordinator.current()?.phase).toBe('complete');
    expect(f.release).not.toHaveBeenCalled();
  });
  it.each([
    { authorities: ['session.setModel', 'session.selection'] },
    { queued: { id: 'second', to: { mode: ['plan'] } } },
    { failedAxes: ['profile'] },
    { persistenceFailed: true },
    { to: { thinking: ['high'] } },
    { phase: 'complete', failedAxes: ['domains'], held: true },
  ])('rebuilds the interrupted hold for %j', async (extra) => {
    const f = fixture();
    f.journal.push({ ...applying, ...extra });
    f.unbind();
    f.runtime.settingsSwitch = undefined;
    await f.binding.restore();
    expect(f.runtime.settingsSwitch).toBe(f.coordinator);
    expect(f.coordinator.current()).toMatchObject({ phase: 'failed', retryable: false, restored: true, held: true });
    expect(f.release).toHaveBeenCalledWith(false);
    expect(f.journal).toHaveLength(1);
  });
  it('keeps the saved timestamp on the recovery completion so repeated restores stay identical', async () => {
    const f = fixture();
    f.journal.push({ ...applying, timestamp: 1234 });
    await f.binding.restore();
    expect(f.journal.at(-1)).toMatchObject({ phase: 'complete', timestamp: 1234 });
    expect(f.coordinator.current()?.timestamp).toBe(1234);
  });
  it('joins an in-flight durable append on headless shutdown after cancelling admission', async () => {
    const f = fixture();
    const writing = barrier();
    const flush = barrier();
    vi.spyOn(f.runtime, 'appendCustomEntryOnce').mockImplementationOnce(async () => {
      writing.resolve();
      await flush.promise;
    });
    const request = expect(f.request({ model: ['test/new'] })).rejects.toBeDefined();
    await writing.promise;
    const closed = vi.fn();
    const closing = f.binding.close().then(closed);
    try {
      await request;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(closed).not.toHaveBeenCalled();
    } finally {
      flush.resolve();
      await closing;
    }
    expect(closed).toHaveBeenCalledOnce();
    expect(f.apply).not.toHaveBeenCalled();
  });

  it('retains a hold with the actual settings if the completion save fails', async () => {
    const f = fixture();
    f.journal.push(applying);
    vi.spyOn(f.runtime, 'appendCustomEntryOnce').mockRejectedValueOnce(new Error('unavailable'));
    await f.binding.restore();
    expect(f.coordinator.current()).toMatchObject({
      phase: 'failed',
      held: true,
      persistenceFailed: true,
      actual: { thinking: ['low'], fast: ['false'], preset: ['default'] },
    });
    expect(f.release).toHaveBeenCalledWith(false);
  });
  it('does not block unattended recovery on an interrupted pick', async () => {
    const f = fixture(0, 0, 'unattended');
    f.journal.push({ ...applying, phase: 'waiting' });
    await f.binding.restore();
    expect(f.coordinator.current()).toMatchObject({ phase: 'failed', held: false });
    expect(f.release).not.toHaveBeenCalled();
  });
  it('restores revisions and a durable dismissal without restoring the hold', async () => {
    const f = fixture();
    f.journal.push({ ...applying, phase: 'failed', winners: { thinking: { requestId: 'pick', revision: 6 } } });
    await f.binding.restore();
    await f.coordinator.dismiss!('switch');
    const restarted = fixture();
    restarted.journal.push(f.journal.at(-1));
    expect(await restarted.binding.canAdmitOpening()).toBe(true);
    await restarted.binding.restore();
    expect(restarted.coordinator.current()).toMatchObject({ resolution: 'dismissed', held: false });
    expect(restarted.coordinator.revisions?.()).toEqual({ thinking: 6 });
    expect(restarted.release).not.toHaveBeenCalled();
  });
});
