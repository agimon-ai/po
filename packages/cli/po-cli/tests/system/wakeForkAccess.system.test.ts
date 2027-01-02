import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoIsolateRequest, PoIsolateResult, PoIsolateService } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

async function loadModule<T>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, relPath)).href)) as T;
}

type WakeInspectionFn = (options?: {
  includeIntelligence?: boolean;
  verifyBeforeTool?: () => boolean | Promise<boolean>;
}) => {
  discoverForkReads: 'standard' | 'steering';
  beforeTool: (
    event: { toolCallId: string; toolName: string; args: Record<string, unknown> },
    ctx: unknown,
  ) => Promise<{ block?: { reason: string } }> | { block?: { reason: string } };
};

type ForkReadonlyToolsFn = (
  shared: unknown,
  requested?: Readonly<Record<string, readonly string[]>>,
  discoverForkReads?: 'standard' | 'steering',
) => Array<{
  name: string;
  effect?: string;
  execute: (...args: unknown[]) => Promise<unknown>;
}>;

type ChildCodeBinding = {
  forkReadonly?: boolean;
  allowedMembers?: Readonly<Record<string, readonly string[]>>;
  restrictedTools?: readonly string[];
  childAllows?: (name: string) => boolean;
  childAllowsEffect?: (effect: string) => boolean;
  childAllowsMember?: (full: string) => boolean;
};

type LooseFn = (...args: unknown[]) => Promise<unknown>;
type LooseNamespace = Readonly<Record<string, LooseFn>>;
type Script = (globals: Readonly<Record<string, LooseNamespace>>, request: PoIsolateRequest) => unknown;

function fakeIsolate(scripts: Record<string, Script>, liveObjects = false): PoIsolateService {
  return {
    abiVersion: 1,
    liveObjects,
    async run(request): Promise<PoIsolateResult> {
      try {
        const script = scripts[request.source];
        if (!script) {
          throw new Error(`Unknown script source: ${request.source}`);
        }
        return {
          ok: true,
          value: await script(request.globals as unknown as Readonly<Record<string, LooseNamespace>>, request),
        };
      } catch (error) {
        const err = error as Error;
        return { ok: false, error: { kind: 'error', name: err.name, message: err.message } };
      }
    },
  };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? '').join('\n');
}

async function createWave2Harness(options?: {
  includeIntelligence?: boolean;
  verifyBeforeTool?: () => boolean | Promise<boolean>;
}) {
  const [
    { wakeInspection },
    { PO_CODEMODE_CATALOG_CONTRACT },
    { forkReadonlyTools },
    { createCodemodeRegistry },
    { memberAllowed },
    { createCodemodeTools },
    { createNetworkNamespace },
    { createGoalInspectionNamespace },
    { createWorktreeNamespace },
    { createLogsinkNamespace },
    { createSpaceNamespace },
  ] = await Promise.all([
    loadModule<{ wakeInspection: WakeInspectionFn }>(
      'packages/foundations/po-wake/src/services/wakeInspection/index.ts',
    ),
    loadModule<{ PO_CODEMODE_CATALOG_CONTRACT: unknown }>('packages/core/po-core/src/schemas/codemode.ts'),
    loadModule<{ forkReadonlyTools: ForkReadonlyToolsFn }>(
      'packages/core/po-core/src/systems/main/adapters/headlessForkTools.ts',
    ),
    loadModule<{
      createCodemodeRegistry: (options: { boundedAvailable: () => boolean }) => {
        register: (source: string, namespace: PoCodemodeNamespace) => { dispose(): void };
        list: () => PoCodemodeNamespace[];
      };
    }>('packages/foundations/po-codemode/src/services/codemodeRegistry/index.ts'),
    loadModule<{
      memberAllowed: (
        registry: unknown,
        namespace: PoCodemodeNamespace,
        memberPath: string,
        execution: PoHeadlessExecutionContext,
      ) => boolean;
    }>('packages/foundations/po-codemode/src/services/codemodeSurface/index.ts'),
    loadModule<{
      createCodemodeTools: (options: {
        registry: unknown;
        isolate: () => PoIsolateService;
        restrictedIsolate: () => PoIsolateService;
      }) => {
        exec: {
          execute: (
            id: string,
            args: { code: string },
            signal: AbortSignal | undefined,
            onUpdate: unknown,
            execution: PoHeadlessExecutionContext,
          ) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
        };
      };
    }>('packages/foundations/po-codemode/src/services/codemodeTools/index.ts'),
    loadModule<{ createNetworkNamespace: (args: Record<string, unknown>) => PoCodemodeNamespace }>(
      'packages/foundations/po-network/src/services/networkNamespace/index.ts',
    ),
    loadModule<{ createGoalInspectionNamespace: (args: Record<string, unknown>) => PoCodemodeNamespace }>(
      'packages/modes/po-goal/src/services/goalInspection/index.ts',
    ),
    loadModule<{ createWorktreeNamespace: (args: Record<string, unknown>) => PoCodemodeNamespace }>(
      'layers/dev/po-git/src/services/worktreeNamespace/index.ts',
    ),
    loadModule<{ createLogsinkNamespace: (args: Record<string, unknown>) => PoCodemodeNamespace }>(
      'packages/default/po-log/src/services/logsinkNamespace/index.ts',
    ),
    loadModule<{ createSpaceNamespace: (args: Record<string, unknown>) => PoCodemodeNamespace }>(
      'packages/default/po-space/src/services/spaceNamespace/index.ts',
    ),
  ]);

  const wake = wakeInspection(options);
  const state = {
    networkAvailable: true,
    goalLive: true,
    worktreeAvailable: true,
    spaceAvailable: true,
  };

  const networkMutations = {
    send: vi.fn(async () => ({ to: 'peer' })),
    ask: vi.fn(async () => ({ requestId: 'r-ask' })),
    reply: vi.fn(async () => ({ requestId: 'r-reply' })),
    log: vi.fn(async () => ({ to: [], queued: false })),
    markRead: vi.fn(async () => ({ marked: 1 })),
  };

  const objectiveWindowSource = {
    projectedAt: '2026-12-21T10:00:00.000Z',
    selectionKey: 'sel-wave2',
    profileName: 'org:eng',
    objectives: [
      {
        identityKind: 'profile-objective' as const,
        objectiveId: 'obj-wave2',
        definitionToken: 'def-wave2',
        windowId: 'win-wave2',
        measure: 'verified_checks',
        unit: 'checks',
        window: {
          start: 1000,
          end: 9000,
          startAt: '1970-01-01T00:00:01.000Z',
          endAt: '1970-01-01T00:00:09.000Z',
        },
        actual: 2,
        target: 4,
        remaining: 2,
        met: false,
        gap: '2 remaining',
        state: 'open' as const,
        receiptFreshness: 'fresh' as const,
        explicitTaskLinks: [],
        waitingObjectiveWindow: false,
        alreadyHandled: false,
      },
    ],
    orgChart: { identityKind: 'org-chart' as const, seats: [{ id: 'secret-seat' }] },
  };

  const networkNs = createNetworkNamespace({
    sessionId: 'session-wave2',
    assertAvailable: () => {
      if (!state.networkAvailable) throw new Error('network revoked');
    },
    readObjectiveWindows: vi.fn(async () => objectiveWindowSource),
    operations: {
      list: vi.fn(async () => [{ name: 'peer-a', sessionId: 's-peer-a' }]),
      pending: vi.fn(async () => [{ requestId: 'req-1', from: 'peer-a' }]),
      receipt: vi.fn(async () => ({ deliveryId: 'd-1', kind: 'message', state: 'queued' })),
      communications: vi.fn(async () => []),
      logbook: vi.fn(async () => ({ entries: [], total: 0 })),
      ...networkMutations,
    },
  });

  const goalSnapshotSource = {
    present: true as const,
    goal: {
      goalId: 'goal-wave2',
      status: 'active' as const,
      objective: 'Verify Wave 2 fork intersection',
      revision: 1,
      updatedAt: '2026-12-21T10:00:00.000Z',
      iteration: 1,
      automaticModelTurns: 1,
      budget: { tokensUsed: 100, tokenBudget: 1000, timeUsedSeconds: 10 },
      criteriaTotal: 1,
      unmetCriteria: [{ id: 'c1', text: 'Fork intersection checked' }],
      criteriaVerification: 'unverified' as const,
      continuation: {
        active: false,
        idleConsumed: false,
        pendingCheck: false,
        completionInProgress: false,
        completionDeferred: false,
      },
    },
  };

  const goalNs = createGoalInspectionNamespace({
    sessionId: 'session-wave2',
    isLive: () => state.goalLive,
    inspect: () => goalSnapshotSource,
  });

  const worktreeMutations = {
    spawn: vi.fn(async () => ({ id: 'wt-new' })),
    close: vi.fn(async () => ({ id: 'wt-1' })),
    merge: vi.fn(async () => ({ id: 'wt-1' })),
    prune: vi.fn(async () => ({
      remove: [],
      forget: [],
      keptDirty: [],
      keptUnknown: [],
      untracked: [],
      keptBranches: [],
    })),
    send: vi.fn(async () => undefined),
    expand: vi.fn(async () => ({ id: 'wt-1' })),
    reapply: vi.fn(async () => ({ id: 'wt-1' })),
  };

  const worktreeNs = createWorktreeNamespace({
    execution: { cwd: '/repo', sessionId: 'session-wave2' },
    assertAvailable: () => {
      if (!state.worktreeAvailable) throw new Error('worktrees revoked');
    },
    operations: {
      profiles: vi.fn(async () => ({ sparseProfiles: ['dev'], defaultSparseProfile: 'dev' })),
      list: vi.fn(async () => [
        {
          version: 1,
          id: 'wt-1',
          branch: 'feat/wave2',
          baseRef: 'origin/main',
          path: '/tmp/wt-1',
          repositoryRoot: '/repo',
          sessionId: 'child-wt-1',
          parentSessionId: 'session-wave2',
          status: 'running',
          createdAt: '2026-12-21T00:00:00.000Z',
        },
      ]),
      status: vi.fn(async () => ({ record: { id: 'wt-1' }, dirtyFiles: ['a.ts'] })),
      messages: vi.fn(async () => []),
      ...worktreeMutations,
    },
  });

  const logsinkRead = vi.fn(async () => ({ items: [{ id: 'raw-issue' }] }));
  const logsinkLinkedIssueSummary = vi.fn(async () => ({
    scope: { kind: 'session', sessionId: 'session-wave2' },
    window: { from: '2026-12-21T09:00:00.000Z', to: '2026-12-21T10:00:00.000Z' },
    issues: [{ category: 'timeout', count: 2, recurring: true, recovered: false }],
  }));

  const logsinkNs = createLogsinkNamespace({
    sessionId: 'session-wave2',
    read: logsinkRead,
    linkedIssueSummary: logsinkLinkedIssueSummary,
  });

  const spaceArtifacts = vi.fn(async () => ({
    status: 'ok' as const,
    items: [
      {
        spaceId: 'space-1',
        path: 'specs/plan.md',
        partitionKind: 'root' as const,
        linkKind: 'task' as const,
        linkId: 'task-98',
        status: 'ready' as const,
        reviewReadiness: 'review-ready' as const,
      },
    ],
  }));

  const spaceNs = createSpaceNamespace({
    isActive: () => state.spaceAvailable,
    readArtifacts: spaceArtifacts,
  });

  // The session root reports this from the bounded isolate it observes.
  const registry = createCodemodeRegistry({ boundedAvailable: () => true });
  const fileReads = ['read', 'grep', 'find', 'ls'];
  registry.register('@agimon-ai/po-codemode', {
    name: 'files',
    summary: 'Native file reads',
    portable: true,
    childTools: fileReads,
    declarations: fileReads.map((name) => `function ${name}(): Promise<string>;`).join('\n'),
    access: {
      caller: 'any',
      childScope: 'honors-run-child',
      members: Object.fromEntries(fileReads.map((name) => [name, { effect: 'read', forkReadonly: true } as const])),
    },
    bind: () => Object.fromEntries(fileReads.map((name) => [name, async () => name])),
  });
  registry.register('test-projection', {
    name: 'projection',
    summary: 'A newly registered read projection',
    portable: true,
    declarations: 'function snapshot(): Promise<string>;\nfunction evidence(): Promise<string>;',
    access: {
      childScope: 'session-only',
      members: {
        snapshot: { effect: 'read', forkReadonly: true },
        evidence: { effect: 'read', forkReadonly: 'steering' },
      },
    },
    bind: () => ({ snapshot: async () => 'snapshot', evidence: async () => 'evidence' }),
  });
  registry.register('@agimon-ai/po-network', networkNs);
  registry.register('@agimon-ai/po-goal', goalNs);
  registry.register('@agimon-ai/po-git', worktreeNs);
  registry.register('@agimon-ai/po-log', logsinkNs);
  registry.register('@agimon-ai/po-space', spaceNs);

  let binding: ChildCodeBinding | undefined;
  const borrowExecute = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const shared = {
    disposed: false,
    headlessReady: true,
    toolSurfaceReady: true,
    options: { cwd: '/repo', environment: {}, childCodeMode: false },
    headlessHost: {
      status: { ready: true },
      ownsCodeTool: () => true,
      allowsEffect: () => true,
      allowsToolCapability: () => true,
    },
    appliedChildTools: ['read', 'grep', 'find', 'ls', 'exec', 'discover'],
    mcpServiceRoot: {
      resolve: (key: unknown) => (key === PO_CODEMODE_CATALOG_CONTRACT ? registry : { liveObjects: false }),
    },
    bindChildTools: (_names: string[], grant: ChildCodeBinding) => {
      binding = grant;
      return ['read', 'grep', 'find', 'ls', 'exec', 'discover', 'write', 'edit', 'bash'].map((name) => ({
        name,
        effect: name === 'write' || name === 'edit' || name === 'bash' ? 'write' : 'read',
        execute: borrowExecute,
      }));
    },
  };

  const tools = forkReadonlyTools(shared, undefined, wake.discoverForkReads);
  if (!binding) {
    throw new Error('Expected forkReadonlyTools to bind child grant.');
  }

  const execution = {
    sessionId: 'session-wave2',
    cwd: '/repo',
    repoRoot: '/repo',
    environment: {},
    caller: 'child',
    restrictedTools: binding.restrictedTools,
    forkReadonly: binding.forkReadonly,
    allowedMembers: binding.allowedMembers,
    childAllows: binding.childAllows,
    childAllowsEffect: binding.childAllowsEffect,
    childAllowsMember: binding.childAllowsMember,
  } as unknown as PoHeadlessExecutionContext;

  const findNs = (name: string) => {
    const found = registry.list().find((ns) => ns.name === name);
    if (!found) throw new Error(`Namespace not registered: ${name}`);
    return found;
  };

  return {
    wake,
    state,
    shared,
    tools,
    binding,
    borrowExecute,
    execution,
    registry,
    memberAllowed,
    createCodemodeTools,
    findNs,
    networkMutations,
    worktreeMutations,
    logsinkRead,
    logsinkLinkedIssueSummary,
    spaceArtifacts,
    objectiveWindowSource,
    goalSnapshotSource,
  };
}

describe('wave 2 real codemode fork access with wake discovery', () => {
  it.each([false, true])('discovers new reads and isolates steering (opt-in: %s)', async (includeIntelligence) => {
    const h = await createWave2Harness({ includeIntelligence });
    const projection = h.findNs('projection');
    expect(h.memberAllowed(h.registry, projection, 'snapshot', h.execution)).toBe(true);
    expect(h.memberAllowed(h.registry, projection, 'evidence', h.execution)).toBe(includeIntelligence);

    h.registry.register('test-projection', { ...projection });
    expect(h.binding.childAllowsMember?.('projection.snapshot')).toBe(false);
  });

  it('allows only opted-in read members across network, goalInspection, worktrees, and logsink while denying mutations and space', async () => {
    const h = await createWave2Harness({ includeIntelligence: true });

    expect(h.binding.forkReadonly).toBe(true);
    expect(h.tools.map((t) => t.name)).toEqual(['read', 'grep', 'find', 'ls', 'exec', 'discover']);

    expect(h.binding.allowedMembers?.space).toBeUndefined();
    expect(h.binding.childAllowsMember?.('space.artifacts')).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('space'), 'artifacts', h.execution)).toBe(false);

    // Verify allowed reads via memberAllowed.
    const allowedChecks: Array<[string, string]> = [
      ['network', 'list'],
      ['network', 'pending'],
      ['network', 'receipt'],
      ['network', 'communications'],
      ['network', 'logbook'],
      ['goalInspection', 'inspect'],
      ['worktrees', 'inspect'],
      ['logsink', 'linkedIssueSummary'],
    ];
    for (const [nsName, member] of allowedChecks) {
      expect(
        h.memberAllowed(h.registry, h.findNs(nsName), member, h.execution),
        `Expected ${nsName}.${member} to be allowed`,
      ).toBe(true);
    }

    // Verify mutations, unmarked reads, and space are denied via memberAllowed.
    const deniedChecks: Array<[string, string]> = [
      ['network', 'send'],
      ['network', 'ask'],
      ['network', 'reply'],
      ['network', 'log'],
      ['network', 'markRead'],
      ['goalInspection', 'resume'],
      ['goalInspection', 'complete'],
      ['goalInspection', 'block'],
      ['goalInspection', 'admin'],
      ['worktrees', 'spawn'],
      ['worktrees', 'close'],
      ['worktrees', 'merge'],
      ['worktrees', 'prune'],
      ['worktrees', 'send'],
      ['worktrees', 'list'],
      ['worktrees', 'status'],
      ['worktrees', 'profiles'],
      ['worktrees', 'messages'],
      ['logsink', 'issues'],
      ['logsink', 'metrics'],
      ['logsink', 'traces'],
      ['logsink', 'search'],
      ['space', 'artifacts'],
    ];
    for (const [nsName, member] of deniedChecks) {
      expect(
        h.memberAllowed(h.registry, h.findNs(nsName), member, h.execution),
        `Expected ${nsName}.${member} to be denied`,
      ).toBe(false);
    }

    // Execute real codemode exec tool with restrictedIsolate.
    const restricted = fakeIsolate({
      verify: async (globals) => {
        const netList = await globals.network.list();
        const netPending = await globals.network.pending();
        const netReceipt = await globals.network.receipt({ deliveryId: 'd-1' });
        const netComms = await globals.network.communications();
        const netLogbook = await globals.network.logbook();
        const goal = await globals.goalInspection.inspect();
        const worktree = await globals.worktrees.inspect();
        const logs = await globals.logsink.linkedIssueSummary({ scope: 'session', limit: 5 });

        return {
          netList,
          netPending,
          netReceipt,
          netComms,
          netLogbook,
          goal,
          worktree,
          logs,
          omitted: {
            networkSend: 'send' in globals.network,
            networkAsk: 'ask' in globals.network,
            networkReply: 'reply' in globals.network,
            networkLog: 'log' in globals.network,
            networkMarkRead: 'markRead' in globals.network,
            worktreesList: 'list' in globals.worktrees,
            worktreesStatus: 'status' in globals.worktrees,
            worktreesMerge: 'merge' in globals.worktrees,
            worktreesSpawn: 'spawn' in globals.worktrees,
            logsinkIssues: 'issues' in globals.logsink,
            logsinkMetrics: 'metrics' in globals.logsink,
            logsinkTraces: 'traces' in globals.logsink,
            spacePresent: globals.space !== undefined,
          },
        };
      },
    });

    const codemodeTools = h.createCodemodeTools({
      registry: h.registry,
      isolate: () => fakeIsolate({}, true),
      restrictedIsolate: () => restricted,
    });

    const result = await codemodeTools.exec.execute(
      'call-wave2',
      { code: 'verify' },
      undefined,
      undefined,
      h.execution,
    );
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(textOf(result)) as Record<string, unknown>;
    expect(payload.omitted).toEqual({
      networkSend: false,
      networkAsk: false,
      networkReply: false,
      networkLog: false,
      networkMarkRead: false,
      worktreesList: false,
      worktreesStatus: false,
      worktreesMerge: false,
      worktreesSpawn: false,
      logsinkIssues: false,
      logsinkMetrics: false,
      logsinkTraces: false,
      spacePresent: false,
    });

    // Verify no forbidden operations were invoked.
    for (const fn of Object.values(h.networkMutations)) expect(fn).not.toHaveBeenCalled();
    for (const fn of Object.values(h.worktreeMutations)) expect(fn).not.toHaveBeenCalled();
    expect(h.logsinkRead).not.toHaveBeenCalled();
    expect(h.logsinkLinkedIssueSummary).toHaveBeenCalledTimes(1);
    expect(h.spaceArtifacts).not.toHaveBeenCalled();

    // Verify beforeTool blocks mutations and background execution.
    for (const toolName of [
      'write',
      'edit',
      'bash',
      'intercom',
      'sessions',
      'network.send',
      'mcp',
      'approval',
      'exec',
    ]) {
      const blocked = await h.wake.beforeTool(
        { toolCallId: 't-1', toolName, args: { background: toolName === 'exec' } },
        {},
      );
      expect(blocked?.block, `Expected beforeTool to block ${toolName}`).toBeTruthy();
    }
  });

  it('denies wave 2 intelligence members when includeIntelligence is omitted', async () => {
    const h = await createWave2Harness();

    expect(h.memberAllowed(h.registry, h.findNs('network'), 'list', h.execution)).toBe(true);
    expect(h.memberAllowed(h.registry, h.findNs('goalInspection'), 'inspect', h.execution)).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('worktrees'), 'inspect', h.execution)).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('logsink'), 'linkedIssueSummary', h.execution)).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('space'), 'artifacts', h.execution)).toBe(false);
  });

  it('denies ordinary child callers (without forkReadonly) on wave 2 fork-readonly members', async () => {
    const h = await createWave2Harness({ includeIntelligence: true });
    const ordinaryChild = {
      sessionId: 'session-wave2',
      cwd: '/repo',
      repoRoot: '/repo',
      environment: {},
      caller: 'child',
      restrictedTools: ['read', 'grep', 'find', 'ls'],
    } as unknown as PoHeadlessExecutionContext;

    expect(h.memberAllowed(h.registry, h.findNs('goalInspection'), 'inspect', ordinaryChild)).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('worktrees'), 'inspect', ordinaryChild)).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('space'), 'artifacts', ordinaryChild)).toBe(false);
  });

  it('rechecks live parent revocation and blocks captured closures immediately', async () => {
    let authorityValid = true;
    const h = await createWave2Harness({
      includeIntelligence: true,
      verifyBeforeTool: () => authorityValid,
    });

    expect(h.binding.childAllowsMember?.('goalInspection.inspect')).toBe(true);
    expect(h.memberAllowed(h.registry, h.findNs('worktrees'), 'inspect', h.execution)).toBe(true);

    // Flip parent surface readiness -> all borrowed tools and member checks fail closed immediately.
    h.shared.toolSurfaceReady = false;
    expect(h.binding.childAllowsMember?.('goalInspection.inspect')).toBe(false);
    expect(h.binding.childAllowsMember?.('worktrees.inspect')).toBe(false);
    expect(h.binding.childAllowsMember?.('logsink.linkedIssueSummary')).toBe(false);
    expect(h.memberAllowed(h.registry, h.findNs('worktrees'), 'inspect', h.execution)).toBe(false);

    for (const tool of h.tools) {
      await expect(Reflect.apply(tool.execute, tool, ['id', {}])).rejects.toThrow('revoked');
    }
    expect(h.borrowExecute).not.toHaveBeenCalled();

    // Verify beforeTool blocks when verifyBeforeTool returns false.
    authorityValid = false;
    const blocked = await h.wake.beforeTool({ toolCallId: 't-2', toolName: 'exec', args: {} }, {});
    expect(blocked?.block).toBeTruthy();
  });

  it('rejects cross-session logsink requests and detaches goalInspection snapshots', async () => {
    const h = await createWave2Harness({ includeIntelligence: true });

    const logsinkBound = h.findNs('logsink').bind({
      sessionId: 'session-wave2',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as unknown as PoCodemodeRun) as { linkedIssueSummary: (input: unknown) => Promise<unknown> };

    await expect(logsinkBound.linkedIssueSummary({ scope: 'global' })).rejects.toThrow('scope "session"');
    await expect(logsinkBound.linkedIssueSummary({ scope: 'session', limit: 9999 })).rejects.toThrow('limit');

    const goalBound = h.findNs('goalInspection').bind({
      sessionId: 'session-wave2',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as unknown as PoCodemodeRun) as { inspect: () => Promise<{ goal: { objective: string } }> };

    const snap = await goalBound.inspect();
    snap.goal.objective = 'MUTATED';
    expect(h.goalSnapshotSource.goal.objective).toBe('Verify Wave 2 fork intersection');
  });
});
