import {
  PoHeadlessPromptAdmissionError,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessSelection,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PO_ASYNC_CONTEXT_CONTRACT, PoServerScope, type PoServerBundleEntry } from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import type { HeadlessHostOptions, ResolvedHeadlessResource } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService } from '@agimon-ai/po-mode';
import { registerServerModes } from '@agimon-ai/po-mode';
import type { PoHeadlessMode } from '@agimon-ai/po-mode';
import { createModeCatalogHost } from '@agimon-ai/po-mode/catalog';
import { Effect } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

const baseCandidate: PoServerBundleEntry = {
  packageName: '@test/base-plugin',
  entry: './base.ts',
  module: './base.mjs',
  scopes: ['session'],
  owners: [
    { preset: 'development', layer: 'default' },
    { preset: 'review', layer: 'default' },
  ],
  required: true,
};

const featureCandidate: PoServerBundleEntry = {
  packageName: '@test/feature-plugin',
  entry: './feature.ts',
  module: './feature.mjs',
  scopes: ['session'],
  owners: [{ preset: 'development', layer: 'feature' }],
  required: true,
};

const initialSelection: PoHeadlessSelection = {
  preset: 'development',
  activeLayers: ['feature'],
  domains: ['ops'],
  profile: 'reviewer',
  state: { mode: ['trace'] },
};

type Deferred = {
  promise: Promise<void>;
  resolve(): void;
};

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

interface FixtureOptions {
  applyTools?: (tools: readonly PoHeadlessTool[]) => void | Promise<void>;
  applyResources?: (resources: readonly ResolvedHeadlessResource[]) => void | Promise<void>;
  onApplied?: HeadlessHostOptions['onApplied'];
  featureHookGate?: { entered: () => void; release: Promise<void> };
  featureHookEvent?: 'before_agent_start' | 'context' | 'tool_call';
  featureToolGate?: { entered: () => void; release: Promise<void> };
  selectionRecovery?: boolean;
}

interface Fixture {
  readonly root: PoServerScope;
  readonly host: HeadlessHost;
  readonly catalog: ModeCatalogService;
  readonly tools: { current: readonly PoHeadlessTool[] };
  readonly resources: { current: readonly ResolvedHeadlessResource[] };
  readonly command: ReturnType<typeof vi.fn>;
  readonly featureCommand: ReturnType<typeof vi.fn>;
  readonly hook: ReturnType<typeof vi.fn>;
  readonly featureHook: ReturnType<typeof vi.fn>;
  readonly resourceRead: ReturnType<typeof vi.fn>;
  readonly featureResourceRead: ReturnType<typeof vi.fn>;
  readonly activityStart: ReturnType<typeof vi.fn>;
  readonly activityStop: ReturnType<typeof vi.fn>;
  readonly modeAction: ReturnType<typeof vi.fn>;
  readonly onError: ReturnType<typeof vi.fn>;
  close(): Promise<void>;
}

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
  const root = await PoServerScope.open('session', hostScope);
  const tools = { current: [] as readonly PoHeadlessTool[] };
  const resources = { current: [] as readonly ResolvedHeadlessResource[] };
  const command = vi.fn();
  const featureCommand = vi.fn();
  const hook = vi.fn((event: Readonly<Record<string, unknown>>) => ({
    systemPrompt: `${String(event.systemPrompt)}\nbase`,
  }));
  const featureHook = vi.fn(async (event: Readonly<Record<string, unknown>>) => {
    if (options.featureHookGate) {
      options.featureHookGate.entered();
      await options.featureHookGate.release;
    }
    return { systemPrompt: `${String(event.systemPrompt)}\nfeature` };
  });
  const resourceRead = vi.fn((context: PoHeadlessExecutionContext) => `base:${context.selection.profile}`);
  const featureResourceRead = vi.fn(
    (context: PoHeadlessExecutionContext) =>
      `feature:${context.selection.domains.join(',')}:${(context.selection.state?.['mode'] ?? []).join(',')}`,
  );
  const activityStop = vi.fn();
  const activityStart = vi.fn(() => activityStop);
  const modeAction = vi.fn(
    (actionId: string, _args: Record<string, unknown>, execution: { context: PoHeadlessExecutionContext }) => ({
      message: `${actionId}:${execution.context.selection.profile}`,
    }),
  );
  const onError = vi.fn();
  const context = (selection: PoHeadlessSelection): PoHeadlessExecutionContext => ({
    cwd: '/test',
    repoRoot: '/test',
    sessionId: 'headless-selection-lifecycle',
    environment: {},
    selection,
    client: { notify: vi.fn(), request: vi.fn(async () => undefined), setStatus: vi.fn() },
    session: {
      entries: () => [],
      entriesNewestFirst: async function* () {},
      appendCustomEntry: vi.fn(async () => undefined),
      prompt: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      compact: vi.fn(async () => undefined),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    shutdown: vi.fn(),
  });
  const defaultApplyTools = (next: readonly PoHeadlessTool[]): void => {
    tools.current = next;
  };
  const defaultApplyResources = (next: readonly ResolvedHeadlessResource[]): void => {
    resources.current = next;
  };
  const hostOptions: HeadlessHostOptions = {
    candidates: [baseCandidate, featureCandidate],
    selection: initialSelection,
    context,
    applyTools: options.applyTools ?? defaultApplyTools,
    applyResources: options.applyResources ?? defaultApplyResources,
    ...(options.onApplied === undefined ? {} : { onApplied: options.onApplied }),
    onError,
  };
  const host = new HeadlessHost(root, hostOptions);
  // Each package's view owns its registrations in the session scope, so disposing the scope withdraws them.
  const ownerView = (owner: PoServerBundleEntry) => host.forOwner(owner, (cleanup) => root.own(cleanup));

  const catalog = createModeCatalogHost({
    sessionKind: 'headless',
    runExit: Effect.runPromiseExit,
    context: { sessionManager: { getSessionId: () => host.context.sessionId } },
    async routeInvocation(_request, _source, invoke) {
      host.assertActive();
      return invoke();
    },
  });
  await root.bind(PO_MODE_CATALOG_CONTRACT, catalog);
  root.own(() => catalog.dispose());

  {
    const service = ownerView(baseCandidate);
    service.registerTool({
      name: 'base_tool',
      description: 'Always available',
      parameters: Type.Object({}),
      execute: async (_id, _parameters, _signal, _onUpdate, executionContext) => ({
        content: [{ type: 'text', text: `base:${executionContext.selection.profile}` }],
      }),
    });
    service.registerResource({ name: 'base_resource', kind: 'context', read: resourceRead });
    service.registerCommand({
      name: 'base_command',
      description: 'Base command',
      selectionRecovery: options.selectionRecovery,
      execute: command,
    });
    service.registerHook({ event: 'before_agent_start', handle: hook });
  }

  const featureMode: PoHeadlessMode = {
    descriptor: {
      source: featureCandidate.packageName,
      id: 'trace',
      label: 'Trace',
      description: 'Trace mode',
      order: 1,
      actions: [
        {
          id: 'inspect',
          label: 'Inspect',
          description: 'Inspect trace mode',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    },
    initialState: {
      activation: 'active',
      condition: 'ready',
      actions: [{ id: 'inspect', enabled: true }],
    },
    handleAction: modeAction,
  };
  {
    const service = ownerView(featureCandidate);
    root.own(registerServerModes(service, catalog, [featureMode], featureCandidate.packageName));
    service.registerTool({
      when: { domain: 'ops', state: { mode: 'trace' } },
      name: 'feature_tool',
      description: 'Feature tool',
      parameters: Type.Object({}),
      execute: async (_id, _parameters, _signal, _onUpdate, executionContext) => {
        if (options.featureToolGate) {
          options.featureToolGate.entered();
          await options.featureToolGate.release;
        }
        return { content: [{ type: 'text', text: `feature:${executionContext.selection.profile}` }] };
      },
    });
    service.registerResource({
      when: { domain: 'ops', state: { mode: 'trace' } },
      name: 'feature_resource',
      kind: 'skill',
      read: featureResourceRead,
    });
    service.registerCommand({
      when: { domain: 'ops', state: { mode: 'trace' } },
      name: 'feature_command',
      description: 'Feature command',
      execute: featureCommand,
    });
    service.registerHook({
      when: { domain: 'ops', state: { mode: 'trace' } },
      event: options.featureHookEvent ?? 'before_agent_start',
      handle: featureHook,
    } as Parameters<typeof service.registerHook>[0]);
    const activity: PoHeadlessActivity = {
      when: { domain: 'ops', state: { mode: 'trace' } },
      name: 'feature_activity',
      start: activityStart,
    };
    service.registerActivity(activity);
  }

  host.setAvailableSources([baseCandidate.packageName, featureCandidate.packageName]);
  return {
    root,
    catalog,
    host,
    tools,
    resources,
    command,
    featureCommand,
    hook,
    featureHook,
    resourceRead,
    featureResourceRead,
    activityStart,
    activityStop,
    modeAction,
    onError,
    close: async () => {
      await host.close();
      await root.dispose();
    },
  };
}

describe('HeadlessHost selection lifecycle (host-unit evidence)', () => {
  it('retains installed packages while applying combined preset, domain, profile, and mode selection', async () => {
    const fixture = await createFixture();
    try {
      await fixture.host.select({});
      expect(fixture.host.status).toMatchObject({ ready: true, requestedRevision: 1, appliedRevision: 1 });
      expect(fixture.tools.current.map((tool) => tool.name)).toEqual(['base_tool', 'feature_tool']);
      expect(fixture.resources.current.map((resource) => resource.name)).toEqual(['base_resource', 'feature_resource']);
      const inventory = fixture.host.getContextInventory();
      expect(inventory.attribution[featureCandidate.packageName]).toEqual({
        kind: 'preset',
        name: 'development',
        layer: 'feature',
      });
      expect(inventory.sources.find((source) => source.packageName === featureCandidate.packageName)?.tools).toEqual([
        expect.objectContaining({ name: 'feature_tool', active: true }),
      ]);
      expect(fixture.host.listCommands().map((entry) => entry.name)).toEqual(['base_command', 'feature_command']);

      const toolResult = await fixture.tools.current[1]!.execute(
        'feature-1',
        {},
        undefined,
        undefined,
        fixture.host.context,
      );
      expect(toolResult.content).toEqual([{ type: 'text', text: 'feature:reviewer' }]);
      await fixture.host.dispatchCommand('feature_command', 'run');
      expect(fixture.featureCommand).toHaveBeenCalledWith(
        'run',
        expect.objectContaining({ selection: initialSelection }),
      );
      expect(await fixture.host.readResources()).toEqual([
        { source: baseCandidate.packageName, name: 'base_resource', kind: 'context', text: 'base:reviewer' },
        { source: featureCandidate.packageName, name: 'feature_resource', kind: 'skill', text: 'feature:ops:trace' },
      ]);
      expect(fixture.resourceRead).toHaveBeenCalledWith(expect.objectContaining({ selection: initialSelection }));
      expect(fixture.featureResourceRead).toHaveBeenCalledWith(
        expect.objectContaining({ selection: initialSelection }),
      );
      await expect(fixture.host.dispatchHook('before_agent_start', { systemPrompt: 'start' })).resolves.toEqual([
        { systemPrompt: 'start\nbase' },
        { systemPrompt: 'start\nbase\nfeature' },
      ]);

      const mode = fixture.catalog.list()[0]!;
      await expect(
        fixture.catalog.invoke(
          {
            operationId: 'inspect-1',
            mode: {
              source: mode.descriptor.source,
              id: mode.descriptor.id,
              ownerGeneration: mode.ownerGeneration,
              registrationId: mode.registrationId,
            },
            actionId: 'inspect',
            arguments: {},
          },
          'test-client',
        ),
      ).resolves.toMatchObject({ message: 'inspect:reviewer' });
      expect(fixture.modeAction).toHaveBeenCalledWith(
        'inspect',
        {},
        expect.objectContaining({
          context: expect.objectContaining({ selection: initialSelection }),
          sessionKind: 'headless',
        }),
      );

      await fixture.host.select({ domains: [], state: {}, profile: 'operator' });
      expect(await fixture.host.readResources()).toEqual([
        { source: baseCandidate.packageName, name: 'base_resource', kind: 'context', text: 'base:operator' },
      ]);
      expect(fixture.tools.current.map((tool) => tool.name)).toEqual(['base_tool']);
      expect(fixture.resources.current.map((resource) => resource.name)).toEqual(['base_resource']);
      expect(
        fixture.host
          .getContextInventory()
          .sources.find((source) => source.packageName === featureCandidate.packageName)
          ?.tools.find((tool) => tool.name === 'feature_tool'),
      ).toMatchObject({ active: false });
      expect(fixture.host.listCommands().map((entry) => entry.name)).toEqual(['base_command']);
      await expect(fixture.host.dispatchHook('before_agent_start', { systemPrompt: 'disabled' })).resolves.toEqual([
        { systemPrompt: 'disabled\nbase' },
      ]);
      expect(fixture.activityStop).toHaveBeenCalledOnce();
      expect(fixture.catalog.list()).toHaveLength(1);

      await fixture.host.select({ preset: 'review', activeLayers: [], domains: [], state: {} });
      expect(fixture.tools.current.map((tool) => tool.name)).toEqual(['base_tool']);
      expect(fixture.catalog.list()).toHaveLength(1);
      await expect(
        fixture.catalog.invoke(
          {
            operationId: 'inspect-inactive',
            mode: {
              source: mode.descriptor.source,
              id: mode.descriptor.id,
              ownerGeneration: mode.ownerGeneration,
              registrationId: mode.registrationId,
            },
            actionId: 'inspect',
            arguments: {},
          },
          'test-client',
        ),
      ).rejects.toThrow("Contribution owner '@test/feature-plugin' is inactive");

      await fixture.host.select({
        preset: 'development',
        activeLayers: ['feature'],
        domains: ['ops'],
        state: { mode: ['trace'] },
        profile: 'reviewer',
      });
      expect(fixture.host.context.selection).toEqual(initialSelection);
      expect(fixture.tools.current.map((tool) => tool.name)).toEqual(['base_tool', 'feature_tool']);
      expect(fixture.resources.current.map((resource) => resource.name)).toEqual(['base_resource', 'feature_resource']);
      expect(fixture.activityStart).toHaveBeenCalledTimes(2);
      expect(fixture.catalog.list()[0]).toMatchObject({
        registrationId: mode.registrationId,
        ownerGeneration: mode.ownerGeneration,
      });
      await fixture.host.dispatchCommand('feature_command', 'retained');
      expect(fixture.featureCommand).toHaveBeenLastCalledWith(
        'retained',
        expect.objectContaining({ selection: initialSelection }),
      );
    } finally {
      await fixture.close();
    }
  });

  it('blocks dispatch while a selection is in flight and rejects stale tools after acknowledgment', async () => {
    const selectionGate = deferred();
    let blockSelection = false;
    let appliedTools: readonly PoHeadlessTool[] = [];
    const fixture = await createFixture({
      applyTools: async (tools) => {
        appliedTools = tools;
        if (blockSelection) await selectionGate.promise;
      },
    });
    try {
      await fixture.host.select({});
      const oldTool = appliedTools.find((tool) => tool.name === 'feature_tool')!;
      blockSelection = true;
      const selecting = fixture.host.select({ domains: [], state: {} });
      expect(fixture.host.status.ready).toBe(false);
      expect(() => fixture.host.listCommands()).toThrow('blocked');
      const pending = expect(
        oldTool.execute('in-flight', {}, undefined, undefined, fixture.host.context),
      ).rejects.toThrow("Tool 'feature_tool' is no longer active");
      selectionGate.resolve();
      await Promise.all([selecting, pending]);
      expect(fixture.host.status.ready).toBe(true);
      expect(appliedTools.map((tool) => tool.name)).toEqual(['base_tool']);
      await expect(oldTool.execute('stale', {}, undefined, undefined, fixture.host.context)).rejects.toThrow(
        "Tool 'feature_tool' is no longer active",
      );
      await expect(fixture.host.dispatchCommand('feature_command', '')).rejects.toThrow('inactive or unknown');
    } finally {
      selectionGate.resolve();
      await fixture.close();
    }
  });

  it('lets an already-started tool finish with its original context but rejects later stale calls', async () => {
    const entered = deferred();
    const release = deferred();
    const fixture = await createFixture({ featureToolGate: { entered: entered.resolve, release: release.promise } });
    try {
      await fixture.host.select({});
      const tool = fixture.tools.current.find(({ name }) => name === 'feature_tool')!;
      const running = tool.execute('started-before-selection', {}, undefined, undefined, fixture.host.context);
      await entered.promise;
      await fixture.host.select({
        preset: 'review',
        activeLayers: [],
        domains: [],
        state: {},
        profile: 'operator',
      });
      expect(fixture.host.status.ready).toBe(true);
      release.resolve();
      await expect(running).resolves.toMatchObject({ content: [{ type: 'text', text: 'feature:reviewer' }] });
      await expect(tool.execute('after-selection', {}, undefined, undefined, fixture.host.context)).rejects.toThrow(
        'no longer active',
      );
    } finally {
      release.resolve();
      await fixture.close();
    }
  });

  it.each(['before_agent_start', 'context', 'tool_call'] as const)(
    'rejects %s dispatch that completes after selection acknowledgment',
    async (event) => {
      const entered = deferred();
      const release = deferred();
      const fixture = await createFixture({
        featureHookEvent: event,
        featureHookGate: { entered: entered.resolve, release: release.promise },
      });
      try {
        await fixture.host.select({});
        const dispatch = fixture.host.dispatchHook(event, { systemPrompt: 'start', args: {} });
        await entered.promise;
        await fixture.host.select({ domains: [], state: {} });
        expect(fixture.host.status.ready).toBe(true);
        release.resolve();
        await expect(dispatch).rejects.toThrow('Selection changed while');
      } finally {
        release.resolve();
        await fixture.close();
      }
    },
  );

  it('recovers readiness after an application failure without losing retained state', async () => {
    let fail = false;
    const applyResources = vi.fn((_resources: readonly ResolvedHeadlessResource[]) => {
      if (fail) throw new Error('resource sink unavailable');
      return undefined;
    });
    const fixture = await createFixture({ applyResources });
    try {
      await fixture.host.select({});
      const previousContext = fixture.host.context;
      fail = true;
      await expect(fixture.host.select({ profile: 'failed' })).rejects.toThrow('resource sink unavailable');
      expect(fixture.host.status).toMatchObject({
        ready: false,
        appliedRevision: 1,
        requestedRevision: 2,
        error: 'Kernel slots failed to apply: resources: resource sink unavailable',
      });
      expect(() => fixture.host.listCommands()).toThrow('blocked');
      expect(fixture.host.context.selection).toEqual(previousContext.selection);

      fail = false;
      await fixture.host.select({ profile: 'recovered' });
      expect(fixture.host.status).toMatchObject({ ready: true, appliedRevision: 3, requestedRevision: 3 });
      expect(fixture.host.context.selection.profile).toBe('recovered');
      await fixture.host.dispatchCommand('feature_command', 'recovered');
      expect(fixture.featureCommand).toHaveBeenCalledWith(
        'recovered',
        expect.objectContaining({ selection: expect.objectContaining({ profile: 'recovered' }) }),
      );
    } finally {
      await fixture.close();
    }
  });

  it('keeps only recovery controls available after provider admission fails', async () => {
    const fixture = await createFixture({ selectionRecovery: true });
    fixture.host.subscribeSelection((selection) => {
      if (selection.profile === 'failed')
        throw new PoHeadlessPromptAdmissionError({ cause: new Error('provider unavailable') });
    });
    fixture.command.mockImplementation((profile: string) => fixture.host.changeSelection({ axis: 'profile', profile }));
    try {
      await fixture.host.select({});
      const tool = fixture.tools.current.find(({ name }) => name === 'base_tool')!;
      await expect(fixture.host.select({ profile: 'failed' })).rejects.toThrow('provider unavailable');
      expect(fixture.host.status.ready).toBe(false);
      expect(fixture.host.inspectCapabilities().ready).toBe(false);
      expect(fixture.host.listCommands()).toEqual([{ name: 'base_command', description: 'Base command' }]);
      await expect(fixture.host.dispatchCommand('feature_command', '')).rejects.toThrow('provider unavailable');
      await expect(fixture.host.dispatchCommand('unknown', '')).rejects.toThrow('provider unavailable');
      await expect(fixture.host.dispatchHook('before_agent_start', {})).rejects.toThrow('provider unavailable');
      await expect(tool.execute('blocked', {}, undefined, undefined, fixture.host.context)).rejects.toThrow(
        'provider unavailable',
      );
      expect(() => fixture.host.assertActive()).toThrow('blocked');
      await fixture.host.dispatchCommand('base_command', 'recovered');
      expect(fixture.host.status.ready).toBe(true);
      expect(fixture.host.context.selection.profile).toBe('recovered');
      await fixture.host.close();
      await expect(fixture.host.dispatchCommand('base_command', 'reviewer')).rejects.toThrow('blocked');
    } finally {
      await fixture.close();
    }
  });

  it('publishes a repaired same-profile selection once after successful admission', async () => {
    const onApplied = vi.fn();
    const fixture = await createFixture({ onApplied, selectionRecovery: true });
    let unavailable = true;
    fixture.host.subscribeSelection((selection) => {
      if (selection.profile === 'failed' && unavailable)
        throw new PoHeadlessPromptAdmissionError({ cause: new Error('provider unavailable') });
    });
    fixture.command.mockImplementation((profile: string) => fixture.host.changeSelection({ axis: 'profile', profile }));
    try {
      await fixture.host.select({});
      await expect(fixture.host.select({ profile: 'failed' })).rejects.toThrow('provider unavailable');
      expect(onApplied).toHaveBeenCalledOnce();
      unavailable = false;
      await fixture.host.dispatchCommand('base_command', 'failed');
      expect(onApplied).toHaveBeenCalledTimes(2);
      expect(onApplied).toHaveBeenLastCalledWith(expect.objectContaining({ profile: 'failed' }), 3);
      await fixture.host.select({});
      expect(onApplied).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.close();
    }
  });

  it('blocks recovery during a new transition and excludes withdrawn owners', async () => {
    const gate = deferred();
    const entered = deferred();
    let waiting = false;
    const fixture = await createFixture({
      selectionRecovery: true,
      applyResources: () => {
        if (!waiting) return;
        entered.resolve();
        return gate.promise;
      },
    });
    fixture.host.subscribeSelection((selection) => {
      if (selection.profile === 'failed')
        throw new PoHeadlessPromptAdmissionError({ cause: new Error('provider unavailable') });
    });
    try {
      await fixture.host.select({});
      await expect(fixture.host.select({ profile: 'failed' })).rejects.toThrow('provider unavailable');
      fixture.host.setAvailableSources([featureCandidate.packageName]);
      expect(fixture.host.listCommands()).toEqual([]);
      await expect(fixture.host.dispatchCommand('base_command', 'reviewer')).rejects.toThrow('inactive or unknown');
      fixture.host.setAvailableSources([baseCandidate.packageName, featureCandidate.packageName]);
      waiting = true;
      const transition = fixture.host.select({ profile: 'reviewer' });
      expect(() => fixture.host.listCommands()).toThrow('blocked');
      const command = fixture.host.dispatchCommand('base_command', 'reviewer');
      await entered.promise;
      expect(fixture.command).not.toHaveBeenCalled();
      gate.resolve();
      await Promise.all([transition, command]);
      expect(fixture.host.status.ready).toBe(true);
      expect(fixture.command).toHaveBeenCalledExactlyOnceWith(
        'reviewer',
        expect.objectContaining({ selection: expect.objectContaining({ profile: 'reviewer' }) }),
      );
    } finally {
      gate.resolve();
      await fixture.close();
    }
  });

  it.each(['resources', 'publication'] as const)('does not allow recovery controls after %s failure', async (stage) => {
    let fail = false;
    const reject = () => {
      if (fail) throw new PoHeadlessPromptAdmissionError({ cause: new Error('application failed') });
    };
    const fixture = await createFixture({
      selectionRecovery: true,
      ...(stage === 'resources' ? { applyResources: reject } : { onApplied: reject }),
    });
    try {
      await fixture.host.select({});
      fail = true;
      await expect(fixture.host.select({ profile: 'failed' })).rejects.toThrow('application failed');
      expect(() => fixture.host.listCommands()).toThrow('blocked');
      await expect(fixture.host.dispatchCommand('base_command', 'reviewer')).rejects.toThrow('application failed');
      expect(fixture.command).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it('does not republish unchanged composition during turn admission', async () => {
    const onApplied = vi.fn();
    const fixture = await createFixture({ onApplied });
    try {
      await fixture.host.select({});
      expect(onApplied).toHaveBeenCalledOnce();
      await fixture.host.select({});
      expect(onApplied).toHaveBeenCalledOnce();
    } finally {
      await fixture.close();
    }
  });

  it('disposes retained activities and catalog ownership during session scope shutdown', async () => {
    const fixture = await createFixture();
    await fixture.host.select({});
    expect(fixture.activityStart).toHaveBeenCalledOnce();
    await fixture.root.dispose();
    expect(fixture.activityStop).toHaveBeenCalledOnce();
    expect(fixture.host.status.ready).toBe(false);
    expect(fixture.catalog.list()).toEqual([]);
    await fixture.host.close();
    expect(fixture.activityStop).toHaveBeenCalledOnce();
  });
});

describe('HeadlessHost dynamic selection hook ordering invariants', () => {
  async function createOrderingFixture(options?: {
    registerOrder?: 'base-first' | 'feature-first';
    featureNormalGate?: { entered: () => void; release: Promise<void> };
  }) {
    const hostScope = await PoServerScope.open('host');
    await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
    const root = await PoServerScope.open('session', hostScope);
    const calls: string[] = [];
    const optionalFeatureCandidate: PoServerBundleEntry = { ...featureCandidate, required: false };
    const candidates =
      options?.registerOrder === 'feature-first'
        ? [optionalFeatureCandidate, baseCandidate]
        : [baseCandidate, optionalFeatureCandidate];
    const host = new HeadlessHost(root, {
      candidates,
      selection: initialSelection,
      context: (selection) => ({
        cwd: '/test',
        repoRoot: '/test',
        sessionId: 'headless-selection-ordering',
        environment: {},
        selection,
        client: { notify: vi.fn(), request: vi.fn(async () => undefined), setStatus: vi.fn() },
        session: {
          entries: () => [],
          entriesNewestFirst: async function* () {},
          appendCustomEntry: vi.fn(async () => undefined),
          prompt: vi.fn(async () => undefined),
          abort: vi.fn(async () => undefined),
          compact: vi.fn(async () => undefined),
          activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
        },
        shutdown: vi.fn(),
      }),
      applyTools: () => undefined,
      applyResources: () => undefined,
      onError: vi.fn(),
    });
    const ownerView = (owner: PoServerBundleEntry) => host.forOwner(owner, (cleanup) => root.own(cleanup));

    const registerBase = () => {
      const service = ownerView(baseCandidate);
      service.registerHook({
        event: 'agent_settled',
        name: 'base-finalize',
        stage: 'finalize',
        after: ['feature-finalize'],
        handle: () => {
          calls.push('base-finalize');
        },
      });
      service.registerHook({
        event: 'agent_settled',
        name: 'base-normal-consumer',
        stage: 'normal',
        after: ['feature-normal-producer'],
        handle: () => {
          calls.push('base-normal-consumer');
        },
      });
      service.registerHook({
        event: 'agent_settled',
        name: 'base-settle',
        stage: 'settle',
        handle: () => {
          calls.push('base-settle');
        },
      });
      service.registerHook({
        event: 'agent_settled',
        name: 'base-guard',
        stage: 'guard',
        handle: () => {
          calls.push('base-guard');
        },
      });
    };

    const registerFeature = () => {
      const service = ownerView(optionalFeatureCandidate);
      service.registerHook({
        when: { domain: 'ops', state: { mode: 'trace' } },
        event: 'agent_settled',
        name: 'feature-finalize',
        stage: 'finalize',
        handle: () => {
          calls.push('feature-finalize');
        },
      });
      service.registerHook({
        when: { domain: 'ops', state: { mode: 'trace' } },
        event: 'agent_settled',
        name: 'feature-normal-producer',
        stage: 'normal',
        handle: async () => {
          calls.push('feature-normal-producer');
          if (options?.featureNormalGate) {
            options.featureNormalGate.entered();
            await options.featureNormalGate.release;
          }
        },
      });
      service.registerHook({
        when: { domain: 'ops', state: { mode: 'trace' } },
        event: 'agent_settled',
        name: 'feature-prepare',
        stage: 'prepare',
        handle: () => {
          calls.push('feature-prepare');
        },
      });
    };

    if (options?.registerOrder === 'feature-first') {
      registerFeature();
      registerBase();
    } else {
      registerBase();
      registerFeature();
    }

    host.setAvailableSources(candidates.map((candidate) => candidate.packageName));
    return {
      host,
      calls,
      close: async () => {
        await host.close();
        await root.dispose();
      },
    };
  }

  const fullExpectedOrder = [
    'base-guard',
    'feature-prepare',
    'feature-normal-producer',
    'base-normal-consumer',
    'base-settle',
    'feature-finalize',
    'base-finalize',
  ];

  const baseOnlyExpectedOrder = ['base-guard', 'base-normal-consumer', 'base-settle', 'base-finalize'];

  it('preserves stage and named-edge order across optional hook absence and re-enable reload', async () => {
    const fixture = await createOrderingFixture();
    try {
      await fixture.host.select({});
      await fixture.host.dispatchHook('agent_settled', {});
      expect(fixture.calls).toEqual(fullExpectedOrder);

      const initialSnapshot = fixture.host.inspectLifecycle();
      expect(initialSnapshot.ready).toBe(true);
      expect(initialSnapshot.hooks.map((hook) => [hook.name, hook.order, hook.ordering?.stage])).toEqual([
        ['base-guard', 0, 'guard'],
        ['feature-prepare', 1, 'prepare'],
        ['feature-normal-producer', 2, 'normal'],
        ['base-normal-consumer', 3, 'normal'],
        ['base-settle', 4, 'settle'],
        ['feature-finalize', 5, 'finalize'],
        ['base-finalize', 6, 'finalize'],
      ]);
      // Mutating detached snapshot ordering metadata must not affect future snapshots or dispatches.
      (initialSnapshot.hooks.find((hook) => hook.name === 'base-normal-consumer')!.ordering!.after as string[]).push(
        'mutated-target',
      );
      expect(
        fixture.host.inspectLifecycle().hooks.find((hook) => hook.name === 'base-normal-consumer')?.ordering?.after,
      ).toEqual(['feature-normal-producer']);

      // Disable optional feature hooks: soft edges to absent targets must be ignored cleanly.
      fixture.calls.length = 0;
      await fixture.host.select({ domains: [], state: {} });
      await fixture.host.dispatchHook('agent_settled', {});
      expect(fixture.calls).toEqual(baseOnlyExpectedOrder);

      const reducedSnapshot = fixture.host.inspectLifecycle();
      expect(reducedSnapshot.revision).toBe(2);
      expect(reducedSnapshot.hooks.map((hook) => [hook.name, hook.order, hook.ordering?.stage])).toEqual([
        ['base-guard', 0, 'guard'],
        ['base-normal-consumer', 1, 'normal'],
        ['base-settle', 2, 'settle'],
        ['base-finalize', 3, 'finalize'],
      ]);

      // Re-enable optional feature hooks: reload must restore the full invariant order.
      fixture.calls.length = 0;
      await fixture.host.select({ domains: ['ops'], state: { mode: ['trace'] } });
      await fixture.host.dispatchHook('agent_settled', {});
      expect(fixture.calls).toEqual(fullExpectedOrder);

      const reloadedSnapshot = fixture.host.inspectLifecycle();
      expect(reloadedSnapshot.revision).toBe(3);
      expect(reloadedSnapshot.hooks.map((hook) => hook.name)).toEqual(fullExpectedOrder);
    } finally {
      await fixture.close();
    }
  });

  it('produces identical ordering invariants regardless of package registration order or source reload', async () => {
    const baseFirst = await createOrderingFixture({ registerOrder: 'base-first' });
    const featureFirst = await createOrderingFixture({ registerOrder: 'feature-first' });
    try {
      await baseFirst.host.select({});
      await featureFirst.host.select({});

      await baseFirst.host.dispatchHook('agent_settled', {});
      await featureFirst.host.dispatchHook('agent_settled', {});
      expect(baseFirst.calls).toEqual(fullExpectedOrder);
      expect(featureFirst.calls).toEqual(fullExpectedOrder);

      // Deactivate and re-activate the optional layer dynamically; ordering must match after reload.
      featureFirst.calls.length = 0;
      await featureFirst.host.select({ activeLayers: [] });
      await featureFirst.host.dispatchHook('agent_settled', {});
      expect(featureFirst.calls).toEqual(baseOnlyExpectedOrder);

      featureFirst.calls.length = 0;
      await featureFirst.host.select({ activeLayers: ['feature'] });
      await featureFirst.host.dispatchHook('agent_settled', {});
      expect(featureFirst.calls).toEqual(fullExpectedOrder);
    } finally {
      await baseFirst.close();
      await featureFirst.close();
    }
  });

  it('keeps newly planned ordering intact when an earlier dispatch is interrupted by selection change', async () => {
    const entered = deferred();
    const release = deferred();
    const fixture = await createOrderingFixture({
      featureNormalGate: { entered: entered.resolve, release: release.promise },
    });
    try {
      await fixture.host.select({});
      const inFlight = fixture.host.dispatchHook('agent_settled', {});
      await entered.promise;

      await fixture.host.select({ domains: [], state: {} });
      release.resolve();
      await inFlight;
      // Withdrawn feature hooks queued after the selection change must not run.
      expect(fixture.calls).not.toContain('feature-finalize');

      fixture.calls.length = 0;
      await fixture.host.dispatchHook('agent_settled', {});
      expect(fixture.calls).toEqual(baseOnlyExpectedOrder);
    } finally {
      release.resolve();
      await fixture.close();
    }
  });
});
