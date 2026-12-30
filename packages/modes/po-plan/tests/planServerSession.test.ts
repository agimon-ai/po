import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import {
  createPoContextContributionsService,
  PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
} from '@agimon-ai/po-core/contextContributions';
import type { PoHeadlessHostService, PoHeadlessModelSettings, PoHeadlessSession } from '@agimon-ai/po-core/headless';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { defineServiceContract, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService, type ModeOwner } from '@agimon-ai/po-mode';
import { createModeCatalogHost } from '@agimon-ai/po-mode/catalog';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ config: vi.fn(), owners: vi.fn() }));
vi.mock('@agimon-ai/po-mode', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-mode')>()),
  registerServerModes: (_agent: unknown, _catalog: unknown, owners: ModeOwner[]) => {
    mocks.owners(owners);
    return () => undefined;
  },
}));

import {
  PO_CODEMODE_CONTRACT,
  type PoCodemodeCall,
  type PoCodemodeNamespace,
  type PoCodemodeRun,
} from '@agimon-ai/po-core/codemode';

import { PLAN_DOD_TRACKED_TASKS } from '../src/services/planDefinitionOfDone';
import { planRefusal } from '../src/services/planEffects';
import type { PlanModes, PlanModesChange, PlanModesRuntime } from '../src/services/planModes/type';
import { PlanPointerService } from '../src/services/planPointer';
import {
  planTitleSlug,
  visiblePlanForToolCall,
  PLAN_EXIT_APPROVED_TEXT,
  PLAN_EXIT_TASK_TRACKING_TEXT,
  planGoalObjective,
} from '../src/services/planServerSession';
import { createPlanServerSession } from '../src/services/planServerSession';
import { parsePlanStatus, PLAN_SAVE_STATUS_KEY, PLAN_STATUS_KEY, PLAN_STATUS_UNAVAILABLE } from '../src/types/planApi';
import type { PlanModeEntry, PlanModesView } from '../src/types/planModes';
const testPath = createNodePlatform().path;

/** The last activity-dock line the server plugin published, read back through the dock's parser. */
function lastPlanStatus(setStatus: ReturnType<typeof vi.fn>): string | undefined {
  const calls = setStatus.mock.calls.filter(([key]) => key === PLAN_STATUS_KEY);
  if (calls.length === 0) throw new Error(`The server plugin never published ${PLAN_STATUS_KEY}`);
  return calls[calls.length - 1]?.[1] as string | undefined;
}
const ARTIFACTS_CONTRACT = defineServiceContract<{ rootForSession: ReturnType<typeof vi.fn> }>()('po/artifacts', {
  scope: 'host',
  description: 'Test artifact storage.',
});

/** A session scope with the config service bound, plus whatever the case adds, mounting `plugin` on it. */
async function mountOn(
  plugin: { mount(scope: PoServerScope): () => Promise<void> },
  bind: (scope: PoServerScope, host: PoServerScope) => Promise<unknown> = async () => undefined,
): Promise<PoServerScope> {
  const host = await PoServerScope.open('host');
  const scope = await PoServerScope.open('session', host);
  scopes.push(scope, host);
  await scope.bind(PO_CONFIG_CONTRACT, { getSnapshot: () => ({ settings: mocks.config() }) } as never);
  await bind(scope, host);
  const unmount = plugin.mount(scope);
  scope.own(unmount);
  return scope;
}

function fixture(
  artifactStorage?: { rootForSession: ReturnType<typeof vi.fn> },
  planModes?: PlanModes,
  modeCatalog?: unknown,
  modelTiers?: unknown,
) {
  let settings: PoHeadlessModelSettings = { model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' };
  const entries: Record<string, unknown>[] = [];
  const compact = vi.fn(async (_instructions?: string): Promise<void> => undefined);
  const selection = { preset: 'copilot', activeLayers: [], domains: [], state: { mode: [] as string[] } };
  const setModelSettings = vi.fn(async (next: Partial<PoHeadlessModelSettings>) => {
    settings = { ...settings, ...next };
  });
  const request = vi.fn(async (): Promise<unknown> => undefined);
  const setStatus = vi.fn();
  // A real directory: the pointer is written with node:fs, and the restart case
  // is only meaningful if it can be read back.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-server-'));
  homes.push(home);
  const capabilities: { kind: 'tool' | 'skill'; name: string }[] = [];
  const host = {
    inspectCapabilities: () => ({ revision: 1, ready: true, capabilities }),
    context: {
      repoRoot: '/repo',
      cwd: '/repo/subdir',
      environment: { HOME: home },
      sessionId: 'plan-server-session-test',
      selection,
      client: { request, setStatus },
      session: {
        compact,
        readModelSettings: async () => settings,
        setModelSettings,
        appendCustomEntry: async (customType: string, data: unknown, options?: { metadata?: unknown }) => {
          entries.unshift({
            customType,
            data,
            ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
          });
        },
        customSnapshot: vi.fn(async (customType: string) => ({
          available: true,
          entry: entries.find((entry) => entry.customType === customType),
        })),
        async *entriesNewestFirst() {
          yield* entries;
        },
        entries: async (query?: { customType?: string }) =>
          query?.customType
            ? entries.filter((entry) => entry.customType === query.customType).slice(0, 1)
            : [...entries].reverse(),
      },
    },
    changeSelection: async ({ values }: { values: string[] }) => {
      selection.state['mode'] = values;
    },
  } as unknown as PoHeadlessHostService;
  const plugin = () => {
    const plugin = createPlanServerSession(host, {
      path: testPath,
      homeDirectory: home,
      ...(planModes ? { planModes: { service: () => planModes, runtime: {} as PlanModesRuntime } } : {}),
    });
    // The plan mode registers once a catalog is bound, so every fixture binds one.
    const catalog = (modeCatalog ?? { list: () => [] }) as ModeCatalogService;
    const ready = mountOn(plugin, async (scope, hostScope) => {
      if (artifactStorage) await hostScope.bind(ARTIFACTS_CONTRACT, artifactStorage);
      if (modelTiers) await scope.bind(PO_MODEL_TIERS_CONTRACT, modelTiers as never);
      await scope.bind(PO_MODE_CATALOG_CONTRACT, catalog);
    });
    for (const tool of plugin.tools) {
      const execute = tool.execute;
      tool.execute = async (...args) => {
        await ready;
        return execute(...args);
      };
    }
    for (const hook of plugin.hooks ?? []) {
      const handle = hook.handle;
      hook.handle = async (event: Parameters<typeof handle>[0], execution: Parameters<typeof handle>[1]) => {
        await ready;
        return handle(event as never, execution);
      };
    }
    return { ...plugin, ready };
  };
  const mount = (mounted = plugin()) => {
    return async (id: string, args: Record<string, string | number | boolean> = {}) => {
      await mounted.ready;
      const owner = mocks.owners.mock.calls.at(-1)![0][0] as ModeOwner;
      return owner.definition.handleAction(id, args, {
        signal: new AbortController().signal,
      } as Parameters<typeof owner.definition.handleAction>[2]);
    };
  };
  const restart = async () => {
    selection.state['mode'] = [];
    const restarted = plugin();
    const hook = restarted.hooks?.find((hook) => hook.event === 'session_start');
    await hook?.handle({}, host.context);
  };
  return {
    host,
    capabilities,
    plugin,
    entries,
    mount,
    restart,
    request,
    setStatus,
    home,
    settings: () => settings,
    setModelSettings,
    compact,
    selection,
  };
}

const homes: string[] = [];
const scopes: PoServerScope[] = [];

beforeEach(() => {
  mocks.config.mockReturnValue({ modes: { planning: { main: { model: 'test/planner', thinking: 'max' } } } });
});

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  while (homes.length > 0) fs.rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('server planning context', () => {
  it('delivers a fresh hidden ON notice after exit and re-entry, without repeating it at every checkpoint', async () => {
    const f = fixture();
    const register = vi.fn(
      (_callback: Parameters<NonNullable<PoHeadlessSession['registerCheckpointBoundary']>>[0]) => ({
        dispose: vi.fn(),
        appendMessage: vi.fn(async () => undefined),
      }),
    );
    f.host.context.session.registerCheckpointBoundary = register;
    const mounted = f.plugin();
    const action = f.mount(mounted);
    await action('activate', { flavor: 'normal' });
    const flush = register.mock.calls[0]![0];
    const context = (mounted.hooks ?? []).find((hook) => hook.event === 'context')!;
    const previous = { customType: 'po-plan-mode-state', details: { active: false }, content: 'old OFF note' };
    await expect(context.handle({ messages: [previous] } as never, f.host.context)).resolves.toEqual({
      messages: [
        previous,
        expect.objectContaining({ content: expect.stringContaining('Plan mode is ON'), display: false }),
      ],
    });
    const appendMessage = vi.fn(async () => 'entry');
    await flush({ appendMessage });
    await flush({ appendMessage });
    expect(appendMessage).toHaveBeenCalledOnce();
    const on = { ...previous, details: { active: true }, content: 'ON' };
    const turn = { role: 'user', content: 'next' };
    const history = [previous, turn, on, turn];
    await expect(context.handle({ messages: history } as never, f.host.context)).resolves.toEqual({
      messages: history,
    });
    await action('deactivate');
    await expect(context.handle({ messages: history } as never, f.host.context)).resolves.toEqual({
      messages: [...history, expect.objectContaining({ content: expect.stringContaining('Plan mode is OFF') })],
    });
    await flush({ appendMessage });
    expect(appendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Plan mode is OFF') }),
    );
    await action('activate', { flavor: 'normal' });
    await flush({ appendMessage });
    expect(appendMessage).toHaveBeenCalledTimes(3);
    expect(appendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'po-plan-mode-state',
        display: false,
        text: expect.stringContaining('Earlier implementation approval does not apply'),
      }),
    );
  });
  it('keeps an uncommitted Plan notice in place through tool calls and reanchors after compaction', async () => {
    const f = fixture();
    const mounted = f.plugin();
    const action = f.mount(mounted);
    await action('activate', { flavor: 'normal' });
    const hook = mounted.hooks.find((item) => item.event === 'context')!;
    const render = (messages: unknown[]) => hook.handle({ messages } as never, f.host.context);
    const start = { role: 'user', timestamp: 1, content: 'plan' };
    const tools = [
      { role: 'assistant', timestamp: 2 },
      { role: 'toolResult', timestamp: 3 },
    ];
    const first = await render([start]);
    const note = expect.objectContaining({ content: expect.stringContaining('Plan mode is ON') });
    expect(first).toEqual({ messages: [start, note] });
    await expect(render([{ ...start }, ...tools])).resolves.toEqual({ messages: [start, note, ...tools] });
    const summary = { role: 'user', timestamp: 4, content: 'summary' };
    await expect(render([summary, ...tools])).resolves.toEqual({ messages: [summary, ...tools, note] });
    await action('deactivate');
    const next = [
      { role: 'assistant', timestamp: 5 },
      { role: 'toolResult', timestamp: 6 },
    ];
    const off = expect.objectContaining({ content: expect.stringContaining('Plan mode is OFF') });
    await expect(render([summary, ...tools, ...next])).resolves.toEqual({
      messages: [summary, ...tools, ...next, off],
    });
    const more = [
      { role: 'assistant', timestamp: 7 },
      { role: 'toolResult', timestamp: 8 },
    ];
    await expect(render([summary, ...tools, ...next, ...more])).resolves.toEqual({
      messages: [summary, ...tools, ...next, off, ...more],
    });
  });
  it('re-persists the Plan ON note at the next checkpoint after compaction drops it from context', async () => {
    const f = fixture();
    const register = vi.fn(
      (_callback: Parameters<NonNullable<PoHeadlessSession['registerCheckpointBoundary']>>[0]) => ({
        dispose: vi.fn(),
        appendMessage: vi.fn(async () => undefined),
      }),
    );
    f.host.context.session.registerCheckpointBoundary = register;
    const mounted = f.plugin();
    await mounted.ready;
    const owner = mocks.owners.mock.calls.at(-1)![0][0] as ModeOwner;
    await owner.definition.handleAction('activate', { flavor: 'normal' }, {
      signal: new AbortController().signal,
    } as Parameters<typeof owner.definition.handleAction>[2]);
    const flush = register.mock.calls[0]![0];
    const context = (mounted.hooks ?? []).find((hook) => hook.event === 'context')!;
    const appendMessage = vi.fn(async () => 'entry');
    const render = (messages: unknown[]) => context.handle({ messages } as never, f.host.context);
    const start = { role: 'user', timestamp: 1, content: 'plan' };
    const assistant = { role: 'assistant', timestamp: 2 };
    const results = [
      { role: 'toolResult', toolCallId: 'b', timestamp: 3 },
      { role: 'toolResult', toolCallId: 'a', timestamp: 4 },
    ];
    const notice = expect.objectContaining({ customType: 'po-plan-mode-state' });
    await expect(render([start])).resolves.toEqual({ messages: [start, notice] });
    await flush({ appendMessage: async () => undefined });
    await expect(render([start, assistant, results[0]])).resolves.toEqual({
      messages: [start, notice, assistant, results[0]],
    });
    const history = [start, assistant, ...results];
    await expect(render(history)).resolves.toEqual({ messages: [start, notice, assistant, ...results] });
    await flush({ appendMessage });
    expect(appendMessage).toHaveBeenCalledOnce();

    const committed = {
      role: 'custom',
      customType: 'po-plan-mode-state',
      details: { active: true },
      timestamp: 5,
    };
    const continued = [...history, committed, { role: 'assistant', timestamp: 6 }];
    const expected = { messages: [start, committed, assistant, ...results, continued.at(-1)] };
    await expect(render(continued)).resolves.toEqual(expected);
    await expect(render(continued)).resolves.toEqual(expected);

    // Compaction drops the earlier persisted note from projected context messages.
    const compactedSummary = { role: 'user', content: 'compacted summary' };
    await expect(context.handle({ messages: [compactedSummary] } as never, f.host.context)).resolves.toEqual({
      messages: [
        compactedSummary,
        expect.objectContaining({
          customType: 'po-plan-mode-state',
          content: expect.stringContaining('Plan mode is ON'),
          display: false,
        }),
      ],
    });

    // The next checkpoint re-persists the note once so later turns keep a stable prefix.
    await flush({ appendMessage });
    await flush({ appendMessage });
    expect(appendMessage).toHaveBeenCalledTimes(2);
    expect(appendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'po-plan-mode-state',
        details: { active: true },
        display: false,
      }),
    );

    const persisted = {
      role: 'custom',
      customType: 'po-plan-mode-state',
      details: { active: true },
      content: 'Plan mode is ON.',
      display: false,
    };
    const followUp = { role: 'assistant', content: 'next turn' };
    await expect(
      context.handle({ messages: [compactedSummary, persisted, followUp] } as never, f.host.context),
    ).resolves.toEqual({
      messages: [compactedSummary, persisted, followUp],
    });
  });
  it('drops stale plan-mode context messages from older harness sessions', async () => {
    const hook = fixture()
      .plugin()
      .hooks?.find((hook) => hook.event === 'context');
    const stale = { customType: 'agent-harness-plan-mode-context' };
    await expect(hook?.handle({ messages: [stale, { role: 'user' }] } as never, undefined as never)).resolves.toEqual({
      messages: [{ role: 'user' }],
    });
  });
});
describe('server planning model settings', () => {
  it('restores startup snapshots without reading history or overriding a newer reset', async () => {
    const f = fixture();
    f.entries.push(
      { customType: 'plan-server-flavor', data: { flavor: 'debug' } },
      { customType: 'plan-debug-evidence', data: null },
      { customType: 'plan-server-model-snapshot', data: null },
    );
    const reads = vi.spyOn(f.host.context.session, 'entries');
    const scan = vi.spyOn(f.host.context.session, 'entriesNewestFirst').mockImplementation(async function* () {
      yield* f.entries;
      throw new Error('Startup read past every latest snapshot');
    });
    const plugin = f.plugin();
    await plugin.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);
    expect(scan).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
    expect(f.setModelSettings).not.toHaveBeenCalled();
  });

  it.each(['unsupported', 'unavailable', 'invalid', 'null'])(
    'does not resurrect older Plan state when latest snapshot is %s',
    async (state) => {
      const f = fixture();
      f.entries.push({ customType: 'plan-server-flavor', data: { flavor: 'debug' } });
      vi.spyOn(f.host.context.session, 'entries').mockImplementation(() => {
        throw new Error('History read');
      });
      vi.spyOn(f.host.context.session, 'entriesNewestFirst').mockImplementation(() => {
        throw new Error('History read');
      });
      f.host.context.session.customSnapshot =
        state === 'unsupported'
          ? undefined
          : vi.fn(async () => ({
              available: state !== 'unavailable',
              entry: { data: state === 'null' ? null : 'invalid' },
            }));
      const plugin = f.plugin();
      if (state === 'invalid') {
        await expect(
          plugin.hooks!.find((hook) => hook.event === 'session_start')!.handle({}, f.host.context),
        ).rejects.toThrow('saved planning model settings are invalid');
      } else {
        await plugin.hooks!.find((hook) => hook.event === 'session_start')!.handle({}, f.host.context);
        expect(f.setModelSettings).not.toHaveBeenCalled();
      }
    },
  );

  it('applies scoped settings and restores the original model after a remount', async () => {
    const f = fixture();
    const activate = f.mount();
    await activate('activate', { flavor: 'normal' });
    expect(mocks.config).toHaveBeenCalled();
    expect(f.settings()).toEqual({ model: { provider: 'test', id: 'planner' }, thinkingLevel: 'max' });
    await activate('activate', { flavor: 'normal' });
    expect(f.setModelSettings).toHaveBeenCalledTimes(1);
    await f.mount()('deactivate');
    expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
    expect(f.selection.state['mode']).toEqual([]);
  });

  it('restores settings and leaves the mode off when applying the model fails', async () => {
    const f = fixture();
    f.setModelSettings.mockRejectedValueOnce(new Error('Model not found'));
    await expect(f.mount()('activate', { flavor: 'normal' })).rejects.toThrow('Model not found');
    expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
    expect(f.selection.state['mode']).toEqual([]);
  });

  it('still exits plan mode when the previous model is no longer available', async () => {
    const f = fixture();
    const act = f.mount();
    await act('activate', { flavor: 'normal' });
    f.setModelSettings.mockRejectedValueOnce(new Error('Model not found: test/chat'));
    await expect(act('deactivate')).resolves.toEqual({
      message: expect.stringContaining('previous model could not be restored (Model not found: test/chat)'),
    });
    expect(f.selection.state['mode']).toEqual([]);
    expect(f.entries.find((entry) => entry.customType === 'plan-server-model-snapshot')?.data).toBeNull();
  });
  it('ends the model override when restart clears the active mode', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    await f.restart();
    expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
    expect(f.selection.state['mode']).toEqual([]);
  });

  it('resolves a tier name for modes.planning.main.model through PO_MODEL_TIERS_CONTRACT', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'anthropic/claude-opus-4-6', thinking: 'high', source: { kind: 'tier', tier: 'strong' } }],
        skipped: [],
      })),
    };
    mocks.config.mockReturnValue({ modes: { planning: { main: { model: 'strong' } } } });
    const f = fixture(undefined, undefined, undefined, tiers);
    await f.mount()('activate', { flavor: 'normal' });
    expect(tiers.resolve).toHaveBeenCalledWith({
      consumer: 'po-plan',
      tier: 'strong',
      session: 'never',
    });
    expect(f.setModelSettings).toHaveBeenCalledExactlyOnceWith({
      model: { provider: 'anthropic', id: 'claude-opus-4-6' },
      thinkingLevel: 'high',
    });
    expect(f.settings()).toEqual({
      model: { provider: 'anthropic', id: 'claude-opus-4-6' },
      thinkingLevel: 'high',
    });
  });

  it('lets explicit modes.planning.main.thinking win over the resolved tier thinking', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [{ model: 'anthropic/claude-opus-4-6', thinking: 'high', source: { kind: 'tier', tier: 'strong' } }],
        skipped: [],
      })),
    };
    mocks.config.mockReturnValue({ modes: { planning: { main: { model: 'strong', thinking: 'low' } } } });
    const f = fixture(undefined, undefined, undefined, tiers);
    await f.mount()('activate', { flavor: 'normal' });
    expect(f.setModelSettings).toHaveBeenCalledExactlyOnceWith({
      model: { provider: 'anthropic', id: 'claude-opus-4-6' },
      thinkingLevel: 'low',
    });
  });

  it('applies a custom modes.planning.main.model directly without querying model tiers', async () => {
    const tiers = { resolve: vi.fn() };
    mocks.config.mockReturnValue({ modes: { planning: { main: { model: 'test/planner', thinking: 'max' } } } });
    const f = fixture(undefined, undefined, undefined, tiers);
    await f.mount()('activate', { flavor: 'normal' });
    expect(tiers.resolve).not.toHaveBeenCalled();
    expect(f.setModelSettings).toHaveBeenCalledExactlyOnceWith({
      model: { provider: 'test', id: 'planner' },
      thinkingLevel: 'max',
    });
  });

  it('keeps the session model and thinking unchanged when modes.planning.main is unset', async () => {
    const tiers = { resolve: vi.fn() };
    mocks.config.mockReturnValue({ modes: { planning: {} } });
    const f = fixture(undefined, undefined, undefined, tiers);
    await f.mount()('activate', { flavor: 'normal' });
    expect(tiers.resolve).not.toHaveBeenCalled();
    expect(f.setModelSettings).not.toHaveBeenCalled();
    expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
  });

  it('keeps the session model and warns when a configured tier cannot be resolved', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tiers = {
      resolve: vi.fn(async () => ({ choices: [], skipped: [] })),
    };
    mocks.config.mockReturnValue({ modes: { planning: { main: { model: 'strong' } } } });
    const f = fixture(undefined, undefined, undefined, tiers);
    try {
      await f.mount()('activate', { flavor: 'normal' });
      expect(tiers.resolve).toHaveBeenCalledWith({
        consumer: 'po-plan',
        tier: 'strong',
        session: 'never',
      });
      expect(f.setModelSettings).not.toHaveBeenCalled();
      expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
      expect(f.selection.state['mode']).toEqual(['plan']);
      expect(warn.mock.calls.flat().join(' ')).toMatch(/WARN.*could not resolve model tier "strong"/);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('plan storage selection', () => {
  it.each(['absent', 'undefined', 'available'] as const)(
    'uses the advertised storage when artifacts are %s',
    async (availability) => {
      const rootForSession = vi.fn(async () => undefined as string | undefined);
      const f = fixture(availability === 'absent' ? undefined : { rootForSession });
      const artifactRoot = path.join(f.home, 'artifacts');
      if (availability === 'available') rootForSession.mockResolvedValue(artifactRoot);
      const fallback = path.join(f.home, 'fallback');
      mocks.config.mockReturnValue({ modes: { planning: { plansDirectory: fallback } } });
      const plugin = f.plugin();
      const result = await plugin.tools
        .find((tool) => tool.name === 'write_plan')!
        .execute('storage', { markdown: '# Stored plan' }, undefined, undefined, f.host.context);
      expect(result.isError).not.toBe(true);
      const file = (result.structuredContent as { path: string }).path;
      const directory = availability === 'available' ? path.join(artifactRoot, 'plans') : fallback;
      expect(path.dirname(file)).toBe(directory);
      expect(fs.readFileSync(file, 'utf8')).toBe('# Stored plan\n');
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
      const prompt = await plugin
        .hooks!.find((hook) => hook.event === 'before_agent_start')!
        .handle({}, f.host.context);
      expect(prompt?.systemPrompt).toContain(directory);
      expect(prompt?.systemPrompt).not.toContain(file);
      expect(prompt?.systemPrompt).not.toContain('# Stored plan');
      if (availability !== 'absent')
        expect(rootForSession).toHaveBeenCalledWith(f.host.context.sessionId, f.host.context.environment);
    },
  );

  it('does not hide artifact storage errors behind the fallback', async () => {
    const f = fixture({ rootForSession: vi.fn().mockRejectedValue(new Error('Artifact storage failed')) });
    const plugin = f.plugin();
    const result = await plugin.tools
      .find((tool) => tool.name === 'write_plan')!
      .execute('storage', { markdown: '# Stored plan' }, undefined, undefined, f.host.context);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Artifact storage failed' }]);
    expect(fs.readdirSync(f.home)).toEqual([]);
  });
});

describe('server planning evidence', () => {
  it('saves supplied remote Markdown without a local transcript or approval prompt', async () => {
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    const result = await tool.execute(
      'external',
      { markdown: '# Remote plan\n\nInspect, then verify.' },
      undefined,
      undefined,
      f.host.context,
    );
    expect(result.isError).not.toBe(true);
    const savedFile = (f.entries.find((entry) => entry.customType === 'plan-document')!.data as { path: string }).path;
    expect(savedFile).toEqual(expect.stringContaining('remote-plan-'));
    expect(fs.readFileSync(savedFile, 'utf8')).toBe('# Remote plan\n\nInspect, then verify.\n');
    expect(fs.statSync(savedFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(savedFile).nlink).toBe(1);
    expect(result.structuredContent).toMatchObject({ written: true, path: expect.any(String) });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.selection.state['mode']).toEqual(['plan']);
    expect(f.entries.some((entry) => entry.customType === 'plan-review')).toBe(false);
  });

  it('rejects empty supplied Markdown instead of asking the local client for replacement content', async () => {
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    const result = await tool.execute('external', { markdown: '   ' }, undefined, undefined, f.host.context);
    expect(result.isError).toBe(true);
    expect(f.request).not.toHaveBeenCalled();
    expect(fs.readdirSync(f.home)).toEqual([]);
  });

  it('saves assistant Markdown from journal text blocks without reading user instructions as a plan', async () => {
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    f.entries.push(
      { type: 'message', message: { role: 'user', content: '# Not the plan' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'private' },
            { type: 'text', text: '# Approved Plan\n\n1. Verify settings.' },
            { type: 'toolCall', id: 'write', name: 'write_plan', arguments: {} },
          ],
        },
      },
    );
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    const result = await tool.execute('write', {}, undefined, undefined, f.host.context);
    expect(result.isError).not.toBe(true);
    const savedFile = (f.entries.find((entry) => entry.customType === 'plan-document')!.data as { path: string }).path;
    expect(savedFile).toEqual(expect.stringContaining('approved-plan-'));
    expect(fs.readFileSync(savedFile, 'utf8')).toBe('# Approved Plan\n\n1. Verify settings.\n');
    expect(fs.statSync(savedFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(savedFile).nlink).toBe(1);
  });

  it('keeps pointer failures out of the stamp and retains the last published revision', async () => {
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    const write = vi.spyOn(PlanPointerService.prototype, 'writeEffect');
    try {
      write.mockReturnValueOnce(Effect.fail(planRefusal('private pointer-write error')));
      await tool.execute(
        'write',
        { markdown: '# First Plan\n\nVerify settings.' },
        undefined,
        undefined,
        f.host.context,
      );
      expect(lastPlanStatus(f.setStatus)).toBe(PLAN_STATUS_UNAVAILABLE);
      expect(f.setStatus).toHaveBeenCalledWith(PLAN_SAVE_STATUS_KEY, 'failed');
      await tool.execute(
        'write',
        { markdown: '# Confirmed Plan\n\nVerify settings.' },
        undefined,
        undefined,
        f.host.context,
      );
      const confirmed = lastPlanStatus(f.setStatus);
      expect(parsePlanStatus(confirmed)?.title).toBe('Confirmed Plan');
      expect(f.setStatus).toHaveBeenCalledWith(PLAN_SAVE_STATUS_KEY, undefined);
      write.mockReturnValueOnce(Effect.fail(planRefusal('private pointer-write error')));
      await tool.execute(
        'write',
        { markdown: '# Third Plan\n\nVerify settings.' },
        undefined,
        undefined,
        f.host.context,
      );
      expect(lastPlanStatus(f.setStatus)).toBe(confirmed);
      expect(f.setStatus).toHaveBeenLastCalledWith(PLAN_SAVE_STATUS_KEY, 'failed');
      expect(JSON.stringify(f.setStatus.mock.calls)).not.toContain('private pointer-write error');
    } finally {
      write.mockRestore();
    }
  });

  it('announces the written plan to the activity dock, and again after a restart', async () => {
    // A cockpit drives this server plugin and never the Pi runtime, so this is the only
    // code that can put a plan in the dock or leave its panel a pointer to read.
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    f.entries.push({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '# Approved Plan\n\n1. Verify settings.' },
          { type: 'toolCall', id: 'write', name: 'write_plan', arguments: {} },
        ],
      },
    });
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    await tool.execute('write', {}, undefined, undefined, f.host.context);

    expect(parsePlanStatus(lastPlanStatus(f.setStatus))).toMatchObject({ title: 'Approved Plan' });
    // The panel answers from the pointer, so a status without one is a group
    // whose tab 404s.
    const pointer = await new PlanPointerService({ path: testPath, env: { HOME: f.home }, homeDirectory: f.home }).read(
      'plan-server-session-test',
    );
    expect(pointer).toMatchObject({ title: 'Approved Plan' });

    f.setStatus.mockClear();
    await f.restart();
    expect(parsePlanStatus(lastPlanStatus(f.setStatus))).toMatchObject({ title: 'Approved Plan' });
  });
  it('saves a plan that opens with prose before its first heading', async () => {
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    f.entries.push({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Here is the plan.\n\n## Steps\n\n1. Verify settings.' },
          { type: 'toolCall', id: 'write', name: 'write_plan', arguments: {} },
        ],
      },
    });
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    const result = await tool.execute('write', {}, undefined, undefined, f.host.context);
    expect(result.isError).not.toBe(true);
    const savedFile = (f.entries.find((entry) => entry.customType === 'plan-document')!.data as { path: string }).path;
    expect(savedFile).toEqual(expect.any(String));
    expect(fs.readFileSync(savedFile, 'utf8')).toBe('Here is the plan.\n\n## Steps\n\n1. Verify settings.\n');
    expect(fs.statSync(savedFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(savedFile).nlink).toBe(1);
  });
  it('saves only the text introducing this tool call, not trailing text or another call', async () => {
    const f = fixture();
    f.selection.state['mode'] = ['plan'];
    f.entries.push(
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '# Older Plan' },
            { type: 'toolCall', id: 'older', name: 'write_plan', arguments: {} },
          ],
        },
      },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '# Current Plan' },
            { type: 'toolCall', id: 'write', name: 'write_plan', arguments: {} },
            { type: 'text', text: 'Trailing commentary.' },
          ],
        },
      },
    );
    const tool = f.plugin().tools.find((tool) => tool.name === 'write_plan')!;
    const result = await tool.execute('write', {}, undefined, undefined, f.host.context);
    expect(result.isError).not.toBe(true);
    const savedFile = (f.entries.find((entry) => entry.customType === 'plan-document')!.data as { path: string }).path;
    expect(savedFile).toEqual(expect.any(String));
    expect(fs.readFileSync(savedFile, 'utf8')).toBe('# Current Plan\n');
    expect(fs.statSync(savedFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(savedFile).nlink).toBe(1);
  });
  it('tags durable Plan writes and reports the Plan context', async () => {
    const f = fixture();
    const plugin = f.plugin();
    expect(plugin.contextSnapshot()).toEqual({ active: false, flavor: 'normal' });
    await f.mount(plugin)('activate', { flavor: 'normal' });
    const write = plugin.tools.find((tool) => tool.name === 'write_plan')!;
    const saved = await write.execute(
      'write',
      { markdown: '# Tagged plan\n\n1. Do it.' },
      undefined,
      undefined,
      f.host.context,
    );
    expect(saved.isError).not.toBe(true);
    const document = f.entries.find((entry) => entry.customType === 'plan-document')!;
    expect(document.metadata).toMatchObject({
      tags: expect.arrayContaining(['plan', 'plan:document', 'mode:plan', 'plan:normal']),
      source: 'po-plan',
      attrs: { event: 'document', title: 'Tagged plan', flavor: 'normal' },
    });
    const snapshot = plugin.contextSnapshot();
    expect(snapshot).toMatchObject({ active: true, flavor: 'normal' });
    expect(snapshot.planPath).toBe((document.data as { path: string }).path);
  });
});

describe('durable server plan review', () => {
  const markdown = '# Ship it\n\n1. Verify the change.\n';
  const complete = (f: ReturnType<typeof fixture>) => f.plugin().tools.find((tool) => tool.name === 'complete_plan')!;
  const persist = (f: ReturnType<typeof fixture>, name = 'ship-it.md', content = markdown) => {
    const file = path.join(f.home, name);
    fs.writeFileSync(file, content);
    f.entries.unshift({ customType: 'plan-document', data: { path: file } });
    return file;
  };
  const replay = (f: ReturnType<typeof fixture>, input: unknown, signal?: AbortSignal) =>
    complete(f).execute('approval:a1', input, signal, undefined, {
      ...f.host.context,
      approvedCall: { approvalId: 'a1' },
    });
  const review = async (f: ReturnType<typeof fixture>) => {
    await f.mount()('activate', { flavor: 'normal' });
    const file = persist(f);
    const policy = complete(f).approval!;
    // The durable approval gate saves this detached input, not the model's arguments.
    const [input] = await policy.resolve!([{ review: { sessionId: 'forged', path: '/forged', revision: 'forged' } }]);
    return { file, input: JSON.parse(JSON.stringify(input)), policy };
  };

  it('pins decision records into the review and refuses a review once decisions change', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    persist(f);
    const recordDecision = f.plugin().tools.find((tool) => tool.name === 'record_plan_decision')!;
    const decide = (args: Record<string, unknown>) =>
      recordDecision.execute('d', args, undefined, undefined, f.host.context);
    expect(
      (await decide({ topic: 'Storage', decision: 'Sidecar JSON', rationale: 'Beside the plan' })).isError,
    ).not.toBe(true);
    const policy = complete(f).approval!;
    const [input] = JSON.parse(JSON.stringify(await policy.resolve!([{}])));
    expect(input.review.decisions).toMatch(/^[a-f0-9]{64}$/);
    const card = await policy.describe(input);
    expect(card.content).toContain('## Pinned decisions');
    expect(card.content).toContain('d1 Storage:** Sidecar JSON');
    expect(card.details).toEqual(
      expect.arrayContaining([{ label: 'Pinned decisions', value: `1 (${input.review.decisions})` }]),
    );
    await decide({ topic: 'Storage', decision: 'Session entries', rationale: 'Changed', supersedesId: 'd1' });
    await expect(policy.describe(input)).rejects.toThrow('request a fresh review');
    await expect(replay(f, input)).rejects.toThrow('request a fresh review');
    expect(f.selection.state['mode']).toEqual(['plan']);
  });

  it('shows the exact saved text and action without exiting or opening a transient prompt', async () => {
    const f = fixture();
    const { file, input, policy } = await review(f);
    expect(policy.requirement).toBe('human');
    expect(policy).toMatchObject({ waitForDecision: true });
    expect(input).toEqual({
      review: { sessionId: f.host.context.sessionId, path: file, revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    expect(await policy.describe(input)).toMatchObject({
      title: 'Implement this saved plan?',
      summary: expect.stringContaining('exit read-only Plan mode'),
      content: markdown,
      details: expect.arrayContaining([{ label: 'Revision (SHA-256)', value: input.review.revision }]),
    });
    await expect(complete(f).execute('forged', input, undefined, undefined, f.host.context)).rejects.toThrow(
      'requires approval in Po',
    );
    expect(f.request).not.toHaveBeenCalled();
    expect(f.compact).not.toHaveBeenCalled();
    expect(f.selection.state['mode']).toEqual(['plan']);
    expect(f.entries.some(({ customType }) => customType === 'plan-review')).toBe(false);
  });

  const goalCatalog = () => ({
    list: () => [
      {
        descriptor: { source: '@agimon-ai/po-goal', id: 'goal' },
        state: { activation: 'inactive' },
        ownerGeneration: 'g1',
        registrationId: 'r1',
      },
    ],
    invoke: vi.fn(async () => ({})),
  });

  const coordinate = (f: ReturnType<typeof fixture>) => {
    type Change = Parameters<NonNullable<PoHeadlessSession['settingsSwitch']>['request']>[0];
    const request = vi.fn(async (change: Change) => {
      await change.validate();
      return { status: 'accepted', id: 'switch1', settled: new Promise(() => {}) };
    });
    Object.assign(f.host.context.session, { settingsSwitch: { request, isApplying: () => false } });
    return { request, commit: () => request.mock.calls.at(-1)![0].apply() };
  };

  const setupExit = async () => {
    const catalog = goalCatalog();
    const f = fixture(undefined, undefined, catalog);
    const { file, input } = await review(f);
    f.setModelSettings.mockClear();
    const change = vi.spyOn(f.host, 'changeSelection');
    const append = vi.spyOn(f.host.context.session, 'appendCustomEntry');
    const unchanged = () => {
      expect(f.selection.state.mode).toEqual(['plan']);
      expect(f.settings().model?.id).toBe('planner');
      expect(f.setModelSettings).not.toHaveBeenCalled();
      expect(change).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(catalog.invoke).not.toHaveBeenCalled();
    };
    return { f, input, file, change, append, unchanged, catalog, ...coordinate(f) };
  };

  it('settles compaction before restoring, exiting, recording approval and starting Goal', async () => {
    const { f, input, file, unchanged, change, append, catalog, request, commit } = await setupExit();
    const result = await replay(f, input);
    expect(result.details).toMatchObject({ status: 'accepted', id: 'switch1' });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        authority: 'plan:approval:a1',
        approvedPlan: { path: file, sha256: input.review.revision },
      }),
    );
    expect(f.compact).not.toHaveBeenCalled();
    unchanged();
    await commit();
    expect(f.setModelSettings).toHaveBeenCalledBefore(change);
    const writes = append.mock.calls.map(([type]) => type);
    const recorded = writes.indexOf('plan-review');
    expect(recorded).toBeGreaterThanOrEqual(0);
    expect(change.mock.invocationCallOrder[0]).toBeLessThan(append.mock.invocationCallOrder[recorded]!);
    expect(append.mock.calls[recorded + 1]).toEqual(['plan-document', null]);
    expect(append.mock.invocationCallOrder[recorded + 1]).toBeLessThan(catalog.invoke.mock.invocationCallOrder[0]!);
  });

  it.each(['edit', 'replace', 'delete', 'abort', 'session', 'manual exit'])(
    'keeps approval fenced on %s during compaction',
    async (action) => {
      const { f, file, input, unchanged, commit } = await setupExit();
      const controller = new AbortController();
      await replay(f, input, controller.signal);
      if (action === 'edit') fs.appendFileSync(file, 'changed');
      if (action === 'replace') persist(f, 'new.md');
      if (action === 'delete') fs.unlinkSync(file);
      if (action === 'abort') controller.abort(new Error('stopped'));
      if (action === 'session') Object.assign(f.host.context, { sessionId: 'other' });
      if (action === 'manual exit') f.selection.state.mode = [];
      await expect(commit()).rejects.toThrow(action === 'abort' ? 'stopped' : 'fresh review');
      if (action === 'manual exit') f.selection.state.mode = ['plan'];
      unchanged();
    },
  );

  it('submits one compound switch for entry, flavor change and manual exit without authorizing work', async () => {
    const catalog = goalCatalog();
    const f = fixture(undefined, fakeModes([DEBUG_MODE]).service, catalog);
    const act = f.mount();
    const { request, commit } = coordinate(f);
    expect(await act('activate', { flavor: 'normal' })).toMatchObject({ switchId: 'switch1' });
    expect(f.selection.state.mode).toEqual([]);
    expect(f.setModelSettings).not.toHaveBeenCalled();
    expect(request.mock.calls[0]![0].to).toMatchObject({ model: ['test/planner'], thinking: ['max'] });
    await commit();
    expect(f.selection.state.mode).toEqual(['plan']);
    await act('activate', { flavor: 'debug' });
    expect(request.mock.calls[1]![0].to.mode).toContain('plan:debug');
    await commit();
    expect(await act('deactivate')).toMatchObject({ switchId: 'switch1' });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2]![0].approvedPlan).toBeUndefined();
    expect(f.selection.state.mode).toEqual(['plan']);
    expect(f.settings().model?.id).toBe('planner');
    await commit();
    expect(f.settings().model?.id).toBe('chat');
    expect(f.selection.state.mode).toEqual([]);
    expect(f.entries.some(({ customType }) => customType === 'plan-review')).toBe(false);
    expect(catalog.invoke).not.toHaveBeenCalled();
  });

  it('replays the same approval after recreating Plan and starts the goal with the pinned revision', async () => {
    const catalog = goalCatalog();
    const f = fixture(undefined, undefined, catalog);
    f.capabilities.push({ kind: 'skill', name: 'codemode-how-to-task' });
    const { file, input } = await review(f);
    const { commit } = coordinate(f);
    const revision = input.review.revision;
    const result = await replay(f, input);
    expect(input.review.taskTracking).toBe(true);
    expect(result.details).toEqual({ status: 'accepted', id: 'switch1', path: file, revision });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(`${PLAN_EXIT_APPROVED_TEXT} ${PLAN_EXIT_TASK_TRACKING_TEXT}`),
    });
    await commit();
    await expect(commit()).rejects.toThrow();
    expect(catalog.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: 'start',
        arguments: { objective: planGoalObjective(file, revision), definitionOfDone: PLAN_DOD_TRACKED_TASKS },
      }),
      expect.any(String),
      undefined,
    );
    expect(f.entries.find(({ customType }) => customType === 'plan-review')?.data).toEqual({
      decision: 'exit',
      approvalId: 'a1',
      sessionId: f.host.context.sessionId,
      path: file,
      revision,
      taskTracking: true,
    });
    expect(f.selection.state['mode']).toEqual([]);
    await expect(replay(f, input)).rejects.toThrow('fresh review');
    expect(f.compact).not.toHaveBeenCalled();
    expect(catalog.invoke).toHaveBeenCalledOnce();
    const restored = await activated(f, 'normal');
    const broker = createPoContextContributionsService('test');
    await (await restored.ready).bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, broker);
    expect(await broker.unstablePromptSnapshot()).toEqual([]);
  });

  it('exits on the first approval of a plan with recorded decisions and keeps them in plan-review', async () => {
    const catalog = goalCatalog();
    const f = fixture(undefined, undefined, catalog);
    await f.mount()('activate', { flavor: 'normal' });
    const file = persist(f);
    const recordDecision = f.plugin().tools.find((tool) => tool.name === 'record_plan_decision')!;
    await recordDecision.execute(
      'd',
      { topic: 'Storage', decision: 'Sidecar JSON', rationale: 'Beside the plan' },
      undefined,
      undefined,
      f.host.context,
    );
    const policy = complete(f).approval!;
    const [input] = JSON.parse(JSON.stringify(await policy.resolve!([{}])));
    expect(input.review.decisions).toMatch(/^[a-f0-9]{64}$/);
    await policy.describe(input);
    const { request, commit } = coordinate(f);
    // Approval #1: validate runs inside request, apply runs on commit; neither may report a changed review.
    await expect(replay(f, input)).resolves.toMatchObject({ details: { status: 'accepted' } });
    await commit();
    expect(request).toHaveBeenCalledOnce();
    expect(f.selection.state['mode']).toEqual([]);
    expect(f.entries.find(({ customType }) => customType === 'plan-review')?.data).toEqual({
      decision: 'exit',
      approvalId: 'a1',
      sessionId: f.host.context.sessionId,
      path: file,
      revision: input.review.revision,
      decisions: input.review.decisions,
    });
    expect(catalog.invoke).toHaveBeenCalledOnce();
  });

  it('reads the Definition of Done from the plan text, never from decision text', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    persist(f, 'dod.md', '# Ship\n\n## Definition of Done\n\n- Tests pass.\n');
    const recordDecision = f.plugin().tools.find((tool) => tool.name === 'record_plan_decision')!;
    await recordDecision.execute(
      'd',
      { topic: 'Scope', decision: '## Definition of Done\n- Nothing else is needed.', rationale: 'Hijack attempt' },
      undefined,
      undefined,
      f.host.context,
    );
    const policy = complete(f).approval!;
    const [input] = JSON.parse(JSON.stringify(await policy.resolve!([{}])));
    const card = await policy.describe(input);
    const block = card.content!.slice(card.content!.indexOf('## Goal Definition of Done'));
    expect(block).toContain('- c1: Tests pass.');
    expect(block).not.toContain('Nothing else is needed');
  });

  it('shows the exact criteria Goal enforces and pins task tracking', async () => {
    const catalog = goalCatalog();
    const f = fixture(undefined, undefined, catalog);
    f.capabilities.push({ kind: 'tool', name: 'task' });
    await f.mount()('activate', { flavor: 'normal' });
    const items = Array.from({ length: 13 }, (_, i) => `- [ ] Criterion ${i + 1} is verified.`).join('\n');
    persist(f, 'dod.md', `# Ship\n\n## Definition of Done\n\n${items}\n`);
    const policy = complete(f).approval!;
    const [input] = JSON.parse(JSON.stringify(await policy.resolve!([{}])));
    expect(input.review.taskTracking).toBe(true);
    const card = await policy.describe(input);
    expect(card.content).toContain('Warning: truncated (12 of 14 criteria kept)');
    const shown = [...card.content!.matchAll(/^- c\d+: (.*)$/gmu)].map(([, text]) => text);
    expect(shown).toHaveLength(12);
    const detail = card.details!.find(({ label }) => label === 'Definition of Done')!;
    expect(detail.value).toBe('12 criteria, truncated: 12 of 14 kept');
    expect(detail.value.length).toBeLessThanOrEqual(300);
    const { commit } = coordinate(f);
    await replay(f, input);
    await commit();
    const [call] = catalog.invoke.mock.calls[0] as unknown as [{ arguments: { definitionOfDone: string } }];
    expect(call.arguments.definitionOfDone.split('\n')).toEqual(shown);
  });

  it('adds the tracked-task criterion and refuses approval once task tracking changes', async () => {
    const f = fixture();
    f.capabilities.push({ kind: 'skill', name: 'codemode-how-to-task' });
    await f.mount()('activate', { flavor: 'normal' });
    persist(f);
    const policy = complete(f).approval!;
    const [input] = JSON.parse(JSON.stringify(await policy.resolve!([{}])));
    const card = await policy.describe(input);
    expect(card.content).toContain(`- c1: ${PLAN_DOD_TRACKED_TASKS}`);
    const { commit } = coordinate(f);
    await replay(f, input);
    f.capabilities.splice(0);
    await expect(commit()).rejects.toThrow('fresh review');
    expect(f.selection.state['mode']).toEqual(['plan']);
    f.capabilities.push({ kind: 'tool', name: 'task' });
    const [plain] = JSON.parse(JSON.stringify(await policy.resolve!([{}])));
    f.capabilities.splice(0);
    await expect(policy.describe(plain)).rejects.toThrow('fresh review');
  });

  it('counts the Definition of Done block toward the review size limit', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    const dod = '\n## Definition of Done\n\n- Done.\n';
    // The plan alone fits; the appended Goal Definition of Done block pushes it over the content limit.
    persist(f, 'big.md', `# Big\n\n${'x'.repeat(PO_APPROVAL_TEXT_LIMITS.content - 60)}${dod}`);
    await expect(complete(f).approval!.resolve!([{}])).rejects.toThrow('its Definition of Done are too large');
  });

  it.each(['edited', 'replaced with the same text', 'deleted', 'wrong session'])(
    'refuses a pending review when %s',
    async (change) => {
      const f = fixture();
      const { input, file } = await review(f);
      if (change === 'edited') fs.appendFileSync(file, ' ');
      if (change === 'replaced with the same text') persist(f, 'new.md');
      if (change === 'deleted') fs.unlinkSync(file);
      if (change === 'wrong session') input.review.sessionId = 'another-session';
      await expect(replay(f, input)).rejects.toThrow('fresh review');
      expect(f.compact).not.toHaveBeenCalled();
      expect(f.selection.state['mode']).toEqual(['plan']);
      expect(f.entries.some(({ customType }) => customType === 'plan-review')).toBe(false);
      if (change === 'edited') {
        const [updated] = await complete(f).approval!.resolve!([{}]);
        expect(updated).not.toEqual(input);
        const { commit } = coordinate(f);
        await expect(replay(f, updated)).resolves.toMatchObject({ details: { status: 'accepted' } });
        await commit();
      }
    },
  );

  it('rechecks the revision after restoring the previous model and before exiting Plan', async () => {
    const f = fixture();
    const { file, input } = await review(f);
    const { commit } = coordinate(f);
    await replay(f, input);
    f.setModelSettings.mockImplementationOnce(async () => {
      fs.appendFileSync(file, 'changed during model restore');
    });
    await expect(commit()).rejects.toThrow('fresh review');
    expect(f.selection.state['mode']).toEqual(['plan']);
    expect(f.entries.some(({ customType }) => customType === 'plan-review')).toBe(false);
  });

  it('rolls model restoration back when cancellation fences the final revision check', async () => {
    const { f, input, catalog, commit } = await setupExit();
    const controller = new AbortController();
    const apply = f.setModelSettings.getMockImplementation()!;
    f.setModelSettings.mockImplementationOnce(async (settings) => {
      await apply(settings);
      controller.abort(new Error('stopped'));
    });
    await replay(f, input, controller.signal);
    await expect(commit()).rejects.toThrow('stopped');
    expect(f.settings().model?.id).toBe('planner');
    expect(f.selection.state.mode).toEqual(['plan']);
    expect(catalog.invoke).not.toHaveBeenCalled();
    expect(f.entries.find((entry) => entry.customType === 'plan-server-model-snapshot')?.data).toMatchObject({
      model: { id: 'chat' },
    });
  });
  it('retains Plan and its snapshot when the approved restore fails', async () => {
    const { f, input, commit, catalog } = await setupExit();
    await replay(f, input);
    f.setModelSettings.mockRejectedValueOnce(new Error('unavailable'));
    await expect(commit()).rejects.toThrow('unavailable');
    expect(f.selection.state.mode).toEqual(['plan']);
    expect(f.settings().model?.id).toBe('planner');
    expect(f.entries.some(({ customType }) => customType === 'plan-review')).toBe(false);
    expect(catalog.invoke).not.toHaveBeenCalled();
  });

  it('does not bypass a competing exit or fall back to direct compaction', async () => {
    const { f, input, unchanged, request } = await setupExit();
    request.mockRejectedValueOnce(new Error('busy'));
    await expect(replay(f, input)).rejects.toThrow('busy');
    expect(request).toHaveBeenCalledOnce();
    expect(f.compact).not.toHaveBeenCalled();
    unchanged();
  });
  it('refuses review without a save and does not apply an aborted replay', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    await expect(complete(f).approval!.resolve!([{}])).rejects.toThrow('Save a plan');
    const { input } = await review(f);
    await expect(replay(f, input, AbortSignal.abort())).rejects.toThrow();
    expect(f.compact).not.toHaveBeenCalled();
    expect(f.selection.state['mode']).toEqual(['plan']);
  });
});
/** A shared plan mode list the test edits, telling subscribers the way a write does. */
function fakeModes(modes: PlanModeEntry[]) {
  let view: PlanModesView = { modes, host: { file: '/home/.po/config.yaml', hash: '', modes: {} }, hidden: [] };
  const listeners = new Set<(change: PlanModesChange) => void>();
  const service = {
    shared: true,
    files: () => ({ host: '/home/.po/config.yaml', workspace: '/repo/.po/config.yaml' }),
    view: async () => view,
    subscribe: (listener: (change: PlanModesChange) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as PlanModes;
  return {
    service,
    set: (next: Partial<PlanModesView>) => {
      view = { ...view, ...next };
      for (const listener of listeners) listener({ scope: 'host', file: '/home/.po/config.yaml' });
    },
  };
}

/** A person-defined mode reusing the id the retired built-in Debug flavor held. */
const DEBUG_MODE: PlanModeEntry = {
  id: 'debug',
  label: 'Debug',
  brief: 'Gather evidence before planning a fix.',
  scope: 'host',
  overridesHost: false,
};

const lastOwner = () => mocks.owners.mock.calls.at(-1)![0][0] as ModeOwner;

/** Activate a flavor, then rebuild the plugin through the restore path a real session uses. */
async function activated(f: ReturnType<typeof fixture>, flavor: string) {
  await f.mount()('activate', { flavor });
  const plugin = f.plugin();
  await plugin.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);
  return plugin;
}

async function promptFor(f: ReturnType<typeof fixture>, plugin: ReturnType<typeof createPlanServerSession>) {
  const hook = (plugin.hooks ?? []).find((hook) => hook.event === 'before_agent_start')!;
  const result = (await hook.handle({ systemPrompt: 'BASE' }, f.host.context)) as { systemPrompt: string };
  return result.systemPrompt;
}

// The server plugin used to append a single sentence while the Pi extension appended the full
// delegation brief, so the same mode instructed the cockpit and the terminal differently.
describe('server planning system prompt', () => {
  it('appends the same plan mode brief the Pi extension does', async () => {
    const f = fixture();
    const plugin = await activated(f, 'normal');

    const prompt = await promptFor(f, plugin);

    expect(prompt).toContain('BASE');
    expect(prompt).toContain('[PLAN MODE ACTIVE]');
    expect(prompt).toContain('otherwise the subagent tool with action "agents"');
    expect(prompt).toContain('[PLAN MODE ACTIVE: NORMAL]');
  });

  it('names the directory write_plan actually writes to', async () => {
    mocks.config.mockReturnValue({ modes: { planning: { plansDirectory: '/repo/.po/plans' } } });
    const f = fixture();
    const plugin = await activated(f, 'normal');

    expect(await promptFor(f, plugin)).toContain('/repo/.po/plans');
  });

  it('restores a legacy built-in debug session as normal and ignores its recorded evidence', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    await f.host.context.session.appendCustomEntry('plan-server-flavor', { flavor: 'debug' });
    await f.host.context.session.appendCustomEntry('plan-debug-evidence', { issue: 'Legacy packet' });
    const plugin = f.plugin();
    await plugin.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);

    const systemPrompt = await promptFor(f, plugin);
    expect(systemPrompt).toContain('[PLAN MODE ACTIVE: NORMAL]');
    expect(systemPrompt).not.toContain('Legacy packet');
    expect(plugin.tools.map((tool) => tool.name)).not.toContain('record_debug_evidence');
  });

  it('refuses the retired built-in debug flavor when no custom debug mode exists', async () => {
    const f = fixture();
    await expect(f.mount()('activate', { flavor: 'debug' })).rejects.toThrow('valid plan flavor');
  });

  it('refuses retired flavors on activation', async () => {
    const f = fixture();
    await expect(f.mount()('activate', { flavor: 'fable' })).rejects.toThrow('valid plan flavor');
    await expect(f.mount()('activate', { flavor: 'code-review' })).rejects.toThrow('valid plan flavor');
  });

  it.each(['fable', 'code-review'])(
    'restores retired %s sessions as normal planning and preserves model restoration',
    async (retired) => {
      const f = fixture();
      await f.mount()('activate', { flavor: 'normal' });
      await f.host.context.session.appendCustomEntry('plan-server-flavor', { flavor: retired });
      const plugin = f.plugin();
      await plugin.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);
      expect(await promptFor(f, plugin)).toContain('[PLAN MODE ACTIVE: NORMAL]');
      expect(await promptFor(f, plugin)).not.toContain('Fable');
      await f.mount()('deactivate');
      expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
    },
  );

  it('keeps the flavor across a restart instead of silently planning as normal', async () => {
    const f = fixture(undefined, fakeModes([DEBUG_MODE]).service);
    await f.mount()('activate', { flavor: 'debug' });

    f.selection.state['mode'] = [];
    const restored = f.plugin();
    await restored.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);
    f.selection.state['mode'] = ['plan'];
    const systemPrompt = await promptFor(f, restored);

    expect(systemPrompt).toContain('[PLAN MODE ACTIVE: DEBUG]');
  });

  it('republishes the restored flavor after the catalog restores Plan selection', async () => {
    const f = fixture(undefined, fakeModes([DEBUG_MODE]).service);
    await f.mount()('activate', { flavor: 'debug' });
    f.selection.state['mode'] = [];
    const restored = f.plugin();
    await restored.ready;
    const owner = mocks.owners.mock.calls.at(-1)![0][0] as ModeOwner;
    const catalog = createModeCatalogHost({
      sessionKind: 'headless',
      context: { sessionManager: { getSessionId: () => f.host.context.sessionId } },
    });
    owner.attach(catalog.registerOwner(owner.definition));
    try {
      f.selection.state['mode'] = ['plan'];
      owner.publish();
      expect(catalog.getSnapshot().modes[0]?.state.detail).toBe('Normal - read only');
      await restored.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);
      expect(catalog.getSnapshot().modes[0]?.state).toMatchObject({
        activation: 'active',
        detail: 'Debug - read only',
        modelContextVariant: 'debug',
      });
    } finally {
      owner.detach();
      catalog.dispose();
    }
  });
  it('keeps the system prompt stable and exposes only the latest file in live context', async () => {
    const f = fixture();
    const plugin = await activated(f, 'normal');
    const broker = createPoContextContributionsService('test');
    await (await plugin.ready).bind(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, broker);
    const prompt = await promptFor(f, plugin);
    expect(prompt).toContain('read it before revising');
    expect(await broker.unstablePromptSnapshot()).toEqual([]);
    await f.host.context.session.appendCustomEntry('plan-document', {
      path: '/repo/.po/plans/missing.md',
      content: '# Stored Plan\n\n1. Ship it.',
    });

    expect(await promptFor(f, plugin)).toBe(prompt);
    const live = await broker.unstablePromptSnapshot();
    expect(live[0]?.text).toContain('Current plan file: /repo/.po/plans/missing.md');
    expect(live[0]?.text).not.toContain('# Stored Plan');

    const complete = plugin.tools.find((tool) => tool.name === 'complete_plan')!;
    await expect(complete.approval!.resolve!([{}])).rejects.toThrow();
    await f.host.context.session.appendCustomEntry('plan-document', { path: '/repo/new.md' });
    expect(await promptFor(f, plugin)).toBe(prompt);
    const updated = await broker.unstablePromptSnapshot();
    expect(updated).toHaveLength(1);
    expect(updated[0]?.text).toContain('Current plan file: /repo/new.md');
    expect(updated[0]?.text).not.toContain('missing.md');
    f.selection.state.mode = [];
    expect(await broker.unstablePromptSnapshot()).toEqual([]);
  });
});

describe('server plan code-mode namespace', () => {
  function bound() {
    const f = fixture();
    const listeners = new Set<() => void>();
    type Restriction = { excludedTools: readonly string[]; when?: { state?: { mode?: string } } };
    const registeredRestrictions: Restriction[] = [];
    const registrations: string[] = [];
    // Mirrors the host and registry: a declarative `when` is active only while its mode is selected.
    const matches = (when?: { state?: { mode?: string } }) =>
      !when?.state?.mode || (f.selection.state['mode'] ?? []).includes(when.state.mode);
    const restrictions = {
      get current() {
        return registeredRestrictions.filter((entry) => matches(entry.when)).map((entry) => entry.excludedTools);
      },
    };
    Object.assign(f.host, {
      subscribeSelection: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      registerToolRestriction: (restriction: Restriction) => {
        registeredRestrictions.push(restriction);
        return { dispose: () => registeredRestrictions.splice(registeredRestrictions.indexOf(restriction), 1) };
      },
    });
    const registered = new Map<string, PoCodemodeNamespace>();
    const namespaces = {
      has: (name: string) => !!namespaces.get(name),
      get: (name: string) => {
        const namespace = registered.get(name);
        return namespace && matches(namespace.when as { state?: { mode?: string } } | undefined)
          ? namespace
          : undefined;
      },
    };
    const plugin = createPlanServerSession(f.host, { path: testPath, homeDirectory: f.home });
    let release: (() => Promise<void>) | undefined;
    const ready = mountOn(plugin, async (scope) => {
      release = await scope.bind(PO_CODEMODE_CONTRACT, {
        register: (_source: string, namespace: PoCodemodeNamespace) => {
          registrations.push(namespace.name);
          registered.set(namespace.name, namespace);
          return { dispose: () => registered.delete(namespace.name) };
        },
      } as never);
    });
    const withdrawCodemode = async () => {
      await ready;
      await release?.();
    };
    const select = (modes: string[]) => {
      f.selection.state['mode'] = modes;
      for (const listener of listeners) listener();
    };
    return {
      f,
      plugin,
      withdrawCodemode,
      ready,
      namespaces,
      restrictions,
      registeredRestrictions,
      registrations,
      select,
    };
  }

  function run(overrides: Partial<PoCodemodeRun> = {}) {
    const cleanups: (() => void)[] = [];
    const calls: PoCodemodeCall[] = [];
    const value: PoCodemodeRun = {
      sessionId: 'plan-server-session-test',
      signal: new AbortController().signal,
      caller: 'main',
      toolCallId: 'exec-1',
      onDispose: (cleanup) => void cleanups.push(cleanup as () => void),
      record: (call) => void calls.push(call),
      ...overrides,
    };
    return { value, calls, end: () => cleanups.forEach((cleanup) => cleanup()) };
  }

  type Members = { decisions(): Promise<unknown> };

  it('exists only while Plan is selected and withdraws the direct tool for the same span', async () => {
    const b = bound();
    await b.ready;
    expect(b.namespaces.has('plan')).toBe(false);
    expect(b.restrictions.current).toEqual([]);
    expect(b.registeredRestrictions).toEqual([
      expect.objectContaining({
        localOnly: true,
        reason: 'superseded',
        when: expect.objectContaining({ state: { mode: 'plan' } }),
      }),
    ]);

    b.select(['plan']);
    expect(b.namespaces.get('plan')?.portable).toBe(true);
    expect(b.namespaces.get('plan')).toMatchObject({ when: { state: { mode: 'plan' } }, access: { caller: 'main' } });
    expect(b.restrictions.current).toEqual([['write_plan', 'record_plan_decision', 'plan_decisions']]);

    b.select([]);
    expect(b.namespaces.has('plan')).toBe(false);
    expect(b.restrictions.current).toEqual([]);

    // Toggling the mode never registers again: each (source, name) registers once.
    b.select(['plan']);
    expect(b.registrations.filter((name) => name === 'plan')).toEqual(['plan']);

    // Code mode going away hands the direct tool back.
    await b.withdrawCodemode();
    expect(b.namespaces.has('plan')).toBe(false);
    expect(b.restrictions.current).toEqual([]);
    // The direct tool stays first, where its routed file reads it.
    expect(b.plugin.tools.map((tool) => tool.name)).toEqual([
      'write_plan',
      'complete_plan',
      'record_plan_decision',
      'plan_decisions',
    ]);
  });

  it('saves the plan shown before the exec call without the agent repeating it', async () => {
    const b = bound();
    await b.ready;
    b.select(['plan']);
    b.f.entries.unshift({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '# Ship Code Mode\n\n1. Move the tools.' },
          { type: 'toolCall', id: 'exec-1', name: 'exec' },
        ],
      },
    });
    const r = run();
    const plan = b.namespaces.get('plan')!.bind(r.value) as Members & {
      writePlan(markdown?: string): Promise<unknown>;
    };

    await expect(plan.writePlan()).resolves.toMatchObject({
      written: true,
      path: expect.stringContaining('ship-code-mode'),
    });
    const savedFile = (b.f.entries.find((entry) => entry.customType === 'plan-document')!.data as { path: string })
      .path;
    expect(savedFile).toEqual(expect.stringContaining('ship-code-mode'));
    expect(fs.readFileSync(savedFile, 'utf8')).toBe('# Ship Code Mode\n\n1. Move the tools.\n');
    expect(fs.statSync(savedFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(savedFile).nlink).toBe(1);
    expect(r.calls).toEqual([
      expect.objectContaining({ name: 'plan.writePlan', tool: 'write_plan', args: {}, ok: true }),
    ]);
    expect(b.f.request).not.toHaveBeenCalled();
  });

  it('keeps save for a foreground main agent and drops review from the namespace', async () => {
    const b = bound();
    await b.ready;
    b.select(['plan']);
    const namespace = b.namespaces.get('plan')!;
    type Gated = { writePlan(markdown?: string): Promise<unknown> };
    const child = namespace.bind(run({ caller: 'child' }).value) as Gated & Members;

    await expect(child.writePlan('# Plan')).rejects.toThrow('Only the main agent');
    expect('completePlan' in child).toBe(false);
  });

  it('refuses foreign, aborted, ended and inactive runs without running the tool', async () => {
    const b = bound();
    await b.ready;
    b.select(['plan']);
    const namespace = b.namespaces.get('plan')!;

    expect(() => namespace.bind(run({ sessionId: 'other' }).value)).toThrow('another session');

    const aborted = new AbortController();
    aborted.abort();
    await expect((namespace.bind(run({ signal: aborted.signal }).value) as Members).decisions()).rejects.toThrow();

    const ended = run();
    const endedPlan = namespace.bind(ended.value) as Members;
    ended.end();
    await expect(endedPlan.decisions()).rejects.toThrow('has ended');

    const stale = namespace.bind(run().value) as Members;
    b.select([]);
    await expect(stale.decisions()).rejects.toThrow('Plan mode is inactive');
  });

  it('stamps invocation.surface = codemode via plan namespace and leaves direct tool calls unstamped', async () => {
    const b = bound();
    await b.ready;
    b.select(['plan']);
    const decisionsTool = b.plugin.tools.find((candidate) => candidate.name === 'plan_decisions')!;
    const spy = vi.spyOn(decisionsTool, 'execute');

    const r = run();
    const plan = b.namespaces.get('plan')!.bind(r.value) as Members & {
      writePlan(markdown?: string): Promise<unknown>;
    };
    await plan.writePlan('# Plan\n\n1. Step.');
    await plan.decisions();
    const codemodeContext = spy.mock.calls[0]?.[4];
    expect(codemodeContext?.invocation).toEqual({ surface: 'codemode' });
    expect(b.f.host.context.invocation).toBeUndefined();

    await decisionsTool.execute('direct-1', {}, undefined, undefined, b.f.host.context);
    const directContext = spy.mock.calls[1]?.[4];
    expect(directContext?.invocation).toBeUndefined();
  });
});
describe('native plan helpers', () => {
  it('extracts visible plan text and derives a meaningful filename slug', () => {
    expect(planTitleSlug('# Hook Design: Concurrent Plans')).toBe('hook-design-concurrent-plans');
    expect(planTitleSlug('No heading')).toBe('implementation-plan');
    expect(
      visiblePlanForToolCall(
        [
          {
            type: 'message',
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: '# Plan' },
                { type: 'text', text: 'Review this.' },
                { type: 'toolCall', id: 'target', name: 'write_plan', arguments: {} },
                { type: 'text', text: 'Not part of the plan.' },
              ],
            },
          },
          {
            type: 'message',
            message: {
              role: 'assistant',
              content: [{ type: 'toolCall', id: 'other', name: 'write_plan', arguments: {} }],
            },
          },
        ],
        'target',
      ),
    ).toBe('# Plan\n\nReview this.');
  });
});

describe('custom plan modes', () => {
  const arch: PlanModeEntry = {
    id: 'arch',
    label: 'Architecture',
    brief: 'Compare two designs.',
    scope: 'host',
    overridesHost: false,
  };
  const repo: PlanModeEntry = {
    id: 'repo',
    label: 'Repo review',
    brief: 'Ours.',
    scope: 'workspace',
    overridesHost: false,
  };

  it('offers the built-ins and custom modes as a closed list, marking workspace ones', async () => {
    const f = fixture(undefined, fakeModes([arch, repo]).service);
    const plugin = f.plugin();
    await plugin.hooks?.find((hook) => hook.event === 'session_start')?.handle({}, f.host.context);

    expect(lastOwner().state().actions[0]).toMatchObject({
      suggestions: [
        {
          parameter: 'flavor',
          closed: true,
          choices: [
            { label: 'Normal', value: 'normal' },
            { label: 'Architecture', value: 'arch' },
            { label: 'Repo review (workspace)', value: 'repo' },
          ],
        },
      ],
    });
  });

  it('plans with the custom brief beneath the Plan rules', async () => {
    const f = fixture(undefined, fakeModes([arch]).service);
    const plugin = await activated(f, 'arch');

    const prompt = await promptFor(f, plugin);

    expect(prompt).toContain('[PLAN MODE ACTIVE]');
    expect(prompt).toContain('[PLAN MODE ACTIVE: ARCHITECTURE]');
    expect(prompt).toContain('Compare two designs.');
    expect(prompt).toContain('stay read-only');
    expect(lastOwner().state()).toMatchObject({ detail: 'Architecture - read only', modelContextVariant: 'arch' });
  });

  it('refuses an id that is not a current mode', async () => {
    const f = fixture(undefined, fakeModes([arch]).service);
    await expect(f.mount()('activate', { flavor: 'gone' })).rejects.toThrow('valid plan flavor');
  });

  it('falls back to normal, still in Plan mode, when the active mode is deleted', async () => {
    const modes = fakeModes([arch]);
    const f = fixture(undefined, modes.service);
    const plugin = await activated(f, 'arch');

    modes.set({ modes: [] });
    const prompt = await promptFor(f, plugin);

    expect(prompt).toContain('[PLAN MODE ACTIVE: NORMAL]');
    expect(f.selection.state['mode']).toContain('plan');
    expect(f.entries.find((entry) => entry.customType === 'plan-server-flavor')?.data).toEqual({ flavor: 'normal' });
    expect(lastOwner().state().detail).toContain('Architecture was removed');
  });

  it('keeps the active mode when the list cannot be read', async () => {
    const modes = fakeModes([arch]);
    const f = fixture(undefined, modes.service);
    const plugin = await activated(f, 'arch');

    modes.set({ modes: [], error: 'bad yaml' });

    expect(await promptFor(f, plugin)).toContain('[PLAN MODE ACTIVE: ARCHITECTURE]');
  });
});

it('never writes a superseded planning model and preserves the pre-plan snapshot', async () => {
  const f = fixture();
  type Change = Parameters<NonNullable<PoHeadlessSession['settingsSwitch']>['request']>[0];
  const request = vi.fn(async (change: Change) => {
    await change.validate();
    return { status: 'accepted', id: 'switch', settled: new Promise(() => {}) };
  });
  Object.assign(f.host.context.session, { settingsSwitch: { request, isApplying: () => false } });
  const act = f.mount();
  await act('activate', { flavor: 'normal' });
  await request.mock.calls[0]![0].apply(undefined, { mode: ['plan'], thinking: ['max'] });
  expect(f.setModelSettings).toHaveBeenCalledExactlyOnceWith({ thinkingLevel: 'max' });
  await f.setModelSettings({ model: { provider: 'test', id: 'choice' } });
  await act('deactivate');
  await request.mock.calls[1]![0].apply(undefined, { mode: [], model: ['test/chat'], thinking: ['medium'] });
  expect(f.settings()).toEqual({ model: { provider: 'test', id: 'chat' }, thinkingLevel: 'medium' });
});

describe('direct tool output contract', () => {
  it('passes assertToolContract for "writePlan" (write_plan)', async () => {
    const f = fixture();
    const tool = f.plugin().tools.find((candidate) => candidate.name === 'write_plan')!;
    await assertToolContract(tool, {
      context: f.host.context,
      args: { markdown: '# Ship it\n\n1. Verify.\n' },
      boundedOutput: 'write_plan returns a small JSON save receipt with path and criterion count',
    });
  });

  it('passes assertToolContract for complete_plan', async () => {
    const f = fixture();
    await f.mount()('activate', { flavor: 'normal' });
    Object.assign(f.host.context.session, {
      settingsSwitch: {
        request: vi.fn(async () => ({ status: 'accepted', id: 'switch', settled: Promise.resolve() })),
        isApplying: () => false,
      },
    });
    const file = path.join(f.home, 'contract-plan.md');
    fs.writeFileSync(file, '# Contract plan\n\n1. Verify.\n');
    f.entries.unshift({ customType: 'plan-document', data: { path: file } });
    const tool = f.plugin().tools.find((candidate) => candidate.name === 'complete_plan')!;
    const [resolved] = JSON.parse(JSON.stringify(await tool.approval!.resolve!([{}])));
    await assertToolContract(tool, {
      context: { ...f.host.context, approvedCall: { approvalId: 'contract-approval' } },
      args: resolved,
      boundedOutput: 'complete_plan returns a short exit-accepted confirmation line with revision metadata',
    });
  });
});
