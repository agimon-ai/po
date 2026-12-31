import {
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessSelection,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { ProfileIdentityProjectionSchema } from '@agimon-ai/po-core/profileIdentity';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope, type PoServerBundleEntry } from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost, restoreHeadlessSelection } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Result, Schema } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

const candidate: PoServerBundleEntry = {
  packageName: '@test/tools',
  entry: './src/server.ts',
  module: './server.mjs',
  scopes: ['session'],
  owners: [{ preset: 'development', layer: 'tools' }],
  required: true,
};
const initial: PoHeadlessSelection = {
  preset: 'development',
  activeLayers: ['tools'],
  domains: [],
  state: {},
};

/** One package's view of the host; `dispose` releases what it registered, as unmounting the package does. */
function ownerView(
  host: HeadlessHost,
  owner: PoServerBundleEntry,
): { service: PoHeadlessHostService; dispose(): void } {
  const cleanups: (() => void)[] = [];
  return {
    service: host.forOwner(owner, (cleanup) => cleanups.push(cleanup)),
    dispose() {
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    },
  };
}

async function setup(
  applyTools: (tools: readonly PoHeadlessTool[]) => void | Promise<void>,
  options: {
    required?: boolean;
    owners?: PoServerBundleEntry['owners'];
    failActivity?: boolean;
    gatedTool?: boolean;
    allowedTools?: (selection: PoHeadlessSelection) => readonly string[];
    resolveSelection?: (selection: PoHeadlessSelection) => Promise<PoHeadlessSelection>;
    validateSelection?: (selection: PoHeadlessSelection) => void;
  } = {},
) {
  const selectedCandidate = {
    ...candidate,
    required: options.required ?? candidate.required,
    owners: options.owners ?? candidate.owners,
  };
  let replaceRestriction!: (names: string[]) => void;
  let registerLateTool!: () => void;
  const onApplied = vi.fn();
  const onError = vi.fn();
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const host = new HeadlessHost(root, {
    candidates: [selectedCandidate],
    selection: initial,
    applyTools,
    resolveSelection: options.resolveSelection,
    validateSelection: options.validateSelection,
    ...(options.allowedTools === undefined ? {} : { allowedTools: options.allowedTools }),
    applyResources: () => undefined,
    onError,
    onApplied,
    context: (selection): PoHeadlessExecutionContext => ({
      cwd: '/test',
      repoRoot: '/test',
      sessionId: 'test',
      environment: {},
      selection,
      shutdown: vi.fn(),
      client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
      session: {
        entries: () => [],
        entriesNewestFirst: async function* () {},
        appendCustomEntry: vi.fn(),
        prompt: vi.fn(),
        abort: vi.fn(),
        compact: vi.fn(),
        activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
      },
    }),
  });
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
  const stop = vi.fn();
  const start = vi.fn(() => {
    if (options.failActivity) throw new Error('optional activity unavailable');
    return stop;
  });
  const service = ownerView(host, selectedCandidate).service;
  let dynamic: ReturnType<typeof service.registerToolRestriction> | undefined;
  replaceRestriction = (allowedTools) => {
    dynamic?.dispose();
    dynamic = service.registerToolRestriction({ allowedTools });
  };
  registerLateTool = () => {
    service.registerTool({ name: 'late_tool', description: 'late', parameters: Type.Object({}), execute });
  };
  service.registerTool({ name: 'test_tool', description: 'test', parameters: Type.Object({}), execute });
  if (options.gatedTool) {
    service.registerTool({
      name: 'gated_tool',
      description: 'gated',
      parameters: Type.Object({}),
      when: { state: { mode: 'restricted' }, attribution: { kind: 'mode', name: 'restricted' } },
      execute,
    });
  }
  service.registerToolRestriction({
    when: { state: { mode: 'restricted' } },
    allowedTools: ['other_tool'],
  });
  service.registerActivity({ name: 'watch', start });
  host.setAvailableSources([selectedCandidate.packageName]);
  return {
    root,
    host,
    replaceRestriction,
    registerLateTool,
    onApplied,
    execute,
    start,
    stop,
    onError,
    close: async () => {
      await host.close();
      await root.dispose();
    },
  };
}

describe('initial headless selection', () => {
  it('resolves in registration order before host resolution, validation and resources, only until applied', async () => {
    const order: string[] = [];
    const fixture = await setup(() => undefined, {
      resolveSelection: async (selection) => {
        order.push('host');
        expect(selection.profile).toBeUndefined();
        return selection;
      },
      validateSelection: (selection) => {
        order.push('validate');
        expect(selection.profile).toBeUndefined();
      },
    });
    try {
      fixture.host.registerInitialSelectionResolver((selection) => {
        order.push('first');
        return { ...selection, profile: 'missing' };
      });
      fixture.host.registerInitialSelectionResolver((selection) => {
        order.push('second');
        expect(selection.profile).toBe('missing');
        return { ...selection, profile: undefined };
      });
      ownerView(fixture.host, candidate).service.registerResource({
        name: 'initial',
        kind: 'context',
        read: async () => {
          order.push('resource');
          return 'ready';
        },
      });
      await fixture.host.select({});
      expect(order).toEqual(['first', 'second', 'host', 'validate', 'resource']);
      order.length = 0;
      await fixture.host.select({});
      expect(order).not.toContain('first');
      expect(order).not.toContain('second');
    } finally {
      await fixture.close();
    }
  });

  it('retries initial resolution after a failed apply and preserves later explicit selections', async () => {
    const validateSelection = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('not ready');
      })
      .mockImplementation(() => undefined);
    const fixture = await setup(() => undefined, { validateSelection });
    const resolve = vi.fn((selection: PoHeadlessSelection) => ({ ...selection, profile: undefined }));
    try {
      fixture.host.registerInitialSelectionResolver(resolve);
      await expect(fixture.host.select({ profile: 'missing' })).rejects.toThrow('not ready');
      await fixture.host.select({ profile: 'missing' });
      expect(resolve).toHaveBeenCalledTimes(2);
      await fixture.host.select({ profile: 'explicit' });
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(fixture.onApplied.mock.lastCall?.[0].profile).toBe('explicit');
    } finally {
      await fixture.close();
    }
  });

  it('awaits an asynchronous resolver in registration order before host resolution', async () => {
    const order: string[] = [];
    const fixture = await setup(() => undefined, {
      resolveSelection: async (selection) => {
        order.push('host');
        expect(selection.profile).toBe('after-second');
        return selection;
      },
    });
    try {
      fixture.host.registerInitialSelectionResolver(async (selection) => {
        order.push('first:start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('first:end');
        return { ...selection, profile: 'after-first' };
      });
      fixture.host.registerInitialSelectionResolver(async (selection) => {
        order.push('second');
        expect(selection.profile).toBe('after-first');
        return { ...selection, profile: 'after-second' };
      });
      await fixture.host.select({});
      expect(order).toEqual(['first:start', 'first:end', 'second', 'host']);
      expect(fixture.host.context.selection.profile).toBe('after-second');
    } finally {
      await fixture.close();
    }
  });

  it('retries an asynchronous resolver that rejected, without latching its profile', async () => {
    const fixture = await setup(() => undefined);
    const resolve = vi
      .fn<(selection: PoHeadlessSelection) => Promise<PoHeadlessSelection>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementation(async (selection) => ({ ...selection, profile: undefined }));
    try {
      fixture.host.registerInitialSelectionResolver(resolve);
      await expect(fixture.host.select({ profile: 'mailbox' })).rejects.toThrow('boom');
      await fixture.host.select({ profile: 'mailbox' });
      expect(resolve).toHaveBeenCalledTimes(2);
      await fixture.host.inheritSelection({ profile: 'other' });
      // The resolver cleared the name on the retry, so that decision is latched, not the failed attempt's.
      expect(fixture.host.context.selection.profile).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  describe('profile decision latch', () => {
    it('keeps a requested profile the resolver cleared against turn-admission inheritance', async () => {
      const fixture = await setup(() => undefined);
      try {
        fixture.host.registerInitialSelectionResolver(async (selection) => ({ ...selection, profile: undefined }));
        await fixture.host.select({ profile: 'mailbox' });
        expect(fixture.host.context.selection.profile).toBeUndefined();

        await fixture.host.inheritSelection({ profile: 'mailbox' });
        expect(fixture.host.context.selection.profile).toBeUndefined();

        await fixture.host.inheritSelection({ profile: 'mailbox', domains: ['updated'] });
        expect(fixture.host.context.selection).toMatchObject({ domains: ['updated'] });
        expect(fixture.host.context.selection.profile).toBeUndefined();
      } finally {
        await fixture.close();
      }
    });

    it('keeps a default profile the resolver supplied when the inherited profile is empty', async () => {
      const fixture = await setup(() => undefined);
      try {
        fixture.host.registerInitialSelectionResolver(async (selection) => ({
          ...selection,
          profile: 'default-mailbox',
        }));
        await fixture.host.select({});
        expect(fixture.host.context.selection.profile).toBe('default-mailbox');

        await fixture.host.inheritSelection({ profile: undefined });
        expect(fixture.host.context.selection.profile).toBe('default-mailbox');
      } finally {
        await fixture.close();
      }
    });

    it('still lets an explicit selection change a latched profile', async () => {
      const fixture = await setup(() => undefined);
      try {
        fixture.host.registerInitialSelectionResolver(async (selection) => ({ ...selection, profile: undefined }));
        await fixture.host.select({ profile: 'mailbox' });

        await fixture.host.changeSelection({ axis: 'profile', profile: 'explicit' });
        expect(fixture.host.context.selection.profile).toBe('explicit');
        await fixture.host.inheritSelection({ profile: 'mailbox' });
        expect(fixture.host.context.selection.profile).toBe('explicit');
      } finally {
        await fixture.close();
      }
    });

    it.each(['mailbox', undefined])('latches a completed profile decision even when unchanged: %s', async (profile) => {
      const fixture = await setup(() => undefined);
      try {
        fixture.host.registerInitialSelectionResolver(async (selection) => selection);
        await fixture.host.select({ profile });

        await fixture.host.inheritSelection({ profile: 'next' });
        expect(fixture.host.context.selection.profile).toBe(profile);
      } finally {
        await fixture.close();
      }
    });

    it('does not latch when no initial resolver is registered', async () => {
      const fixture = await setup(() => undefined);
      try {
        await fixture.host.select({});
        await fixture.host.inheritSelection({ profile: 'inherited' });
        expect(fixture.host.context.selection.profile).toBe('inherited');
      } finally {
        await fixture.close();
      }
    });
  });

  it('removes resolvers explicitly and with their registering context', async () => {
    const fixture = await setup(() => undefined);
    const resolve = vi.fn((selection: PoHeadlessSelection) => selection);
    try {
      const dispose = fixture.host.registerInitialSelectionResolver(resolve);
      dispose();
      const child = ownerView(fixture.host, candidate);
      child.service.registerInitialSelectionResolver(resolve);
      child.dispose();
      await fixture.host.select({});
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('does not resurrect a fallback profile when an accepted projection omits it', () => {
    const fallback = { ...initial, profile: 'missing' };
    expect(restoreHeadlessSelection([], fallback)).toEqual(fallback);
    const restored = restoreHeadlessSelection(
      [
        {
          type: 'custom',
          customType: 'po-context',
          data: { selection: { preset: initial.preset, domains: [] } },
        },
      ],
      fallback,
    );
    expect(restored).toEqual({ ...fallback, profile: undefined });
    expect(Object.hasOwn(restored, 'profile')).toBe(true);
  });

  it('accepts a null profile identity clear marker without relaxing names', () => {
    const decode = Schema.decodeUnknownResult(ProfileIdentityProjectionSchema, { onExcessProperty: 'error' });
    expect(Result.isSuccess(decode({ profile: null }))).toBe(true);
    expect(Result.isSuccess(decode({ profile: 'persona' }))).toBe(true);
    expect(Result.isSuccess(decode({ profile: '' }))).toBe(false);
    expect(Result.isSuccess(decode({}))).toBe(false);
    expect(Result.isSuccess(decode({ profile: null, extra: true }))).toBe(false);
  });
});

describe('retained headless contributions', () => {
  it('publishes inventory when a tool is added without changing selection', async () => {
    const fixture = await setup(() => undefined);
    try {
      await fixture.host.select({});
      fixture.onApplied.mockClear();
      fixture.registerLateTool();
      await fixture.host.select({});
      expect(fixture.onApplied).toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
  it('reconciles tools when a restriction changes without a selection change', async () => {
    const apply = vi.fn();
    const fixture = await setup(apply);
    try {
      await fixture.host.select({});
      fixture.replaceRestriction([]);
      await fixture.host.select({});
      expect(apply.mock.calls.at(-1)?.[0]).toEqual([]);
      fixture.replaceRestriction(['test_tool']);
      await fixture.host.select({});
      expect(apply.mock.calls.at(-1)?.[0].map((tool: PoHeadlessTool) => tool.name)).toEqual(['test_tool']);
    } finally {
      await fixture.close();
    }
  });
  it('inherits changed defaults while preserving explicit session axes', async () => {
    const fixture = await setup(() => undefined);
    try {
      await fixture.host.select({});
      await fixture.host.inheritSelection({ profile: 'inherited', domains: ['default'] });
      expect(fixture.host.context.selection).toMatchObject({ profile: 'inherited', domains: ['default'] });
      await fixture.host.changeSelection({ axis: 'profile', profile: 'explicit' });
      await fixture.host.inheritSelection({ profile: 'new-default', domains: ['updated'] });
      expect(fixture.host.context.selection).toMatchObject({ profile: 'explicit', domains: ['updated'] });
      await fixture.host.changeSelection({ axis: 'domains', domains: [] });
      await fixture.host.inheritSelection({ profile: undefined, domains: ['another-default'] });
      expect(fixture.host.context.selection).toMatchObject({ profile: 'explicit', domains: [] });
    } finally {
      await fixture.close();
    }
  });

  it('resolves queued mode layers before activation and fails closed on invalid selections', async () => {
    let tools: readonly PoHeadlessTool[] = [];
    const resolveSelection = vi.fn(async (selection: PoHeadlessSelection) => {
      if (selection.preset === 'unknown') throw new Error('Unknown preset');
      return { ...selection, activeLayers: selection.preset === 'development' ? ['tools'] : [] };
    });
    const fixture = await setup(
      (next) => {
        tools = next;
      },
      {
        owners: [
          { preset: 'development', layer: 'tools' },
          { preset: 'review', layer: 'tools' },
        ],
        resolveSelection,
      },
    );
    try {
      await fixture.host.select({});
      expect(tools).toHaveLength(1);
      const mode = fixture.host.select({ preset: 'review' });
      const profile = fixture.host.select({ profile: 'reviewer', domains: ['quality'] });
      expect(fixture.host.status.ready).toBe(false);
      await Promise.all([mode, profile]);
      expect(tools).toEqual([]);
      expect(fixture.host.context.selection).toMatchObject({
        preset: 'review',
        activeLayers: [],
        profile: 'reviewer',
        domains: ['quality'],
      });
      expect(fixture.host.status.ready).toBe(true);
      await expect(fixture.host.select({ preset: 'unknown' })).rejects.toThrow('Unknown preset');
      expect(fixture.host.status.ready).toBe(false);
      expect(() => fixture.host.listCommands()).toThrow('blocked');
      await fixture.host.select({ preset: 'development' });
      expect(tools).toHaveLength(1);
      expect(fixture.host.context.selection).toMatchObject({ activeLayers: ['tools'], profile: 'reviewer' });
      expect(fixture.host.status.ready).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('retains default capabilities without named layers while enforcing mode ownership', async () => {
    let tools: readonly PoHeadlessTool[] = [];
    const fixture = await setup(
      (next) => {
        tools = next;
      },
      {
        owners: [{ preset: 'development', layer: 'default' }],
      },
    );
    try {
      await fixture.host.select({});
      expect(tools.map((tool) => tool.name)).toEqual(['test_tool']);
      await fixture.host.select({ activeLayers: [] });
      expect(tools.map((tool) => tool.name)).toEqual(['test_tool']);
      expect(fixture.start).toHaveBeenCalledTimes(1);
      expect(fixture.stop).not.toHaveBeenCalled();
      await fixture.host.select({ preset: 'review' });
      expect(tools).toEqual([]);
      expect(fixture.host.getContextInventory().sources).toEqual([]);
      expect(fixture.stop).toHaveBeenCalledTimes(1);
      await fixture.host.select({ preset: 'development' });
      expect(tools.map((tool) => tool.name)).toEqual(['test_tool']);
      expect(fixture.start).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.close();
    }
  });

  it('attributes contribution-level gates to the mode that controls them', async () => {
    const fixture = await setup(() => undefined, { gatedTool: true });
    try {
      const gated = fixture.host
        .getContextInventory()
        .sources.flatMap((source) => source.tools)
        .find((tool) => tool.name === 'gated_tool');
      expect(gated).toMatchObject({
        active: false,
        contextAttribution: { kind: 'mode', name: 'restricted' },
      });
    } finally {
      await fixture.close();
    }
  });

  // A name the server plugin surface declared and then gated out is still spoken for.
  // The merged surface uses this to stop a Pi extension tool of the same name
  // filling the slot the server plugin deliberately left empty.
  it('declares a gated tool name even while the gate keeps it unapplied', async () => {
    const applyTools = vi.fn();
    const fixture = await setup(applyTools, { gatedTool: true, required: false });
    try {
      await fixture.host.select({});
      const applied = (applyTools.mock.calls.at(-1)?.[0] ?? []) as readonly { name: string }[];
      expect(applied.map((tool) => tool.name)).toContain('test_tool');
      expect(applied.map((tool) => tool.name)).not.toContain('gated_tool');

      expect([...fixture.host.declaredToolNames]).toEqual(expect.arrayContaining(['test_tool', 'gated_tool']));

      // Owner eligibility stays the outer gate: a preset this candidate does
      // not own declares nothing at all.
      await fixture.host.select({ preset: 'review' });
      expect([...fixture.host.declaredToolNames]).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
  it('applies one profile axis change without rebuilding tools or activities', async () => {
    const applyTools = vi.fn();
    const fixture = await setup(applyTools);
    try {
      await fixture.host.select({});
      const toolApplications = applyTools.mock.calls.length;
      const activityStarts = fixture.start.mock.calls.length;
      await fixture.host.changeSelection({ axis: 'profile', profile: 'reviewer' });
      expect(fixture.host.context.selection.profile).toBe('reviewer');
      expect(applyTools).toHaveBeenCalledTimes(toolApplications);
      expect(fixture.start).toHaveBeenCalledTimes(activityStarts);
    } finally {
      await fixture.close();
    }
  });

  it('keeps dormant activity stopped and rejects stale disabled tool invocations', async () => {
    let tools: readonly PoHeadlessTool[] = [];
    const fixture = await setup((next) => {
      tools = next;
    });
    try {
      expect(fixture.start).not.toHaveBeenCalled();
      await fixture.host.select({});
      const active = tools[0]!;
      await active.execute('one', {}, undefined, undefined, fixture.host.context);
      expect(fixture.execute).toHaveBeenCalledTimes(1);
      await fixture.host.select({ activeLayers: [] });
      expect(tools).toEqual([]);
      expect(fixture.stop).toHaveBeenCalledOnce();
      await expect(active.execute('stale', {}, undefined, undefined, fixture.host.context)).rejects.toThrow(
        'no longer active',
      );
      await fixture.host.select({ activeLayers: ['tools'] });
      expect(fixture.start).toHaveBeenCalledTimes(2);
      expect(fixture.host.status.ready).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('blocks dispatch after failed application and retries the same selection', async () => {
    let fail = false;
    const fixture = await setup(() => {
      if (fail) throw new Error('sink unavailable');
    });
    const commandExecute = vi.fn();
    ownerView(fixture.host, candidate).service.registerCommand({
      name: 'anything',
      description: 'test command',
      execute: commandExecute,
    });
    try {
      await fixture.host.select({});
      fail = true;
      await expect(fixture.host.select({ domains: ['docs'] })).rejects.toThrow('sink unavailable');
      expect(fixture.host.status).toMatchObject({ ready: false, appliedRevision: 1, requestedRevision: 2 });
      await expect(fixture.host.dispatchCommand('anything', '')).rejects.toThrow(
        'Kernel slots failed to apply: tools: sink unavailable',
      );
      expect(commandExecute).not.toHaveBeenCalled();
      fail = false;
      await fixture.host.select({ domains: ['docs'] });
      expect(fixture.host.status).toMatchObject({ ready: true, appliedRevision: 3 });
      expect(fixture.host.context.selection.domains).toEqual(['docs']);
      await fixture.host.dispatchCommand('anything', '');
      expect(commandExecute).toHaveBeenCalledOnce();
    } finally {
      await fixture.close();
    }
  });

  it('does not gate on sources when a server plugin withdraws a contribution before the first selection', async () => {
    const onError = vi.fn();
    const hostScope = await PoServerScope.open('host');
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
    const root = await PoServerScope.open('session', hostScope);
    const host = new HeadlessHost(root, {
      candidates: [candidate],
      selection: initial,
      applyTools: () => undefined,
      applyResources: () => undefined,
      onError,
      context: (selection): PoHeadlessExecutionContext => ({
        cwd: '/test',
        repoRoot: '/test',
        sessionId: 'test',
        environment: {},
        selection,
        shutdown: vi.fn(),
        client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
        session: {
          history: () => [],
          messages: () => [],
          append: vi.fn(),
          replace: vi.fn(),
        } as never,
      }),
    });

    // Installing server plugins happens before the caller knows which packages installed.
    const service = ownerView(host, candidate).service;
    service.registerActivity({ name: 'watch', start: () => () => undefined }).dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onError).not.toHaveBeenCalled();

    host.setAvailableSources([candidate.packageName]);
    await host.select({});
    expect(host.status.ready).toBe(true);
    await host.close();
    await root.dispose();
  });

  it('rejects an unavailable required owner before advertising readiness', async () => {
    const fixture = await setup(() => undefined);
    try {
      fixture.host.setAvailableSources([]);
      await expect(fixture.host.select({})).rejects.toThrow('Required headless package');
      expect(fixture.host.status.ready).toBe(false);
      expect(fixture.start).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
  it('filters retained tools by host policy and mode restrictions', async () => {
    let tools: readonly PoHeadlessTool[] = [];
    const fixture = await setup(
      (next) => {
        tools = next;
      },
      { allowedTools: () => ['test_tool'] },
    );
    try {
      await fixture.host.select({});
      expect(tools.map((tool) => tool.name)).toEqual(['test_tool']);
      await fixture.host.select({ state: { mode: ['restricted'] } });
      expect(tools).toEqual([]);
    } finally {
      await fixture.close();
    }

    let policyTools: readonly PoHeadlessTool[] = [];
    const policyFixture = await setup(
      (next) => {
        policyTools = next;
      },
      { allowedTools: () => [] },
    );
    try {
      await policyFixture.host.select({});
      expect(policyTools).toEqual([]);
    } finally {
      await policyFixture.close();
    }
  });

  it('keeps optional activity ownership recoverable after a failed start', async () => {
    const options = { required: false, failActivity: true };
    const fixture = await setup(() => undefined, options);
    try {
      await fixture.host.select({});
      expect(fixture.host.status.ready).toBe(true);
      expect(fixture.start.mock.calls.length).toBeGreaterThan(0);
      expect(fixture.onError).toHaveBeenCalledWith(expect.any(Error), 'activity');
      const failedStartCount = fixture.start.mock.calls.length;
      options.failActivity = false;
      await fixture.host.select({ domains: ['docs'] });
      expect(fixture.host.status.ready).toBe(true);
      expect(fixture.start.mock.calls.length).toBeGreaterThan(failedStartCount);
    } finally {
      await fixture.close();
    }
  });

  it('rejects selections queued into teardown without reporting them as failures', async () => {
    const fixture = await setup(() => undefined);
    try {
      await fixture.host.select({});
      expect(fixture.onError).not.toHaveBeenCalled();
      const queued = fixture.host.select({ domains: ['docs'] }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await fixture.host.close();
      await expect(queued).resolves.toBeInstanceOf(Error);
      expect(fixture.onError).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
});
