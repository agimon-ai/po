import { createPoConfigService, PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import {
  PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
  createPoContextContributionsService,
} from '@agimon-ai/po-core/contextContributions';
import { PoHeadlessHost, type PoHeadlessHostService, type PoHeadlessActivity } from '@agimon-ai/po-core/headless';
import type { PoPlatform } from '@agimon-ai/po-core/platform';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MCP_TOOL_RESOLVER_CONTRACT } from '@agimon-ai/po-mcp/mcpToolResolver';
import {
  PO_DELEGATION_CONTRACT,
  PO_DELEGATION_STARTED_EVENT,
  PO_DELEGATION_FINISHED_EVENT,
  type PoDelegationService,
} from '@agimon-ai/po-session/delegation';
import { Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { PO_SUBAGENT_POLICY_CONTRACT, type PoSubagentPolicyService } from '../../src/schemas/subagentPolicy';
import { createSessionScope } from '../../src/services/sessionPaths';
import * as runtimeModule from '../../src/services/teamRuntime';
import { testPath } from '../support/testPath';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop();
  vi.restoreAllMocks();
});
async function fixture(sessionId = crypto.randomUUID(), telemetry?: PoPlatform['telemetry']) {
  // A tree of one, as hub-less hosts open the session scope.
  const scope = await PoServerScope.open('session');
  const context = scope;
  await context.serve({
    platform: { ...createNodePlatform({ homeDirectory: '/tmp' }), telemetry },
    host: {
      scope: 'session',
      context: { environment: {}, homeDirectory: '/tmp', directEvents: { publish: vi.fn() } },
      registerChannel: () => ({ dispose: vi.fn() }),
      registerApi: () => ({ dispose: vi.fn() }),
    } as unknown as PoServerHostService,
  });
  await context.bind(
    PO_CONFIG_CONTRACT,
    createPoConfigService({
      harness: { ...readHarnessState({}, undefined, testPath), root: '/tmp', layers: [] },
      settings: { projectTrust: 'ask' },
      requiresRelaunch: false,
    }),
  );
  const contributions = createPoContextContributionsService(sessionId);
  const resolve = vi.fn(() => []);
  await context.bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, contributions);
  await context.bind(PO_MCP_TOOL_RESOLVER_CONTRACT, { resolve } as never);
  const tools: string[] = [];
  const activities: PoHeadlessActivity[] = [];
  let leaf = 'first-user-leaf';
  const execution = {
    sessionId,
    cwd: '/tmp',
    environment: {},
    selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
    model: { provider: 'test', id: 'current' },
    getAvailableModels: async () => [{ provider: 'external', id: 'noncurrent' }],
    client: { notify: vi.fn(async () => undefined), setStatus: vi.fn() },
    session: {
      appendCustomEntry: vi.fn(async () => undefined),
      admitPrompt: vi.fn(async () => undefined),
      forkSource: async () => ({ kind: 'fork' as const, entryId: leaf }),
    },
  };
  const registration = () => ({ dispose: vi.fn() });
  const agent = {
    context: execution,
    forOwner: () => agent,
    subscribeSelection: () => () => undefined,
    registerTool: (tool: { name: string }) => {
      tools.push(tool.name);
      return registration();
    },
    registerResource: registration,
    registerHook: registration,
    assertActive: vi.fn(),
    registerToolRestriction: registration,
    registerActivity: (activity: PoHeadlessActivity) => {
      activities.push(activity);
      return registration();
    },
  } as unknown as PoHeadlessHostService;
  await context.bind(PoHeadlessHost, agent);
  const observed = vi.spyOn(runtimeModule, 'createTeamExtensionRuntime');
  await context.install([serverPlugin]);
  const runtime = observed.mock.results.at(-1)!.value as runtimeModule.TeamExtensionRuntime;
  observed.mockRestore();
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    await scope.uninstall([serverPlugin.name]);
    await scope.dispose();
  };
  cleanup.push(stop);
  return {
    context,
    contributions,
    resolve,
    runtime,
    execution,
    tools,
    activities,
    stop,
    moveLeaf: (next: string) => {
      leaf = next;
    },
  };
}

describe('generated native Team ownership', () => {
  it('registers code mode when it arrives late, isolates roots and removes registrations on disposal', async () => {
    const first = await fixture();
    const second = await fixture();
    const mount = (f: Awaited<ReturnType<typeof fixture>>) => {
      const namespaces: PoCodemodeNamespace[] = [];
      const dispose = vi.fn();
      const register = vi.fn((_source: string, namespace: PoCodemodeNamespace) => {
        namespaces.push(namespace);
        return { dispose };
      });
      void f.context.bind(PO_CODEMODE_CONTRACT, {
        register,
        list: () => namespaces,
        registerScripts: () => ({ dispose: vi.fn() }),
        listScripts: () => [],
        subscribe: () => () => undefined,
      });
      return { namespaces, register, dispose };
    };
    const a = mount(first);
    const b = mount(second);
    // team, plus teamConfig registered once with a declarative Help condition the registry keeps off here.
    const names = (m: { namespaces: PoCodemodeNamespace[] }) => m.namespaces.map(({ name }) => name).sort();
    await vi.waitFor(() => {
      expect(names(a)).toEqual(['team', 'teamConfig']);
      expect(names(b)).toEqual(['team', 'teamConfig']);
    });
    expect(a.register).toHaveBeenCalledWith('@agimon-ai/po-team', expect.objectContaining({ name: 'team' }));
    expect(a.namespaces.find(({ name }) => name === 'teamConfig')).toMatchObject({
      when: { state: { mode: 'help' } },
      access: { caller: 'main' },
    });
    expect(b.register).toHaveBeenCalledTimes(2);
    const team = (m: { namespaces: PoCodemodeNamespace[] }) => m.namespaces.find(({ name }) => name === 'team')!;
    const bind = (namespace: PoCodemodeNamespace, sessionId: string) =>
      namespace.bind({
        sessionId,
        signal: new AbortController().signal,
        onDispose: vi.fn(),
      }) as { runs(): Promise<unknown[]> };
    const bound = bind(team(a), first.execution.sessionId);
    first.runtime.asyncJobTracker
      .forSession(first.execution.sessionId, createSessionScope(first.execution.sessionId))
      .track('only-first');
    expect(await bound.runs()).toEqual([expect.objectContaining({ runId: 'only-first' })]);
    expect(await bind(team(b), second.execution.sessionId).runs()).toEqual([]);
    expect(() => bind(team(a), second.execution.sessionId)).toThrow('another session');
    expect([...first.tools].sort()).toEqual(['intercom', 'subagent']);
    await first.stop();
    expect(a.dispose).toHaveBeenCalledTimes(2);
    expect(b.dispose).not.toHaveBeenCalled();
    await expect(bound.runs()).rejects.toThrow('disposing');
  });

  it('registers native tools and policy without Pi activation', async () => {
    const f = await fixture();
    expect([...f.tools].sort()).toEqual(['intercom', 'subagent']);
    expect(f.context.lookup('po/fable-plan')).toBeUndefined();
    expect(f.context.resolve(PO_DELEGATION_CONTRACT)).toBeDefined();
    const service = f.context.resolve(PO_SUBAGENT_POLICY_CONTRACT) as PoSubagentPolicyService;
    const handle = service.register({
      owner: '@agimon-ai/po-plan',
      allowedTools: ['read', 'grep'],
      denyExtensions: true,
    });
    expect(f.runtime.capabilityPolicies.resolve()).toEqual(
      expect.objectContaining({ allowedTools: ['grep', 'read'], denyExtensions: true }),
    );
    handle.dispose();
    expect(f.runtime.capabilityPolicies.resolve()).toBeUndefined();
    f.runtime.mcpToolResolver.resolve(['mcp/example']);
    expect(f.resolve).toHaveBeenCalledWith(['mcp/example']);
    await f.activities[0]!.start(f.execution as never);
    expect(f.contributions.snapshot().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: '@agimon-ai/po-team', text: expect.stringContaining('role: main') }),
      ]),
    );
    await f.runtime.completionNotifier.deliver({
      runId: 'complete-once',
      agent: 'explorer',
      success: true,
      summary: 'Done',
    });
    expect(f.execution.session.appendCustomEntry).toHaveBeenCalledOnce();
    expect(f.execution.session.admitPrompt).toHaveBeenCalledOnce();
  });

  it('delegates through one native bridge with authenticated noncurrent inventory and fresh fork source', async () => {
    const f = await fixture();
    const spawn = vi.spyOn(f.runtime.spawnPlanner, 'spawn').mockResolvedValue({
      outcomes: [
        { agent: 'explorer', identity: 'nadia-explorer-1', task: 'Inspect', childIndex: 0, runId: 'run-1', pid: 42 },
      ],
    });
    vi.spyOn(f.runtime.subagentWaiter, 'wait').mockResolvedValue({ reason: 'completed', elapsedMs: 12, runs: [] });
    const started = vi.fn();
    const finished = vi.fn();
    f.context.on(PO_DELEGATION_STARTED_EVENT, started);
    f.context.on(PO_DELEGATION_FINISHED_EVENT, finished);
    const service = f.context.resolve(PO_DELEGATION_CONTRACT) as PoDelegationService;
    for (const requestId of ['first', 'second']) {
      await service.request({
        requestId,
        taskId: 'task',
        agent: 'explorer',
        inlineAgent: { systemPrompt: 'Inspect only' },
        prompt: 'Inspect',
        cwd: '/tmp',
        context: 'fork',
      });
      f.moveLeaf('later-user-leaf');
    }
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls.map(([request]) => request.parentForkSource?.entryId)).toEqual([
      'first-user-leaf',
      'later-user-leaf',
    ]);
    expect(spawn.mock.calls[0]![0]).toEqual(expect.objectContaining({ parentSessionId: f.execution.sessionId }));
    expect(spawn.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        availableModels: [expect.objectContaining({ provider: 'external', id: 'noncurrent' })],
      }),
    );
    expect(started).toHaveBeenCalledTimes(2);
    expect(started).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1', identity: 'nadia-explorer-1' }));
    expect(finished).toHaveBeenCalledTimes(2);
  });

  it('borrows the host tracer for lifecycle and admitted concurrency observations', async () => {
    const spans: Tracer.Span[] = [];
    const flush = vi.fn(async () => undefined);
    const f = await fixture(undefined, {
      tracer: Tracer.make({
        span: (options) => {
          const span = Tracer.nativeTracer.span(options);
          spans.push(span);
          return span;
        },
      }),
      logger: Logger.defaultLogger,
      endpointSource: 'none',
      flush,
    });
    const event = 'po_team.concurrency_started';
    f.runtime.reportConcurrencyEvent('private event', {});
    f.runtime.reportConcurrencyEvent(event, { prompt: 'private prompt' });
    await vi.waitFor(() => expect(spans.find(({ name }) => name === event)?.status._tag).toBe('Ended'));
    expect([...spans.find(({ name }) => name === event)!.attributes]).toEqual([]);
    await f.stop();
    const names = spans.map(({ name }) => name);
    expect(names.filter((name) => name === 'po_team.session_started')).toHaveLength(1);
    expect(names.filter((name) => name === 'po_team.session_finished')).toHaveLength(1);
    expect(names).not.toContain('private event');
    expect(flush).not.toHaveBeenCalled();
  });

  it('isolates runtimes and drains package cleanup exactly once on repeated disposal', async () => {
    const first = await fixture();
    const second = await fixture();
    expect(first.runtime).not.toBe(second.runtime);
    first.runtime.asyncJobTracker
      .forSession(first.execution.sessionId, createSessionScope(first.execution.sessionId))
      .track('first-run');
    expect(
      second.runtime.asyncJobTracker
        .forSession(second.execution.sessionId, createSessionScope(second.execution.sessionId))
        .list(),
    ).toEqual([]);
    const stop = vi.spyOn(first.runtime.pollScheduler, 'stop');
    const close = vi.spyOn(first.runtime.nativeRuns, 'close');
    await first.context.uninstall([serverPlugin.name]);
    // Every Team binding retracts with its generation.
    expect(first.context.resolve(PO_DELEGATION_CONTRACT)).toBeUndefined();
    expect(first.context.resolve(PO_SUBAGENT_POLICY_CONTRACT)).toBeUndefined();
    await first.stop();
    await first.stop();
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
