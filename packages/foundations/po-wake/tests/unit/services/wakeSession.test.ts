import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import {
  PO_EPHEMERAL_FORK_CONTRACT,
  type ParentContextCursor,
  type EphemeralFork,
  type EphemeralForkOptions,
  type ForkResult,
  type PoEphemeralForkService,
} from '@agimon-ai/po-core/childSession';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHook, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_ENGINE_CONTRACT,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type PoIntelligenceAuthorityService,
  type PoIntelligenceEngineService,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { PO_LANG_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import type { PoServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { PROFILE_RUNTIME_CONTRACT } from '@agimon-ai/po-profile';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { WAKE_ADMISSION_CONTRACT, type WakeAdmission } from '../../../src/services/wake/type';
import { canonicalizeWakeOwnerPrincipal } from '../../../src/services/wakeDispositions';
import { bindWakeOpportunityStore, OWNER_REQUESTED_DAILY_MAX } from '../../../src/services/wakeOpportunityStore';
import type { WakeOpportunityStore } from '../../../src/services/wakeOpportunityStore/type';
import type { WakeRoot } from '../../../src/services/wakeRoot/type';
import { createWakeSessionState, mountWakeSession } from '../../../src/services/wakeSession';
import type { WakeSessionScope } from '../../../src/services/wakeSession/type';
import * as telemetry from '../../../src/services/wakeTelemetry';

/** A session scope whose bindings are fixed by name; `follow` attaches once to a bound value. */
function fakeScope(bindings: Record<string, unknown>): WakeSessionScope {
  const read = <T>(contract: PoServiceContract<T>) => bindings[contract.name] as T | undefined;
  return {
    resolve: read,
    follow: (contract, attach) => {
      const value = read(contract);
      const detach = value === undefined ? undefined : attach(value);
      return () => detach?.();
    },
  } as WakeSessionScope;
}

const owner = { workspaceId: 'workspace', sessionId: 'session' };
const invocation = { runExit: Effect.runPromiseExit };

function fixture(
  trustedAssistant: boolean,
  language = false,
  wakePeriodMs?: number,
  admission?: WakeAdmission,
  now?: () => number,
) {
  const hooks: PoHeadlessHook[] = [];
  const notify = vi.fn();
  const recovers: (() => Promise<void>)[] = [];
  let due: Parameters<WakeRoot['attach']>[2];
  const live = { trustedAssistant };
  const watchers = new Set<() => void>();
  const root: WakeRoot = {
    trustedAssistantSession: () => (live.trustedAssistant ? { wakePeriodMs } : undefined),
    attach: (_sessionId, recover, deliver) => (recovers.push(recover), (due = deliver), () => undefined),
    watch: (_sessionId, listener) => (watchers.add(listener), () => watchers.delete(listener)),
    wakeSoon: async () => undefined,
    sessionChanged: vi.fn(),
    schedule: vi.fn(),
    cancel: vi.fn(),
    planned: vi.fn(async () => undefined),
    plan: vi.fn(async () => true),
    dropModelPlan: vi.fn(async () => undefined),
    deadlines: vi.fn(async () => []),
    planner: vi.fn(async () => ({})),
    setPlanner: vi.fn(async () => undefined),
    evaluator: vi.fn(async () => ({})),
    setEvaluator: vi.fn(async () => undefined),
  };
  // No session store: every wake run reports itself unavailable, which the session must surface.
  const namespaces: string[] = [];
  const agent = {
    context: { session: undefined, client: { notify }, selection: { state: {} } },
    subscribeSelection: () => () => undefined,
    registerHook: (hook: PoHeadlessHook) => (hooks.push(hook), { dispose: vi.fn() }),
  } as unknown as PoHeadlessHostService;
  const state = createWakeSessionState(agent, root, owner, now, invocation);
  const ready = vi.fn(async () => ({ status: 'done' as const }));
  const selection = { generation: 1, signal: new AbortController().signal, profileName: 'work' };
  const codemode = {
    register: (_owner: string, namespace: { name: string }) => (
      namespaces.push(namespace.name),
      { dispose: () => namespaces.splice(namespaces.indexOf(namespace.name), 1) }
    ),
  };
  const scope = fakeScope({
    [PROFILE_RUNTIME_CONTRACT.name]: { readSelection: () => selection, ready },
    [PO_CODEMODE_CONTRACT.name]: codemode,
    [WAKE_ADMISSION_CONTRACT.name]: admission,
    ...(language ? { [PO_LANG_CONTRACT.name]: { t: (_locale: unknown, key: string) => `zh:${key}` } } : {}),
  });
  const follow = scope.follow;
  let publishProfile!: (runtime?: unknown) => void;
  scope.follow = (contract, attach) => {
    if (contract.name !== PROFILE_RUNTIME_CONTRACT.name) return follow(contract, attach);
    let detach = follow(contract, attach);
    publishProfile = (runtime) => {
      detach();
      detach = fakeScope({ [contract.name]: runtime }).follow(contract, attach);
    };
    return () => detach();
  };
  const cleanups = state.services.map((service) => service(scope));
  const setTrustedAssistant = (next: boolean) => {
    live.trustedAssistant = next;
    for (const listener of watchers) listener();
  };
  return {
    state,
    hooks,
    notify,
    recovers,
    ready,
    cleanups,
    root,
    namespaces,
    setTrustedAssistant,
    watchers,
    due,
    publishProfile,
  };
}

it('refuses recovery and delivery without readiness or retry when host authority is gone', async () => {
  const admission = { authorize: vi.fn(async () => false), submit: vi.fn(async () => false as const) };
  const f = fixture(true, false, undefined, admission);
  await f.recovers[0]!();
  expect(await f.due!({} as never, async () => true)).toEqual({});
  expect(f.ready).not.toHaveBeenCalled();
  expect(f.root.schedule).not.toHaveBeenCalled();
  expect(admission.submit).not.toHaveBeenCalled();
  for (const cleanup of f.cleanups) cleanup?.();
});

it('rechecks host authority after asynchronous profile readiness', async () => {
  const admission = {
    authorize: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    submit: vi.fn(async () => false as const),
  };
  const f = fixture(true, false, undefined, admission);
  expect(await f.due!({} as never, async () => true)).toEqual({});
  expect(f.ready).toHaveBeenCalledTimes(1);
  expect(admission.authorize).toHaveBeenCalledTimes(2);
  expect(admission.submit).not.toHaveBeenCalled();
  expect(f.root.schedule).not.toHaveBeenCalled();
  for (const cleanup of f.cleanups) cleanup?.();
});

it('registers a translated refusal notice for the host, including preboot refusal', async () => {
  let notify!: () => Promise<void>;
  const detach = vi.fn();
  const admission: WakeAdmission = {
    authorize: async () => false,
    submit: async () => false,
    onRefused: (handler) => {
      notify = handler;
      return detach;
    },
  };
  const f = fixture(true, true, undefined, admission);
  await notify();
  expect(f.notify).toHaveBeenCalledWith({ body: 'zh:wake.notice.unauthorized', level: 'warning' });
  for (const cleanup of f.cleanups) cleanup?.();
  expect(detach).toHaveBeenCalledOnce();
});

it('renders warning notices through the session translator', async () => {
  const f = fixture(true, true);
  await f.recovers[0]!();
  expect(f.notify).toHaveBeenCalledWith({ body: 'zh:wake.notice.unconfirmed', level: 'warning' });
  for (const cleanup of f.cleanups) cleanup?.();
  await f.state.onDispose();
});

it('registers providers, runs the settled hook after profile readiness and reports an unconfirmed wake', async () => {
  const f = fixture(true, false, 2 * 3_600_000);
  const records = f.state.value.records;
  const remove = records.register({
    source: 'test',
    records: async (_at, horizonMs) => [{ source: 'test', title: 'x', covers: horizonMs === 2 * 3_600_000 }],
  });
  expect(await f.state.value.read()).toMatchObject({ status: 'ok', records: [{ title: 'x', covers: true }] });
  remove();
  expect(await f.state.value.read()).toMatchObject({ status: 'ok', records: [] });

  const settled = f.hooks.find((hook) => hook.event === 'agent_settled')!;
  await settled.handle({ runId: 'run' }, {} as never);
  expect(f.ready).toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledWith({ body: 'Po could not confirm the assistant wake nudge.', level: 'warning' });

  await f.recovers[0]!();
  expect(f.notify).toHaveBeenCalledTimes(2);
  const started = f.hooks.find((hook) => hook.event === 'agent_start')!;
  await started.handle({}, {} as never);
  expect(f.notify).toHaveBeenCalledTimes(2);
  for (const cleanup of f.cleanups) cleanup?.();
  await f.state.onDispose();
  await settled.handle({ runId: 'run' }, {} as never);
  expect(f.notify).toHaveBeenCalledTimes(2);
});

it('mounts nothing on an ordinary session and follows its assistant designation', () => {
  const f = fixture(false);
  expect(f.hooks).toEqual([]);
  // wakeAdmin registers once with a declarative Help condition; the registry keeps it off outside Help.
  expect(f.namespaces).toEqual(['wakeAdmin', 'modelTiers', 'modelTierAdmin', 'prompts', 'promptAdmin']);
  // Records may register on an ordinary session, but wake never consults them until it is an assistant.
  const records = vi.fn(async () => []);
  f.state.value.records.register({ source: 'early', records });
  expect(f.recovers).toEqual([]);
  expect(f.state.value.isTrustedAssistant()).toBe(false);

  f.setTrustedAssistant(true);
  expect(f.hooks.map((hook) => hook.event)).toEqual(['agent_settled', 'agent_start', 'message_end']);
  expect([...f.namespaces].sort()).toEqual([
    'modelTierAdmin',
    'modelTiers',
    'promptAdmin',
    'prompts',
    'wake',
    'wakeAdmin',
  ]);
  expect(f.recovers).toHaveLength(1);

  f.setTrustedAssistant(false);
  expect(f.namespaces).toEqual(['wakeAdmin', 'modelTiers', 'modelTierAdmin', 'prompts', 'promptAdmin']);
  expect(records).not.toHaveBeenCalled();

  for (const cleanup of f.cleanups) cleanup?.();
  expect(f.watchers.size).toBe(0);
});

it('reads an unavailable provider as unavailable for /wake', async () => {
  const f = fixture(true);
  f.state.value.records.register({
    source: 'test',
    records: async () => Promise.reject(new Error('down')),
  });
  expect(await f.state.value.read()).toEqual({ status: 'unavailable', reason: 'down' });
});
it('plans a self wake only for a live assistant, under the applied profile', async () => {
  const assistant = fixture(true, false, undefined, undefined, () => 1_000);
  expect(await assistant.state.value.plan(300_000, 'check', 'agent')).toEqual({ at: 301_000, written: true });
  expect(assistant.root.plan).toHaveBeenCalledWith(owner, {
    at: 301_000,
    prompt: 'check',
    origin: 'agent',
    profile: 'work',
  });
  await assistant.state.onDispose();
  expect(await assistant.state.value.plan(300_000, 'check', 'agent')).toBeUndefined();
  const plain = fixture(false);
  expect(await plain.state.value.plan(300_000, 'check', 'agent')).toBeUndefined();
  expect(plain.root.plan).not.toHaveBeenCalled();
});

it('registers the wake namespace while code mode is bound', () => {
  const f = fixture(true);
  expect([...f.namespaces].sort()).toEqual([
    'modelTierAdmin',
    'modelTiers',
    'promptAdmin',
    'prompts',
    'wake',
    'wakeAdmin',
  ]);
  for (const cleanup of f.cleanups) cleanup?.();
  expect(f.namespaces).toEqual([]);
});

it('describes armed deadlines and the last outcome without any nudge text', async () => {
  const f = fixture(true);
  vi.mocked(f.root.deadlines).mockResolvedValue([
    { ...owner, slot: 'self', at: 9, requestId: 'r', prompt: 'private note', origin: 'model', profile: 'work' },
  ]);
  const outcome = { at: 7, kind: 'planner', status: 'planned' };
  const agent = {
    context: {
      session: { customSnapshot: async () => ({ available: true, entry: { data: outcome } }) },
      client: { notify: vi.fn() },
    },
  } as unknown as PoHeadlessHostService;
  const described = await createWakeSessionState(agent, f.root, owner, undefined, invocation).value.describe();
  expect(described).toEqual({
    trustedAssistant: true,
    period: { ms: 3_600_000, minMs: 900_000, maxMs: 3_600_000, source: 'default' },
    deadlines: [{ slot: 'self', at: 9, origin: 'model' }],
    last: outcome,
  });
  expect(JSON.stringify(described)).not.toContain('private note');
});

it('gates codemode-how-to-wake resource inside whileTrustedAssistant and re-arms reminder on profile runtime subscribe', async () => {
  const resources: string[] = [];
  const registerResource = vi.fn((resource: { name: string }) => {
    resources.push(resource.name);
    return {
      dispose: () => {
        const index = resources.indexOf(resource.name);
        if (index >= 0) resources.splice(index, 1);
      },
    };
  });
  const profileListeners = new Set<(snapshot: unknown) => void>();
  let wakePeriodMs = 3_600_000;
  const hooks: PoHeadlessHook[] = [];
  const watchers = new Set<() => void>();
  const live = { trustedAssistant: false };
  const root: WakeRoot = {
    trustedAssistantSession: () => (live.trustedAssistant ? {} : undefined),
    attach: () => () => undefined,
    watch: (_sessionId, listener) => (watchers.add(listener), () => watchers.delete(listener)),
    wakeSoon: async () => undefined,
    sessionChanged: vi.fn(),
    schedule: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    planned: vi.fn(async () => undefined),
    plan: vi.fn(async () => true),
    dropModelPlan: vi.fn(async () => undefined),
    deadlines: vi.fn(async () => []),
    planner: vi.fn(async () => ({})),
    setPlanner: vi.fn(async () => undefined),
    evaluator: vi.fn(async () => ({})),
    setEvaluator: vi.fn(async () => undefined),
  };
  const agent = {
    context: { session: undefined, client: { notify: vi.fn() }, selection: { state: {} } },
    subscribeSelection: () => () => undefined,
    registerHook: (hook: PoHeadlessHook) => (hooks.push(hook), { dispose: vi.fn() }),
    registerResource,
  } as unknown as PoHeadlessHostService;
  const state = createWakeSessionState(agent, root, owner, undefined, invocation);
  const scope = fakeScope({
    [PROFILE_RUNTIME_CONTRACT.name]: {
      readSelection: () => ({
        generation: 1,
        signal: new AbortController().signal,
        profileName: 'work',
        settings: { wake: { periodMs: wakePeriodMs } },
      }),
      readApplied: () => ({
        generation: 1,
        profileName: 'work',
        playbookHash: 'abc',
        settings: { wake: { periodMs: wakePeriodMs } },
      }),
      ready: vi.fn(async () => ({ status: 'done' as const })),
      subscribe: (listener: (snapshot: unknown) => void) => {
        profileListeners.add(listener);
        return () => profileListeners.delete(listener);
      },
    },
  });
  const cleanups = state.services.map((service) => service(scope));
  expect(resources).not.toContain('codemode-how-to-wake');

  live.trustedAssistant = true;
  for (const listener of watchers) listener();
  expect(resources).toContain('codemode-how-to-wake');

  // Profile runtime publication triggers immediate reminder re-arm when period changes.
  wakePeriodMs = 7_200_000;
  for (const listener of profileListeners) {
    listener({
      generation: 2,
      profileName: 'work',
      playbookHash: 'abc',
      settings: { wake: { periodMs: wakePeriodMs } },
    });
  }
  await vi.waitFor(() => expect(root.schedule).toHaveBeenCalledWith(owner, 'reminder', expect.any(Number), false));

  live.trustedAssistant = false;
  for (const listener of watchers) listener();
  expect(resources).not.toContain('codemode-how-to-wake');

  for (const cleanup of cleanups) cleanup?.();
  await state.onDispose();
});

it('rolls back earlier registrations in reverse even if one throws and waits for telemetry', async () => {
  const events: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const shutdown = vi.fn(() => held);
  const spy = vi
    .spyOn(telemetry, 'createWakeTelemetry')
    .mockReturnValue({ shutdown, decision: vi.fn(), delivery: vi.fn(), planner: vi.fn() });
  try {
    const agent = {
      context: {},
      registerResource: () => ({ dispose: () => events.push('resource') }),
      registerHook: (hook: PoHeadlessHook) => {
        if (hook.event === 'agent_start') throw new Error('hook failed');
        return {
          dispose: () => {
            events.push('hook');
            throw new Error('cleanup failed');
          },
        };
      },
    } as unknown as PoHeadlessHostService;
    const root = {
      trustedAssistantSession: () => ({}),
      watch: () => () => events.push('watch'),
    } as unknown as WakeRoot;
    const result = Effect.runPromiseExit(
      Effect.scoped(
        mountWakeSession(() => createWakeSessionState(agent, root, owner, undefined, invocation), fakeScope({})),
      ),
    ).then((exit) => {
      events.push('closed');
      return exit;
    });
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
    expect(events).toEqual(['hook', 'resource', 'watch']);
    release();
    expect((await result)._tag).toBe('Failure');
    expect(events.at(-1)).toBe('closed');
  } finally {
    release();
    spy.mockRestore();
  }
});

it('contains a failed warning delivery after an unavailable wake check', async () => {
  const f = fixture(true);
  f.notify.mockRejectedValueOnce(new Error('client disconnected'));
  await expect(f.recovers[0]!()).resolves.toBeUndefined();
  expect(f.notify).toHaveBeenCalledOnce();
  for (const cleanup of f.cleanups) cleanup?.();
  await f.state.onDispose();
});

it.each([false, true])('re-arms on a new profile runtime at generation one (gap: %s)', async (gap) => {
  const run = vi.spyOn(invocation, 'runExit');
  const f = fixture(true, false, undefined, undefined, () => 1000);
  const attach = (periodMs: number) => {
    const read = () => ({
      generation: 1,
      signal: new AbortController().signal,
      profileName: 'work',
      settings: { wake: { periodMs } },
    });
    f.publishProfile({
      readApplied: read,
      readSelection: read,
      ready: f.ready,
      subscribe: (listener: (snapshot: unknown) => void) => listener(read()),
    });
  };
  attach(3_600_000);
  if (gap) f.publishProfile();
  attach(7_200_000);
  await vi.waitFor(() => expect(f.root.schedule).toHaveBeenCalledWith(owner, 'reminder', 7_201_000, false));
  expect(f.root.schedule).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detached: true }));
  run.mockRestore();
  for (const cleanup of f.cleanups) cleanup?.();
  await f.state.onDispose();
});

it('re-arms on adaptive wake range changes and uses maxPeriodMs in describe and read', async () => {
  const f = fixture(true, false, undefined, undefined, () => 1000);
  const seenHorizons: number[] = [];
  f.state.value.records.register({
    source: 'test-provider',
    records: async (_at, horizonMs) => {
      seenHorizons.push(horizonMs);
      return [];
    },
  });
  let wakeSettings: { periodMs?: number; minPeriodMs?: number; maxPeriodMs?: number } = {
    periodMs: 3_600_000,
    minPeriodMs: 900_000,
    maxPeriodMs: 3_600_000,
  };
  let generation = 1;
  let listener: ((snapshot: unknown) => void) | undefined;
  const snapshot = () => ({
    generation,
    signal: new AbortController().signal,
    profileName: 'work',
    settings: { wake: wakeSettings },
  });
  f.publishProfile({
    readApplied: snapshot,
    readSelection: snapshot,
    ready: f.ready,
    subscribe: (next: (snap: unknown) => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  });

  // Changing only minPeriodMs must still trigger onProfilePeriodChanged.
  wakeSettings = { periodMs: 3_600_000, minPeriodMs: 1_800_000, maxPeriodMs: 3_600_000 };
  generation = 2;
  listener?.(snapshot());
  await vi.waitFor(() => expect(f.root.schedule).toHaveBeenCalledWith(owner, 'reminder', 3_601_000, false));

  // Changing maxPeriodMs (even with legacy periodMs unchanged) updates describe, read, and reminder schedule.
  wakeSettings = { periodMs: 3_600_000, minPeriodMs: 1_800_000, maxPeriodMs: 7_200_000 };
  generation = 3;
  listener?.(snapshot());
  await vi.waitFor(() => expect(f.root.schedule).toHaveBeenCalledWith(owner, 'reminder', 7_201_000, false));

  const described = await f.state.value.describe();
  expect(described.period).toEqual({ ms: 7_200_000, minMs: 1_800_000, maxMs: 7_200_000, source: 'profile' });

  await f.state.value.read();
  expect(seenHorizons).toEqual([7_200_000]);

  for (const cleanup of f.cleanups) cleanup?.();
  await f.state.onDispose();
});

function createLiveSessionFixture(options: {
  /** Host fast-tier choices the session's model tier service returns, read per wake. */
  tierChoices?: () => { model: string; thinking?: string }[];
  evaluatorSettings?: Record<string, unknown>;
  plannerSettings?: Record<string, unknown>;
  entries?: Record<string, unknown>[];
  journal?: { type: string; data: unknown }[];
  activity?: () => Promise<{ isIdle: boolean; hasPendingMessages: boolean; operationId?: string }>;
  openFork?: (opts?: EphemeralForkOptions) => Promise<EphemeralFork>;
  admission?: WakeAdmission;
  intelligenceEngine?: PoIntelligenceEngineService;
  intelligenceAuthority?: PoIntelligenceAuthorityService;
  opportunities?: WakeOpportunityStore;
  readExecutionState?: WakeRoot['readExecutionState'];
  now?: () => number;
  assistant?: { wakePeriodMs?: number; wakeMinPeriodMs?: number; wakeMaxPeriodMs?: number };
}) {
  const hooks: PoHeadlessHook[] = [];
  const notify = vi.fn();
  const admitted: { message: Record<string, unknown>; delivery?: string; requestId?: string }[] = [];
  const appended: { type: string; data: unknown }[] = options.journal ?? [];
  const entries = options.entries ?? [{ id: 1 as ParentContextCursor, type: 'message', role: 'user', text: 'hello' }];
  const evaluators: unknown[] = [];
  const decisions: unknown[] = [];
  const telemetrySpy = vi.spyOn(telemetry, 'createWakeTelemetry').mockReturnValue({
    decision: (payload) => {
      decisions.push(payload);
    },
    delivery: vi.fn(),
    planner: vi.fn(),
    evaluator: (payload) => {
      evaluators.push(payload);
    },
    shutdown: vi.fn(async () => undefined),
  });
  let due: Parameters<WakeRoot['attach']>[2];
  const root: WakeRoot = {
    trustedAssistantSession: () => options.assistant ?? { wakePeriodMs: 60_000 },
    attach: (_sessionId: string, _recover: () => Promise<void>, deliver?: Parameters<WakeRoot['attach']>[2]) => {
      due = deliver;
      return () => undefined;
    },
    watch: () => () => undefined,
    wakeSoon: async () => undefined,
    sessionChanged: vi.fn(),
    schedule: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    planned: vi.fn(async () => undefined),
    plan: vi.fn(async () => true),
    dropModelPlan: vi.fn(async () => undefined),
    deadlines: vi.fn(async () => []),
    planner: vi.fn(async () => options.plannerSettings ?? {}),
    setPlanner: vi.fn(async () => undefined),
    evaluator: vi.fn(async () => options.evaluatorSettings ?? {}),
    setEvaluator: vi.fn(async () => undefined),
    ...(options.opportunities ? { opportunities: options.opportunities } : {}),
    readExecutionState:
      options.readExecutionState ??
      (async () => ({ isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 })),
  } as WakeRoot;
  const session = {
    activity: options.activity ?? (async () => ({ isIdle: true, hasPendingMessages: false })),
    async *entriesNewestFirst(query?: { limit?: number }) {
      const reversed = [...entries].reverse();
      const slice = query?.limit ? reversed.slice(0, query.limit) : reversed;
      for (const entry of slice) yield entry;
    },
    customSnapshot: vi.fn(async (type: string) => ({
      available: true,
      entry: options.journal?.findLast((entry) => entry.type === type),
    })),
    appendCustomEntry: vi.fn(async (type: string, data: unknown) => {
      appended.push({ type, data });
    }),
    admitMessage: vi.fn(async (message: Record<string, unknown>, delivery?: string, requestId?: string) => {
      admitted.push({ message, delivery, requestId });
      return { requestId: requestId ?? 'req', settled: Promise.resolve() };
    }),
  };
  const openCalls: (EphemeralForkOptions | undefined)[] = [];
  const disposeSpy = vi.fn(async () => undefined);
  const forkService: PoEphemeralForkService = {
    open: async (opts) => {
      openCalls.push(opts);
      if (options.openFork) return options.openFork(opts);
      return {
        forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
        run: async <T>(
          _prompt: string,
          onIdle: (
            state: Parameters<EphemeralFork['run']>[1] extends (s: infer S) => unknown ? S : never,
          ) => Promise<{ kind: string; value?: T; reason?: string }>,
        ) => {
          const decision = JSON.stringify({
            shouldAct: true,
            action: 'Check your calendar now.',
            thought: 'Meeting starts soon.',
          });
          const next = await onIdle({
            assistantText: decision,
            turnCount: 1,
            idleCount: 1,
            elapsedMs: 12,
            remainingTurns: 5,
            remainingMs: 10_000,
            latestEntryId: 10 as ParentContextCursor,
            stopReason: 'stop',
            errorMessage: undefined,
          });
          if (next.kind === 'complete') {
            return {
              status: 'completed',
              value: next.value as T,
              forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
              turnCount: 1,
              elapsedMs: 12,
              assistantText: decision,
            } satisfies ForkResult<T>;
          }
          return {
            status: 'discarded',
            reason: next.reason ?? 'discarded',
            forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
            turnCount: 1,
            elapsedMs: 12,
          } satisfies ForkResult<T>;
        },
        steer: vi.fn(async () => undefined),
        followUp: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        dispose: disposeSpy,
      };
    },
  };
  let selection = { generation: 1, signal: new AbortController().signal, profileName: 'work' };
  const codemodeNamespaces: { name: string; members?: Record<string, unknown> }[] = [];
  const scope = fakeScope({
    [PROFILE_RUNTIME_CONTRACT.name]: {
      readSelection: () => selection,
      ready: async () => ({ status: 'done' as const }),
    },
    [PO_CODEMODE_CONTRACT.name]: {
      register: (_owner: string, ns: { name: string; members?: Record<string, unknown> }) => {
        codemodeNamespaces.push(ns);
        return { dispose: () => undefined };
      },
    },
    [PO_EPHEMERAL_FORK_CONTRACT.name]: forkService,
    [PO_MODEL_PROMPTS_CONTRACT.name]: createModelPromptService({
      layers: { read: async () => ({}), write: async () => undefined } as never,
      writable: true,
    }),
    ...(options.tierChoices
      ? {
          [PO_MODEL_TIERS_CONTRACT.name]: {
            resolve: async () => ({ choices: options.tierChoices!(), skipped: [] }),
            report: () => undefined,
          },
        }
      : {}),
    ...(options.admission ? { [WAKE_ADMISSION_CONTRACT.name]: options.admission } : {}),
    ...(options.intelligenceEngine ? { [PO_INTELLIGENCE_ENGINE_CONTRACT.name]: options.intelligenceEngine } : {}),
    ...(options.intelligenceAuthority
      ? { [PO_INTELLIGENCE_AUTHORITY_CONTRACT.name]: options.intelligenceAuthority }
      : {}),
  });
  const agent = {
    // Like the host, hand out a new session view on every read. Only its IDs stay the same.
    context: {
      get session() {
        return { ...session };
      },
      sessionId: owner.sessionId,
      client: { notify },
      selection: { state: {} },
    },
    subscribeSelection: () => () => undefined,
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return { dispose: vi.fn() };
    },
  } as unknown as PoHeadlessHostService;
  const state = createWakeSessionState(agent, root, owner, options.now ?? (() => 10_000), invocation);
  const cleanups = state.services.map((service) => service(scope));
  return {
    state,
    root,
    hooks,
    entries,
    admitted,
    appended,
    evaluators,
    decisions,
    openCalls,
    disposeSpy,
    codemodeNamespaces,
    due: () => due!,
    setProfile: (next: typeof selection) => {
      selection = next;
    },
    cleanup: async () => {
      for (const cleanup of cleanups) cleanup?.();
      await state.onDispose();
      telemetrySpy.mockRestore();
    },
  };
}

it('wires wakeInspection(), model settings, telemetry, and admission end-to-end on a live Node session', async () => {
  const f = createLiveSessionFixture({
    tierChoices: () => [{ model: 'anthropic/claude-haiku-4-5', thinking: 'low' }],
    evaluatorSettings: {
      steeringPacketEnabled: false,
      maxTurns: 6,
      timeoutMs: 25_000,
    },
    plannerSettings: { model: 'openai/gpt-4o-mini', thinkingLevel: 'minimal' },
  });
  try {
    const result = await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'self',
        at: 10_000,
        requestId: 'req-self-1',
        prompt: 'Check the upcoming meeting.',
        origin: 'agent',
        profile: 'work',
      },
      async () => true,
    );
    expect(result.settled).toBeDefined();
    expect(f.openCalls).toHaveLength(1);
    const open = f.openCalls[0]!;
    expect(open.discoverForkReads).toBe('standard');
    expect(open.allowedMembers).toBeUndefined();
    expect(open.beforeTool).toBeTypeOf('function');
    expect(open.model).toEqual({ provider: 'anthropic', id: 'claude-haiku-4-5', thinkingLevel: 'low' });
    expect(open.thinkingLevel).toBe('low');
    expect(open.maxTurns).toBe(6);
    expect(open.timeoutMs).toBe(25_000);
    expect(open.forkAt).toBe(1 as ParentContextCursor);
    expect(f.disposeSpy).toHaveBeenCalledTimes(1);
    expect(f.admitted).toHaveLength(1);
    expect(f.admitted[0]!.requestId).toBe('req-self-1');
    expect(f.admitted[0]!.message['details']).toEqual({
      origin: 'agent',
      initiative: { kind: 'wake', slot: 'self', origin: 'agent', thought: 'Meeting starts soon.' },
    });
    expect(f.evaluators).toHaveLength(1);
    expect(f.evaluators[0]).toMatchObject({ slot: 'self', outcome: 'act', turnsUsed: 1, schemaCorrections: 0 });
    expect(JSON.stringify(f.evaluators[0])).not.toContain('Check your calendar now.');
    expect(f.appended.find((entry) => entry.type === 'po.wake-outcome')?.data).toMatchObject({
      model: 'anthropic/claude-haiku-4-5',
    });
    expect(JSON.stringify(f.appended)).not.toContain('Check your calendar now.');
  } finally {
    await f.cleanup();
  }
});

it('falls back to planner model settings when evaluator model settings are unset', async () => {
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: false },
    plannerSettings: { model: 'openai/gpt-4o-mini', thinkingLevel: 'minimal' },
  });
  try {
    await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'self',
        at: 10_000,
        requestId: 'req-self-2',
        prompt: 'Check status.',
        origin: 'agent',
        profile: 'work',
      },
      async () => true,
    );
    expect(f.openCalls[0]?.model).toEqual({ provider: 'openai', id: 'gpt-4o-mini' });
    expect(f.openCalls[0]?.thinkingLevel).toBe('minimal');
  } finally {
    await f.cleanup();
  }
});

it('falls back directly without opening a fork when evaluator is explicitly disabled', async () => {
  const f = createLiveSessionFixture({ evaluatorSettings: { enabled: false } });
  try {
    await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'self',
        at: 10_000,
        requestId: 'req-self-disabled',
        prompt: 'Check status.',
        origin: 'agent',
        profile: 'work',
      },
      async () => true,
    );
    expect(f.openCalls).toHaveLength(0);
    expect(f.admitted).toHaveLength(1);
    expect(f.admitted[0]!.requestId).toBe('req-self-disabled');
  } finally {
    await f.cleanup();
  }
});

it('checks with the session model when no model tier is set, also with an unusable saved model', async () => {
  const f = createLiveSessionFixture({ evaluatorSettings: { model: 'no-slash-here' } });
  try {
    const result = await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'self',
        at: 10_000,
        requestId: 'req-self-bad',
        prompt: 'Check status.',
        origin: 'agent',
        profile: 'work',
      },
      async () => true,
    );
    expect(f.openCalls).toHaveLength(1);
    expect(f.openCalls[0]).not.toHaveProperty('model');
    expect(result.settled).toBeDefined();
  } finally {
    await f.cleanup();
  }
});

it('refuses admission via verifyFresh when a new main entry commits before final submit', async () => {
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: false },
    admission: {
      authorize: async () => true,
      submit: async (_message, _requestId, verify) => {
        if (verify && !(await verify())) return false;
        return { settled: Promise.resolve() };
      },
    },
    openFork: async (opts) => ({
      forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
      run: async <T>(
        _prompt: string,
        onIdle: (
          state: Parameters<EphemeralFork['run']>[1] extends (s: infer S) => unknown ? S : never,
        ) => Promise<{ kind: string; value?: T; reason?: string }>,
      ) => {
        const decision = JSON.stringify({ shouldAct: true, action: 'Ping user.' });
        const next = await onIdle({
          assistantText: decision,
          turnCount: 1,
          idleCount: 1,
          elapsedMs: 5,
          remainingTurns: 5,
          remainingMs: 10_000,
          latestEntryId: 10 as ParentContextCursor,
          stopReason: 'stop',
          errorMessage: undefined,
        });
        f.entries.push({ id: 2 as ParentContextCursor, type: 'message', role: 'user', text: 'I already handled it' });
        return next.kind === 'complete'
          ? {
              status: 'completed',
              value: next.value as T,
              forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
              turnCount: 1,
              elapsedMs: 5,
            }
          : {
              status: 'discarded',
              reason: next.reason ?? 'discarded',
              forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
              turnCount: 1,
              elapsedMs: 5,
            };
      },
      steer: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    }),
  });
  try {
    const result = await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'self',
        at: 10_000,
        requestId: 'req-self-race',
        prompt: 'Check.',
        origin: 'agent',
        profile: 'work',
      },
      async () => true,
    );
    expect(result.settled).toBeUndefined();
    expect(f.admitted).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

it('disposes the fork and records unavailable telemetry when evaluation throws', async () => {
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: false },
    openFork: async (opts) => ({
      forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
      run: async () => {
        throw new Error('provider boom');
      },
      steer: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      dispose: f.disposeSpy,
    }),
  });
  try {
    const result = await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'self',
        at: 10_000,
        requestId: 'req-self-throw',
        prompt: 'Check.',
        origin: 'agent',
        profile: 'work',
      },
      async () => true,
    );
    expect(f.disposeSpy).toHaveBeenCalledTimes(1);
    expect(f.admitted).toHaveLength(0);
    expect(result.retry).toBe(true);
    expect(f.evaluators).toHaveLength(1);
    expect(f.evaluators[0]).toMatchObject({ slot: 'self', outcome: 'unavailable' });
    expect(f.appended.find((entry) => entry.type === 'po.wake-outcome')?.data).toMatchObject({
      status: 'unavailable',
      failureStage: 'evaluation',
      turnsUsed: 0,
    });
    expect(JSON.stringify(f.appended)).not.toContain('provider boom');
  } finally {
    await f.cleanup();
  }
});

it.each([true, false])('pairs the original reminder prompt with shouldAct=%s', async (shouldAct) => {
  const journal: { type: string; data: unknown }[] = [];
  const prompts: string[] = [];
  const action = shouldAct ? 'Review the invitation.' : null;
  const rationale = shouldAct ? 'Review due' : 'Already reviewed';
  const response = { shouldAct, action, checkpoint: { rationale } };
  const f = createLiveSessionFixture({
    journal,
    entries: [{ seq: 1, type: 'message', role: 'user', text: 'hello' }],
    now: () => STEERING_NOW,
    evaluatorSettings: { steeringPacketEnabled: false },
    openFork: async (opts) =>
      makeSteeringFork(opts, [JSON.stringify(response)], { onPrompt: (text) => prompts.push(text) }),
  });
  try {
    await f.due()(
      { ...makeSteeringDueRow('trace'), slot: 'reminder', prompt: null, origin: null, profile: null },
      async () => true,
    );
    expect(prompts).toHaveLength(1);
    expect(journal.filter((entry) => entry.type === 'po.wake-reminder-trace')).toMatchObject([
      { data: { input: prompts[0], truncated: false, decision: { shouldAct, action, rationale } } },
    ]);
    expect(JSON.stringify(f.evaluators)).not.toContain(rationale);
  } finally {
    await f.cleanup();
  }
});
it('reads numeric seq cursors from projected entries with string ids and ignores po.usage bookkeeping', async () => {
  const entries: Record<string, unknown>[] = [
    { id: '13', seq: 13, type: 'message', role: 'user', text: 'Earlier' },
    { id: '16:0', seq: 16, type: 'custom', customType: 'po.usage' },
  ];
  const f = createLiveSessionFixture({ entries, evaluatorSettings: { steeringPacketEnabled: false } });
  try {
    const result = await f.due()(
      {
        workspaceId: owner.workspaceId,
        sessionId: owner.sessionId,
        slot: 'reminder',
        at: 10_000,
        requestId: 'req-projected-cursor',
        prompt: null,
        origin: null,
        profile: null,
      },
      async () => true,
    );
    expect(f.openCalls).toHaveLength(1);
    expect(f.openCalls[0]?.forkAt).toBe(16);
    expect(f.admitted).toHaveLength(1);
    expect(result.retry).toBeUndefined();
    expect(f.evaluators[0]).toMatchObject({ slot: 'reminder', outcome: 'act', freshnessRefreshes: 0 });
  } finally {
    await f.cleanup();
  }
});

const STEERING_NOW = Date.parse('2026-12-21T12:00:00.000Z');
const STEERING_FUTURE = new Date(STEERING_NOW + 60 * 60 * 1000).toISOString();
const STEERING_PAST = new Date(STEERING_NOW - 60_000).toISOString();

const makeSteeringAuthority = (
  overrides: Partial<IntelligenceAuthorityContext> = {},
): IntelligenceAuthorityContext => ({
  principalIssuer: 'local',
  principalSubject: 'owner',
  identityKind: 'local-owner',
  constituency: 'personal',
  lane: 'private',
  partitionKey: 'part-1',
  sessionId: owner.sessionId,
  sessionGeneration: 'gen-1',
  trustedAssistant: true,
  grants: [],
  permittedDestinations: ['session:session'],
  authorityFingerprint: 'fp-1',
  ...overrides,
});

const makeSteeringPacket = (
  authority: IntelligenceAuthorityContext,
  overrides: Partial<SteeringPacket> = {},
): SteeringPacket => ({
  version: PO_INTELLIGENCE_SCHEMA_VERSION,
  packetId: 'pkt-1',
  sessionGeneration: authority.sessionGeneration,
  authorityFingerprint: authority.authorityFingerprint,
  partitionKey: authority.partitionKey,
  lane: authority.lane,
  state: 'actionable',
  collectedAt: new Date(STEERING_NOW).toISOString(),
  validUntil: STEERING_FUTURE,
  directions: [],
  signals: [
    {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      id: 'sig-1',
      revision: 'rev-1',
      observedAt: new Date(STEERING_NOW).toISOString(),
      expiresAt: STEERING_FUTURE,
      audience: {
        scope: authority.lane === 'organizational' ? 'org-seat' : 'personal',
        partitionKey: authority.partitionKey,
      },
      references: [{ namespace: 'po-routine', resourceType: 'routine', resourceId: 'r-1', revision: 'rev-1' }],
      kind: 'signal',
      signalType: 'routine-window-open',
      summary: 'A routine check-in window is open.',
      state: 'open',
      provenance: {
        contributorId: 'po-routine',
        registrationGeneration: 'reg-1',
        sessionGeneration: authority.sessionGeneration,
        authorityFingerprint: authority.authorityFingerprint,
        partitionKey: authority.partitionKey,
        permittedDestinations: authority.permittedDestinations,
        collectedAt: new Date(STEERING_NOW).toISOString(),
        validUntil: STEERING_FUTURE,
      },
    },
    {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      id: 'sig-foreign',
      revision: 'rev-x',
      observedAt: new Date(STEERING_NOW).toISOString(),
      expiresAt: STEERING_FUTURE,
      audience: { scope: 'personal', partitionKey: 'other-part' },
      references: [],
      kind: 'signal',
      signalType: 'foreign-signal',
      summary: 'Mismatched provenance should be excluded from validation evidence.',
      state: 'open',
      provenance: {
        contributorId: 'other',
        registrationGeneration: 'reg-x',
        sessionGeneration: authority.sessionGeneration,
        authorityFingerprint: 'fp-other',
        partitionKey: 'other-part',
        permittedDestinations: ['session:other'],
        collectedAt: new Date(STEERING_NOW).toISOString(),
        validUntil: STEERING_FUTURE,
      },
    },
  ],
  guidance: [],
  opportunities: [],
  suppressions: [],
  inspections: [
    {
      handleId: 'handle-1',
      contributorId: 'po-routine',
      namespace: 'po-routine',
      operation: 'inspect',
      authorityFingerprint: authority.authorityFingerprint,
      partitionKey: authority.partitionKey,
      expiresAt: STEERING_FUTURE,
      limits: { maxCalls: 2 },
    },
  ],
  degradedContributors: [],
  ...overrides,
});

const makeSteeringDueRow = (requestId: string) => ({
  workspaceId: owner.workspaceId,
  sessionId: owner.sessionId,
  slot: 'self' as const,
  at: STEERING_NOW,
  requestId,
  prompt: 'Check steering signals.',
  origin: 'agent' as const,
  profile: 'work',
});

const makeSteeringEngine = (overrides: Partial<PoIntelligenceEngineService> = {}): PoIntelligenceEngineService => ({
  collectPacket: vi.fn(async (req) => makeSteeringPacket(req.authority)),
  revalidate: vi.fn(async (refs: readonly string[]) => ({
    valid: true,
    validRefs: [...refs],
    invalidRefs: [],
    checkedAt: new Date(STEERING_NOW).toISOString(),
  })),
  inspectEvidence: vi.fn(async (handle) => ({
    ok: true,
    handleId: handle.handleId,
    data: {},
    checkedAt: new Date(STEERING_NOW).toISOString(),
  })),
  invalidateCaches: vi.fn(),
  ...overrides,
});

const makeSteeringFork = (
  opts: EphemeralForkOptions | undefined,
  responses: readonly string[],
  hooks: {
    onPrompt?: (text: string) => void;
    onBeforeIdle?: (index: number) => Promise<void> | void;
    onFollowUp?: (text: string) => void;
    dispose?: ReturnType<typeof vi.fn>;
  } = {},
): EphemeralFork => ({
  forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
  run: (async <T>(
    _prompt: string,
    onIdle: (
      state: Parameters<EphemeralFork['run']>[1] extends (s: infer S) => unknown ? S : never,
    ) => Promise<{ kind: string; value?: T; reason?: string; text?: string }>,
  ) => {
    hooks.onPrompt?.(_prompt);
    for (let i = 0; i < responses.length; i += 1) {
      await hooks.onBeforeIdle?.(i);
      const next = await onIdle({
        assistantText: responses[i],
        turnCount: i + 1,
        idleCount: i + 1,
        elapsedMs: 10,
        remainingTurns: Math.max(0, 5 - i),
        remainingMs: 10_000,
        latestEntryId: (10 + i) as ParentContextCursor,
        stopReason: 'stop',
        errorMessage: undefined,
      });
      if (next.kind === 'followUp' && typeof next.text === 'string') {
        hooks.onFollowUp?.(next.text);
      }
      if (next.kind === 'complete') {
        return {
          status: 'completed',
          value: next.value as T,
          forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
          turnCount: i + 1,
          elapsedMs: 10,
          assistantText: responses[i],
        } satisfies ForkResult<T>;
      }
      if (next.kind === 'discard') {
        return {
          status: 'discarded',
          reason: next.reason ?? 'discarded',
          forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
          turnCount: i + 1,
          elapsedMs: 10,
        } satisfies ForkResult<T>;
      }
    }
    return {
      status: 'turn_limit',
      reason: 'turn_limit',
      forkAt: opts?.forkAt ?? (1 as ParentContextCursor),
      turnCount: responses.length,
      elapsedMs: 10,
    } satisfies ForkResult<T>;
  }) as EphemeralFork['run'],
  steer: vi.fn(async () => undefined),
  followUp: vi.fn(async () => undefined),
  abort: vi.fn(async () => undefined),
  dispose: (hooks.dispose ?? vi.fn(async () => undefined)) as EphemeralFork['dispose'],
});

it('accepts a valid SteeringDecision, filters foreign evidence, revalidates refs in verifyFresh, and admits', async () => {
  const auth = makeSteeringAuthority();
  const engine = makeSteeringEngine();
  const decision = JSON.stringify({
    shouldAct: true,
    intent: 'prepare',
    action: 'Prepare check-in.',
    evidenceRefs: ['sig-1'],
    thought: 'Window is open.',
  });
  const f = createLiveSessionFixture({
    intelligenceEngine: engine,
    intelligenceAuthority: { resolve: () => auth },
    now: () => STEERING_NOW,
    admission: {
      authorize: async () => true,
      submit: async (message, requestId, verify) => {
        if (verify && !(await verify())) return false;
        f.admitted.push({ message: message as unknown as Record<string, unknown>, requestId });
        return { settled: Promise.resolve() };
      },
    },
    openFork: async (opts) => makeSteeringFork(opts, [decision], { dispose: f.disposeSpy }),
  });
  try {
    const result = await f.due()(makeSteeringDueRow('req-steer-accept'), async () => true);
    expect(result.settled).toBeDefined();
    expect(f.openCalls).toHaveLength(1);
    expect(f.openCalls[0]?.discoverForkReads).toBe('steering');
    expect(f.openCalls[0]?.beforeTool).toBeTypeOf('function');
    expect(engine.collectPacket).toHaveBeenCalledTimes(2);
    expect(engine.revalidate).toHaveBeenCalledTimes(3);
    expect(engine.revalidate).toHaveBeenLastCalledWith(['sig-1'], auth, expect.any(AbortSignal));
    expect(f.admitted).toHaveLength(1);
    expect(f.admitted[0]?.message['details']).toEqual({
      origin: 'agent',
      initiative: { kind: 'wake', slot: 'self', origin: 'agent', thought: 'Window is open.' },
    });
    expect(f.disposeSpy).toHaveBeenCalledTimes(1);
  } finally {
    await f.cleanup();
  }
});

it('checks due work without the evidence service, and lets only an optional check-in wait for it', async () => {
  const prompts: string[] = [];
  const run = async (slot: 'routine' | 'reminder') => {
    const f = createLiveSessionFixture({
      journal: [],
      now: () => STEERING_NOW,
      openFork: async (opts) =>
        makeSteeringFork(opts, [JSON.stringify({ shouldAct: true, action: 'Start the daily review.' })], {
          onPrompt: (text) => prompts.push(text),
        }),
    });
    f.state.value.records.register({ source: 'po-task', records: async () => [dueReview] });
    try {
      const row = { ...makeSteeringDueRow('no-evidence'), slot, prompt: null, origin: null, profile: null };
      const result = await f.due()(row, async () => true);
      return { result, admitted: f.admitted, evaluator: f.evaluators[0] };
    } finally {
      await f.cleanup();
    }
  };
  const due = await run('routine');
  expect(due.result.settled).toBeDefined();
  expect(prompts[0]).toContain('Daily review');
  const optional = await run('reminder');
  expect(optional.admitted).toEqual([]);
  expect(optional.evaluator).toMatchObject({ outcome: 'unavailable', failureStage: 'intelligence_engine' });
  expect(prompts).toHaveLength(1);
});

const dueReview = {
  source: 'po-task',
  title: 'Daily review',
  covers: false,
  due: true,
  deliveryKey: 'review-1',
  line: '- #1 Daily review (0/1 this window)',
  prompt: 'Run standing task #1, then mark it completed.',
};

/** One check of due work, with no evidence from any plugin: only the host's own list can carry the work. */
async function checkDueWork(responses: readonly unknown[]) {
  const prompts: string[] = [];
  const followUps: string[] = [];
  const journal: { type: string; data: unknown }[] = [];
  const entries: Record<string, unknown>[] = [{ seq: 1, type: 'message', role: 'user', text: 'hello' }];
  const f = createLiveSessionFixture({
    journal,
    entries,
    now: () => STEERING_NOW,
    intelligenceAuthority: { resolve: () => makeSteeringAuthority() },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async (req) => makeSteeringPacket(req.authority, { signals: [], state: 'healthy-silence' })),
    }),
    openFork: async (opts) =>
      makeSteeringFork(
        opts,
        responses.map((response) => JSON.stringify(response)),
        {
          onPrompt: (text) => prompts.push(text),
          onFollowUp: (text) => followUps.push(text),
          // Opening a sleeping session writes the host's own records while the check already runs.
          onBeforeIdle: (index) => {
            if (index === 0) entries.push({ seq: 2, type: 'custom', customType: 'po-context', data: { revision: 2 } });
          },
        },
      ),
  });
  f.state.value.records.register({ source: 'po-task', records: async () => [dueReview] });
  try {
    const row = {
      ...makeSteeringDueRow('due-check'),
      slot: 'routine' as const,
      prompt: null,
      origin: null,
      profile: null,
    };
    const result = await f.due()(row, async () => true);
    return { result, prompt: prompts[0]!, followUps, journal, admitted: f.admitted, evaluator: f.evaluators[0] };
  } finally {
    await f.cleanup();
  }
}

const startReview = {
  shouldAct: true,
  intent: 'act',
  action: 'Start the daily review.',
  evidenceRefs: ['due:1'],
} as const;

it('hands over due work after one run, with the decision of the small model and the instructions of the host', async () => {
  const { prompt, admitted, evaluator, result } = await checkDueWork([startReview]);
  expect(prompt).toContain('### Due Now');
  expect(prompt).toContain('[due:1] Daily review');
  expect(prompt).toContain('Run standing task #1, then mark it completed.');
  expect(prompt).not.toContain('(none');
  expect(evaluator).toMatchObject({ outcome: 'act', turnsUsed: 1, freshnessRefreshes: 0 });
  expect(result.settled).toBeDefined();
  expect(admitted).toHaveLength(1);
  const text = JSON.stringify(admitted[0]!.message);
  expect(text).toContain('Start the daily review.');
  expect(text).toContain('Run standing task #1, then mark it completed.');
});

it('refuses a quiet answer to due work without a reason, and keeps a given reason for the next check', async () => {
  const quiet = { shouldAct: false, action: null };
  const challenged = await checkDueWork([quiet, startReview]);
  expect(challenged.followUps).toHaveLength(1);
  expect(challenged.followUps[0]).toContain('staying quiet needs its reason');
  expect(challenged.admitted).toHaveLength(1);

  const reasoned = await checkDueWork([{ ...quiet, checkpoint: { rationale: 'The review is already running' } }]);
  expect(reasoned.followUps).toEqual([]);
  expect(reasoned.admitted).toEqual([]);
  expect(reasoned.journal.find((entry) => entry.type === 'po.wake-checkpoint')?.data).toMatchObject({
    outcome: 'no-op',
    notes: { rationale: 'The review is already running' },
  });
});

it('supersedes steering evaluation as revoked when initial authority throws or is untrusted', async () => {
  const fThrow = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine(),
    intelligenceAuthority: {
      resolve: () => {
        throw new Error('authority boom');
      },
    },
    now: () => STEERING_NOW,
  });
  const fUntrusted = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine(),
    intelligenceAuthority: { resolve: () => makeSteeringAuthority({ trustedAssistant: false }) },
    now: () => STEERING_NOW,
  });
  try {
    await fThrow.due()(makeSteeringDueRow('req-steer-auth-throw'), async () => true);
    await fUntrusted.due()(makeSteeringDueRow('req-steer-untrusted'), async () => true);
    expect(fThrow.openCalls).toHaveLength(0);
    expect(fUntrusted.openCalls).toHaveLength(0);
    expect(fThrow.evaluators[0]).toMatchObject({ outcome: 'revoked' });
    expect(fUntrusted.evaluators[0]).toMatchObject({ outcome: 'revoked' });
  } finally {
    await fThrow.cleanup();
    await fUntrusted.cleanup();
  }
});

it.each([{ sessionId: 'former-seat' }, { workspaceId: 'other-workspace' }])(
  'rejects another seat’s trusted authority before collecting evidence: %o',
  async (identity) => {
    const engine = makeSteeringEngine();
    const f = createLiveSessionFixture({
      evaluatorSettings: { steeringPacketEnabled: true },
      intelligenceEngine: engine,
      intelligenceAuthority: { resolve: () => makeSteeringAuthority(identity) },
      now: () => STEERING_NOW,
    });
    try {
      await f.due()(makeSteeringDueRow('req-other-seat'), async () => true);
      expect(engine.collectPacket).not.toHaveBeenCalled();
      expect(f.openCalls).toHaveLength(0);
      expect(f.evaluators[0]).toMatchObject({ outcome: 'revoked' });
    } finally {
      await f.cleanup();
    }
  },
);

it('handles collectPacket failure, authority drift after collect, and stale initial evidence', async () => {
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  let liveAuth = makeSteeringAuthority();
  const authService: PoIntelligenceAuthorityService = { resolve: () => liveAuth };

  const fCollectFail = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async () => {
        throw new Error('collect failed');
      }),
    }),
    intelligenceAuthority: authService,
    now: () => STEERING_NOW,
  });

  const fDrift = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async (req) => {
        const packet = makeSteeringPacket(req.authority);
        liveAuth = makeSteeringAuthority({ authorityFingerprint: 'fp-drifted' });
        return packet;
      }),
    }),
    intelligenceAuthority: authService,
    now: () => STEERING_NOW,
  });

  const fStaleInitial = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      revalidate: vi.fn(async () => ({
        valid: false,
        validRefs: [],
        invalidRefs: [{ ref: 'sig-1', reason: 'stale' as const }],
        checkedAt: new Date(STEERING_NOW).toISOString(),
      })),
    }),
    intelligenceAuthority: { resolve: () => makeSteeringAuthority() },
    now: () => STEERING_NOW,
  });

  try {
    const r1 = await fCollectFail.due()(makeSteeringDueRow('req-steer-collect-fail'), async () => true);
    expect(r1.retry).toBe(true);
    expect(fCollectFail.openCalls).toHaveLength(0);
    expect(fCollectFail.evaluators[0]).toMatchObject({ outcome: 'unavailable' });

    const r2 = await fDrift.due()(makeSteeringDueRow('req-steer-drift'), async () => true);
    expect(r2.retry).toBe(true);
    expect(fDrift.openCalls).toHaveLength(0);
    expect(fDrift.evaluators[0]).toMatchObject({ outcome: 'revoked' });

    const r3 = await fStaleInitial.due()(makeSteeringDueRow('req-steer-stale-init'), async () => true);
    expect(r3.retry).toBeUndefined();
    expect(fStaleInitial.openCalls).toHaveLength(0);
    expect(fStaleInitial.evaluators[0]).toMatchObject({ outcome: 'superseded' });
  } finally {
    warnSpy.mockRestore();
    await fCollectFail.cleanup();
    await fDrift.cleanup();
    await fStaleInitial.cleanup();
  }
});

it('revokes before fork open when authority or profile changes after initial steering checks', async () => {
  let liveAuth = makeSteeringAuthority();
  const fAuthRevoke = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      revalidate: vi.fn(async (refs: readonly string[]) => {
        liveAuth = makeSteeringAuthority({ sessionGeneration: 'gen-2' });
        return {
          valid: true,
          validRefs: [...refs],
          invalidRefs: [],
          checkedAt: new Date(STEERING_NOW).toISOString(),
        };
      }),
    }),
    intelligenceAuthority: { resolve: () => liveAuth },
    now: () => STEERING_NOW,
  });

  const fProfileChange = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      revalidate: vi.fn(async (refs: readonly string[]) => {
        fProfileChange.setProfile({ generation: 2, signal: new AbortController().signal, profileName: 'personal' });
        return {
          valid: true,
          validRefs: [...refs],
          invalidRefs: [],
          checkedAt: new Date(STEERING_NOW).toISOString(),
        };
      }),
    }),
    intelligenceAuthority: { resolve: () => makeSteeringAuthority() },
    now: () => STEERING_NOW,
  });

  try {
    await fAuthRevoke.due()(makeSteeringDueRow('req-steer-pre-fork-revoke'), async () => true);
    expect(fAuthRevoke.openCalls).toHaveLength(0);
    expect(fAuthRevoke.evaluators[0]).toMatchObject({ outcome: 'revoked' });

    await fProfileChange.due()(makeSteeringDueRow('req-steer-pre-fork-profile'), async () => true);
    expect(fProfileChange.openCalls).toHaveLength(0);
    expect(fProfileChange.evaluators[0]).toMatchObject({ outcome: 'superseded' });
  } finally {
    await fAuthRevoke.cleanup();
    await fProfileChange.cleanup();
  }
});

it('blocks tool calls and discards when authority is revoked mid-evaluation', async () => {
  let liveAuth = makeSteeringAuthority();
  let toolBlocked: unknown;
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine(),
    intelligenceAuthority: { resolve: () => liveAuth },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(
        opts,
        [
          JSON.stringify({
            shouldAct: true,
            intent: 'prepare',
            action: 'Should be discarded after revocation.',
            evidenceRefs: ['sig-1'],
          }),
        ],
        {
          onBeforeIdle: async () => {
            liveAuth = makeSteeringAuthority({ partitionKey: 'part-revoked' });
            toolBlocked = await opts?.beforeTool?.({ toolName: 'exec', args: {} } as never, {} as never);
          },
          dispose: f.disposeSpy,
        },
      ),
  });
  try {
    const result = await f.due()(makeSteeringDueRow('req-steer-mid-revoke'), async () => true);
    expect(result.settled).toBeUndefined();
    expect(toolBlocked).toEqual({ block: { reason: 'Private evaluation authority or evidence changed.' } });
    expect(f.admitted).toHaveLength(0);
    expect(f.evaluators[0]).toMatchObject({ outcome: 'revoked' });
    expect(f.disposeSpy).toHaveBeenCalledTimes(1);
  } finally {
    await f.cleanup();
  }
});

it('refuses final acceptance in verifyFresh when packet expired or revalidate fails', async () => {
  let currentNow = STEERING_NOW;
  const fExpired = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async (req) => makeSteeringPacket(req.authority, { validUntil: STEERING_PAST })),
    }),
    intelligenceAuthority: { resolve: () => makeSteeringAuthority() },
    now: () => currentNow,
    admission: {
      authorize: async () => true,
      submit: async (message, requestId, verify) => {
        if (verify && !(await verify())) return false;
        fExpired.admitted.push({ message: message as unknown as Record<string, unknown>, requestId });
        return { settled: Promise.resolve() };
      },
    },
    openFork: async (opts) =>
      makeSteeringFork(opts, [
        JSON.stringify({
          shouldAct: true,
          intent: 'prepare',
          action: 'Stale packet action.',
          evidenceRefs: ['sig-1'],
        }),
      ]),
  });

  let revalidateCount = 0;
  const fRevalidateFail = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      revalidate: vi.fn(async (refs: readonly string[]) => {
        revalidateCount += 1;
        if (revalidateCount === 1) {
          return {
            valid: true,
            validRefs: [...refs],
            invalidRefs: [],
            checkedAt: new Date(STEERING_NOW).toISOString(),
          };
        }
        return {
          valid: false,
          validRefs: [],
          invalidRefs: refs.map((ref) => ({ ref, reason: 'stale' as const })),
          checkedAt: new Date(STEERING_NOW).toISOString(),
        };
      }),
    }),
    intelligenceAuthority: { resolve: () => makeSteeringAuthority() },
    now: () => currentNow,
    admission: {
      authorize: async () => true,
      submit: async (message, requestId, verify) => {
        if (verify && !(await verify())) return false;
        fRevalidateFail.admitted.push({ message: message as unknown as Record<string, unknown>, requestId });
        return { settled: Promise.resolve() };
      },
    },
    openFork: async (opts) =>
      makeSteeringFork(opts, [
        JSON.stringify({
          shouldAct: true,
          intent: 'prepare',
          action: 'Stale ref action.',
          evidenceRefs: ['sig-1'],
        }),
      ]),
  });

  try {
    const rExpired = await fExpired.due()(makeSteeringDueRow('req-steer-expired'), async () => true);
    expect(rExpired.settled).toBeUndefined();
    expect(fExpired.admitted).toHaveLength(0);

    const rStale = await fRevalidateFail.due()(makeSteeringDueRow('req-steer-final-stale'), async () => true);
    expect(rStale.settled).toBeUndefined();
    expect(fRevalidateFail.admitted).toHaveLength(0);
    expect(revalidateCount).toBe(2);
  } finally {
    await fExpired.cleanup();
    await fRevalidateFail.cleanup();
  }
});

it('refreshes steering evaluation after a main-session delta and then admits the updated decision', async () => {
  const decision = JSON.stringify({
    shouldAct: true,
    intent: 'prepare',
    action: 'Updated after main delta.',
    evidenceRefs: ['sig-1'],
    thought: 'Still relevant.',
  });
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine(),
    intelligenceAuthority: { resolve: () => makeSteeringAuthority() },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(opts, [decision, decision], {
        onBeforeIdle: (index) => {
          if (index === 0) {
            f.entries.push({ id: 2 as ParentContextCursor, type: 'message', role: 'user', text: 'New context.' });
          }
        },
        dispose: f.disposeSpy,
      }),
  });
  try {
    const result = await f.due()(makeSteeringDueRow('req-steer-refresh'), async () => true);
    expect(result.settled).toBeDefined();
    expect(f.admitted).toHaveLength(1);
    expect(f.evaluators[0]).toMatchObject({ outcome: 'act', freshnessRefreshes: 1 });
  } finally {
    await f.cleanup();
  }
});

const makeSignalItem = (authority: IntelligenceAuthorityContext, id: string, revision: string, summary: string) => ({
  version: PO_INTELLIGENCE_SCHEMA_VERSION,
  id,
  revision,
  observedAt: new Date(STEERING_NOW).toISOString(),
  expiresAt: STEERING_FUTURE,
  audience: { scope: 'personal' as const, partitionKey: authority.partitionKey },
  references: [{ namespace: 'po-routine', resourceType: 'routine', resourceId: id, revision }],
  kind: 'signal' as const,
  signalType: 'routine-window-open',
  summary,
  state: 'open' as const,
  provenance: {
    contributorId: 'po-routine',
    registrationGeneration: 'reg-1',
    sessionGeneration: authority.sessionGeneration,
    authorityFingerprint: authority.authorityFingerprint,
    partitionKey: authority.partitionKey,
    permittedDestinations: [...authority.permittedDestinations],
    collectedAt: new Date(STEERING_NOW).toISOString(),
    validUntil: STEERING_FUTURE,
  },
});

it('refreshes changed live evidence revision through due(), feeds refreshed packet into follow-up prompt, and validates against refreshed refs', async () => {
  const auth = makeSteeringAuthority();
  const followUps: string[] = [];
  let packetVersion = 1;
  const engine = makeSteeringEngine({
    collectPacket: vi.fn(async () =>
      packetVersion === 1
        ? makeSteeringPacket(auth, {
            packetId: 'pkt-v1',
            signals: [makeSignalItem(auth, 'sig-1', 'rev-1', 'Initial signal v1.')],
          })
        : makeSteeringPacket(auth, {
            packetId: 'pkt-v2',
            signals: [makeSignalItem(auth, 'sig-2', 'rev-2', 'Refreshed signal v2.')],
          }),
    ),
  });
  const firstDecision = JSON.stringify({
    shouldAct: true,
    intent: 'prepare',
    action: 'Act on initial signal.',
    evidenceRefs: ['sig-1'],
  });
  const staleRefDecision = JSON.stringify({
    shouldAct: true,
    intent: 'prepare',
    action: 'Still citing old signal.',
    evidenceRefs: ['sig-1'],
  });
  const refreshedDecision = JSON.stringify({
    shouldAct: true,
    intent: 'prepare',
    action: 'Act on refreshed signal.',
    evidenceRefs: ['sig-2'],
    thought: 'Updated for v2.',
  });
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: engine,
    intelligenceAuthority: { resolve: () => auth },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(opts, [firstDecision, staleRefDecision, refreshedDecision], {
        onBeforeIdle: (index) => {
          if (index === 0) {
            packetVersion = 2;
          }
        },
        onFollowUp: (text) => followUps.push(text),
        dispose: f.disposeSpy,
      }),
  });
  try {
    const result = await f.due()(makeSteeringDueRow('req-steer-rev-refresh'), async () => true);
    expect(result.settled).toBeDefined();
    expect(followUps).toHaveLength(2);
    expect(followUps[0]).toContain('pkt-v2');
    expect(followUps[0]).toContain('sig-2');
    expect(followUps[0]).toContain('Refreshed signal v2.');
    expect(followUps[0]).not.toContain('Initial signal v1.');
    // Second response cited old sig-1 and was rejected by validation against refreshed packet v2.
    expect(followUps[1]).toContain('failed strict SteeringDecision validation');
    expect(f.admitted).toHaveLength(1);
    expect(f.admitted[0]?.message['details']).toEqual({
      origin: 'agent',
      initiative: { kind: 'wake', slot: 'self', origin: 'agent', thought: 'Updated for v2.' },
    });
    expect(f.evaluators[0]).toMatchObject({ outcome: 'act', freshnessRefreshes: 1 });
    expect(engine.revalidate).toHaveBeenLastCalledWith(['sig-2'], auth, expect.any(AbortSignal));
  } finally {
    await f.cleanup();
  }
});

it('asks once when only the expiry of the evidence moved, as it does on every read', async () => {
  const auth = makeSteeringAuthority();
  const followUps: string[] = [];
  let reads = 0;
  const engine = makeSteeringEngine({
    collectPacket: vi.fn(async () => {
      reads += 1;
      const expiresAt = new Date(Date.parse(STEERING_FUTURE) + reads * 1000).toISOString();
      const packet = makeSteeringPacket(auth, {
        signals: [{ ...makeSignalItem(auth, 'sig-1', 'rev-1', 'Same signal.'), expiresAt }],
      });
      return { ...packet, inspections: packet.inspections.map((handle) => ({ ...handle, expiresAt })) };
    }),
  });
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: engine,
    intelligenceAuthority: { resolve: () => auth },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(
        opts,
        [JSON.stringify({ shouldAct: true, intent: 'prepare', action: 'Act.', evidenceRefs: ['sig-1'] })],
        { onFollowUp: (text) => followUps.push(text) },
      ),
  });
  try {
    const result = await f.due()(makeSteeringDueRow('req-steer-expiry-moved'), async () => true);
    expect(result.settled).toBeDefined();
    expect(reads).toBeGreaterThan(1);
    expect(followUps).toEqual([]);
    expect(f.evaluators[0]).toMatchObject({ outcome: 'act', freshnessRefreshes: 0 });
  } finally {
    await f.cleanup();
  }
});

it('bounds live evidence refresh to a single refresh when revision changes again', async () => {
  const auth = makeSteeringAuthority();
  const followUps: string[] = [];
  let version = 1;
  const engine = makeSteeringEngine({
    collectPacket: vi.fn(async () =>
      makeSteeringPacket(auth, {
        packetId: `pkt-v${version}`,
        signals: [makeSignalItem(auth, `sig-${version}`, `rev-${version}`, `Signal v${version}.`)],
      }),
    ),
  });
  const f = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: engine,
    intelligenceAuthority: { resolve: () => auth },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(
        opts,
        [
          JSON.stringify({ shouldAct: true, intent: 'prepare', action: 'Act v1.', evidenceRefs: ['sig-1'] }),
          JSON.stringify({ shouldAct: true, intent: 'prepare', action: 'Act v2.', evidenceRefs: ['sig-2'] }),
        ],
        {
          onBeforeIdle: (index) => {
            if (index === 0) version = 2;
            if (index === 1) version = 3;
          },
          onFollowUp: (text) => followUps.push(text),
        },
      ),
  });
  try {
    const result = await f.due()(makeSteeringDueRow('req-steer-single-refresh-bound'), async () => true);
    expect(result.settled).toBeUndefined();
    expect(followUps).toHaveLength(1);
    expect(f.admitted).toHaveLength(0);
    expect(f.evaluators[0]).toMatchObject({ outcome: 'superseded', freshnessRefreshes: 1 });
    expect(f.appended.some((entry) => entry.type === 'po.wake-checkpoint')).toBe(false);
  } finally {
    await f.cleanup();
  }
});

it('rejects live evidence refresh on revocation, stale packet, or authority widening without admitting', async () => {
  // 1. Revoked during refresh collectPacket
  const authRevoke = makeSteeringAuthority();
  let revoked = false;
  let revokeCollects = 0;
  const fRevoke = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async () => {
        revokeCollects += 1;
        if (revokeCollects === 2) revoked = true;
        return makeSteeringPacket(authRevoke, {
          packetId: `pkt-r${revokeCollects}`,
          signals: [makeSignalItem(authRevoke, 'sig-1', `rev-${revokeCollects}`, 'Signal.')],
        });
      }),
    }),
    intelligenceAuthority: {
      resolve: () => (revoked ? { ...authRevoke, trustedAssistant: false } : authRevoke),
    },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(opts, [
        JSON.stringify({ shouldAct: true, intent: 'prepare', action: 'Should revoke.', evidenceRefs: ['sig-1'] }),
      ]),
  });

  // 2. Expired refreshed packet
  const authExpired = makeSteeringAuthority();
  let expiredCollects = 0;
  const fExpiredRefresh = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async () => {
        expiredCollects += 1;
        return makeSteeringPacket(authExpired, {
          packetId: `pkt-e${expiredCollects}`,
          validUntil: expiredCollects === 2 ? new Date(STEERING_NOW - 1000).toISOString() : STEERING_FUTURE,
          signals: [makeSignalItem(authExpired, 'sig-1', `rev-${expiredCollects}`, 'Signal.')],
        });
      }),
    }),
    intelligenceAuthority: { resolve: () => authExpired },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(opts, [
        JSON.stringify({ shouldAct: true, intent: 'prepare', action: 'Should expire.', evidenceRefs: ['sig-1'] }),
      ]),
  });

  // 3. Stale revalidation on refreshed packet
  const authStale = makeSteeringAuthority();
  let staleCollects = 0;
  const fStaleRefresh = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async () => {
        staleCollects += 1;
        return makeSteeringPacket(authStale, {
          packetId: `pkt-s${staleCollects}`,
          signals: [makeSignalItem(authStale, 'sig-1', `rev-${staleCollects}`, 'Signal.')],
        });
      }),
      revalidate: vi.fn(async (refs: readonly string[]) =>
        staleCollects >= 2
          ? {
              valid: false,
              validRefs: [],
              invalidRefs: refs.map((ref) => ({ ref, reason: 'stale' as const })),
              checkedAt: new Date(STEERING_NOW).toISOString(),
            }
          : {
              valid: true,
              validRefs: [...refs],
              invalidRefs: [],
              checkedAt: new Date(STEERING_NOW).toISOString(),
            },
      ),
    }),
    intelligenceAuthority: { resolve: () => authStale },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(opts, [
        JSON.stringify({ shouldAct: true, intent: 'prepare', action: 'Should reject stale.', evidenceRefs: ['sig-1'] }),
      ]),
  });

  // 4. Authority widening (extra grant / destination with same authorityFingerprint) during refresh
  const authWidenBase = makeSteeringAuthority({ grants: ['read:self'], permittedDestinations: ['self'] });
  let widenGrants = false;
  let widenCollects = 0;
  const fWiden = createLiveSessionFixture({
    evaluatorSettings: { steeringPacketEnabled: true },
    intelligenceEngine: makeSteeringEngine({
      collectPacket: vi.fn(async () => {
        widenCollects += 1;
        if (widenCollects === 2) widenGrants = true;
        return makeSteeringPacket(authWidenBase, {
          packetId: `pkt-w${widenCollects}`,
          signals: [makeSignalItem(authWidenBase, 'sig-1', `rev-${widenCollects}`, 'Signal.')],
        });
      }),
    }),
    intelligenceAuthority: {
      resolve: () =>
        widenGrants
          ? {
              ...authWidenBase,
              grants: ['read:self', 'admin:all'],
              permittedDestinations: ['self', 'external'],
            }
          : authWidenBase,
    },
    now: () => STEERING_NOW,
    openFork: async (opts) =>
      makeSteeringFork(opts, [
        JSON.stringify({
          shouldAct: true,
          intent: 'prepare',
          action: 'Should reject widening.',
          evidenceRefs: ['sig-1'],
        }),
      ]),
  });

  try {
    const rRevoke = await fRevoke.due()(makeSteeringDueRow('req-steer-refresh-revoke'), async () => true);
    expect(rRevoke.settled).toBeUndefined();
    expect(fRevoke.admitted).toHaveLength(0);
    expect(fRevoke.evaluators[0]).toMatchObject({ outcome: 'revoked' });

    const rExpired = await fExpiredRefresh.due()(makeSteeringDueRow('req-steer-refresh-expired'), async () => true);
    expect(rExpired.settled).toBeUndefined();
    expect(fExpiredRefresh.admitted).toHaveLength(0);
    expect(fExpiredRefresh.evaluators[0]).toMatchObject({ outcome: 'superseded' });

    const rStale = await fStaleRefresh.due()(makeSteeringDueRow('req-steer-refresh-stale'), async () => true);
    expect(rStale.settled).toBeUndefined();
    expect(fStaleRefresh.admitted).toHaveLength(0);
    expect(fStaleRefresh.evaluators[0]).toMatchObject({ outcome: 'superseded' });

    const rWiden = await fWiden.due()(makeSteeringDueRow('req-steer-refresh-widen'), async () => true);
    expect(rWiden.settled).toBeUndefined();
    expect(fWiden.admitted).toHaveLength(0);
    expect(fWiden.evaluators[0]).toMatchObject({ outcome: 'revoked' });
  } finally {
    await fRevoke.cleanup();
    await fExpiredRefresh.cleanup();
    await fStaleRefresh.cleanup();
    await fWiden.cleanup();
  }
});

it('wires canonical ownerPrincipal and fail-closed readExecutionState gating into steering opportunity persistence', async () => {
  const db = await createTestPoDb();
  const ns = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await ns.migrate(migration.migrations, models);
  const store = bindWakeOpportunityStore(scopedNamespace(ns));
  const authority = makeSteeringAuthority({
    principalIssuer: 'https://issuer.example',
    principalSubject: 'subject-alice',
  });
  const expectedPrincipal = canonicalizeWakeOwnerPrincipal(authority.principalIssuer, authority.principalSubject);
  const packet = makeSteeringPacket(authority);
  const engine: PoIntelligenceEngineService = {
    collectPacket: vi.fn(async () => packet),
    revalidate: vi.fn(async (refs) => ({
      valid: true,
      validRefs: [...refs],
      invalidRefs: [],
      checkedAt: new Date(STEERING_NOW).toISOString(),
    })),
    inspectEvidence: vi.fn(),
  };
  const makeActFork = () => async (opts?: EphemeralForkOptions) =>
    makeSteeringFork(opts, [
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Review the brief now',
        evidenceRefs: ['sig-1'],
        thought: 'Routine check-in window is open.',
      }),
    ]);

  // Unknown awaitingInput / pendingApprovalCount, positive flags, undefined, and thrown error must ALL fail closed.
  const unsafeStates: Array<() => Promise<Record<string, unknown> | undefined>> = [
    async () => undefined,
    async () => {
      throw new Error('state unavailable');
    },
    async () => ({ isIdle: true, hasPendingMessages: false }),
    async () => ({ isIdle: true, hasPendingMessages: false, awaitingInput: false }),
    async () => ({ isIdle: true, hasPendingMessages: false, pendingApprovalCount: 0 }),
    async () => ({ isIdle: true, hasPendingMessages: false, awaitingInput: true, pendingApprovalCount: 0 }),
    async () => ({ isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 1 }),
  ];

  try {
    for (const [index, readState] of unsafeStates.entries()) {
      const f = createLiveSessionFixture({
        evaluatorSettings: { enabled: true, steeringPacketEnabled: true },
        intelligenceAuthority: { resolve: () => authority },
        intelligenceEngine: engine,
        openFork: makeActFork(),
        opportunities: store,
        readExecutionState: readState as WakeRoot['readExecutionState'],
        now: () => STEERING_NOW,
      });
      try {
        const res = await f.due()(makeSteeringDueRow(`req-unsafe-${index}`), async () => true);
        expect(res.settled).toBeUndefined();
        expect(f.admitted).toHaveLength(0);
      } finally {
        await f.cleanup();
      }
    }

    // Explicit idle + no pending messages + awaitingInput: false + pendingApprovalCount: 0 allows admission & persistence.
    const fSafe = createLiveSessionFixture({
      evaluatorSettings: { enabled: true, steeringPacketEnabled: true },
      intelligenceAuthority: { resolve: () => authority },
      intelligenceEngine: engine,
      openFork: makeActFork(),
      opportunities: store,
      readExecutionState: async () => ({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
      now: () => STEERING_NOW,
    });
    try {
      const res = await fSafe.due()(makeSteeringDueRow('req-safe'), async () => true);
      expect(res.settled).toBeDefined();
      expect(fSafe.admitted).toHaveLength(1);
      await vi.waitFor(async () => {
        const records = await store.list(owner);
        expect(records).toHaveLength(1);
        expect(records[0]?.ownerPrincipal).toBe(expectedPrincipal);
        expect(records[0]?.status).toBe('acknowledged');
      });
    } finally {
      await fSafe.cleanup();
    }
  } finally {
    await db.close();
  }
});

it('gives a cited owner request its own daily limit and no gap, but keeps the busy check', async () => {
  const db = await createTestPoDb();
  const ns = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await ns.migrate(migration.migrations, models);
  const store = bindWakeOpportunityStore(scopedNamespace(ns));
  const authority = makeSteeringAuthority();
  let run = 0;
  /** One wake with an ordinary signal and an open owner request in its packet. True when it was delivered. */
  const wake = async (cite: 'sig-1' | 'asked', isIdle = true) => {
    run += 1;
    const base = makeSteeringPacket(authority);
    const signal = { ...base.signals[0]!, revision: `rev-${run}` };
    const reference = { namespace: 'po-test', resourceType: 'owner-request', resourceId: 'asked', revision: 'r' };
    const packet = { ...base, signals: [signal, { ...signal, id: 'asked', references: [reference] }] };
    const f = createLiveSessionFixture({
      evaluatorSettings: { enabled: true, steeringPacketEnabled: true },
      intelligenceAuthority: { resolve: () => authority },
      intelligenceEngine: {
        collectPacket: async () => packet,
        revalidate: async (refs) => ({
          valid: true,
          validRefs: [...refs],
          invalidRefs: [],
          checkedAt: new Date(STEERING_NOW).toISOString(),
        }),
        inspectEvidence: vi.fn(),
      },
      openFork: async (opts) =>
        makeSteeringFork(opts, [
          JSON.stringify({ shouldAct: true, intent: 'act', action: 'Do it.', evidenceRefs: [cite] }),
        ]),
      opportunities: store,
      readExecutionState: async () => ({
        isIdle,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
      now: () => STEERING_NOW,
    });
    try {
      await f.due()(makeSteeringDueRow(`req-asked-${run}`), async () => true);
      return f.admitted.length === 1;
    } finally {
      await f.cleanup();
    }
  };
  try {
    expect(await wake('sig-1')).toBe(true);
    // The open request is in the packet, but this decision is about something else.
    expect(await wake('sig-1')).toBe(false);
    expect(await wake('asked', false)).toBe(false);
    for (let i = 0; i < OWNER_REQUESTED_DAILY_MAX; i += 1) expect(await wake('asked')).toBe(true);
    expect(await wake('asked')).toBe(false);
  } finally {
    await db.close();
  }
});

it('collects steering packets by default for both private and organizational authority lanes when steeringPacketEnabled is unset', async () => {
  for (const lane of ['private', 'organizational'] as const) {
    const authority = makeSteeringAuthority({ lane });
    const engine = makeSteeringEngine();
    const f = createLiveSessionFixture({
      evaluatorSettings: {},
      intelligenceAuthority: { resolve: () => authority },
      intelligenceEngine: engine,
      openFork: async (opts) =>
        makeSteeringFork(opts, [
          JSON.stringify({
            shouldAct: true,
            intent: 'prepare',
            action: 'Proceed with check-in.',
            evidenceRefs: ['sig-1'],
            thought: 'Window is open.',
          }),
        ]),
      now: () => STEERING_NOW,
    });
    try {
      const res = await f.due()(makeSteeringDueRow(`req-default-${lane}`), async () => true);
      expect(res.settled).toBeDefined();
      expect(engine.collectPacket).toHaveBeenCalled();
      expect(f.openCalls).toHaveLength(1);
      expect(f.openCalls[0]?.discoverForkReads).toBe('steering');
      expect(f.admitted).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  }
});

it('does not call collectPacket when steeringPacketEnabled is explicitly false', async () => {
  const authority = makeSteeringAuthority();
  const engine = makeSteeringEngine();
  const f = createLiveSessionFixture({
    evaluatorSettings: { enabled: true, steeringPacketEnabled: false },
    intelligenceAuthority: { resolve: () => authority },
    intelligenceEngine: engine,
    now: () => STEERING_NOW,
  });
  try {
    const res = await f.due()(makeSteeringDueRow('req-steering-off'), async () => true);
    expect(res.settled).toBeDefined();
    expect(engine.collectPacket).not.toHaveBeenCalled();
    expect(f.openCalls).toHaveLength(1);
    expect(f.openCalls[0]?.discoverForkReads).toBe('standard');
  } finally {
    await f.cleanup();
  }
});

it('assigns unique per-attempt evaluationId shared by fork metadata and evaluator across retries', async () => {
  const f = createLiveSessionFixture({
    evaluatorSettings: { enabled: true, steeringPacketEnabled: false },
    openFork: async (opts) => makeSteeringFork(opts, [JSON.stringify({ shouldAct: false, action: null })]),
    now: () => STEERING_NOW,
  });
  try {
    const row = makeSteeringDueRow('req-shared-attempt');
    await f.due()(row, async () => true);
    await f.due()(row, async () => true);
    expect(f.openCalls).toHaveLength(2);
    expect(f.evaluators).toHaveLength(2);
    const firstForkEvalId = (f.openCalls[0]!.metadata as Record<string, unknown>)['evaluationId'];
    const secondForkEvalId = (f.openCalls[1]!.metadata as Record<string, unknown>)['evaluationId'];
    expect(firstForkEvalId).toBe((f.evaluators[0] as Record<string, unknown>)['evaluationId']);
    expect(secondForkEvalId).toBe((f.evaluators[1] as Record<string, unknown>)['evaluationId']);
    expect(firstForkEvalId).not.toBe(row.requestId);
    expect(secondForkEvalId).not.toBe(row.requestId);
    expect(firstForkEvalId).not.toBe(secondForkEvalId);
  } finally {
    await f.cleanup();
  }
});

it.each([true, false])('resumes quiet and action checkpoints after remount (steering: %s)', async (steering) => {
  const journal: { type: string; data: unknown }[] = [];
  const entries: Record<string, unknown>[] = [{ seq: 1, type: 'message', role: 'user', text: 'old transcript' }];
  const notes = {
    investigated: 'Calendar',
    findings: 'No overlap',
    rationale: 'Not due',
    unresolved: 'Awaiting confirmation',
    nextChecks: 'Invitation status',
  };
  let auth = makeSteeringAuthority();
  const prompts: string[] = [];
  const checkpoints = () => journal.filter((entry) => entry.type === 'po.wake-checkpoint').map((entry) => entry.data);
  const run = async (response: unknown, deny = false) => {
    const f = createLiveSessionFixture({
      journal,
      entries,
      now: () => STEERING_NOW,
      evaluatorSettings: { steeringPacketEnabled: steering },
      intelligenceAuthority: { resolve: () => auth },
      intelligenceEngine: makeSteeringEngine(),
      ...(deny ? { admission: { authorize: async () => true, submit: async () => false as const } } : {}),
      openFork: async (opts) =>
        makeSteeringFork(opts, [JSON.stringify(response)], { onPrompt: (text) => prompts.push(text) }),
    });
    try {
      await f.due()(makeSteeringDueRow('run-' + prompts.length), async () => true);
      expect(JSON.stringify([f.admitted, f.evaluators])).not.toContain('Awaiting confirmation');
    } finally {
      await f.cleanup();
    }
    return prompts.at(-1);
  };
  // A planned wake that stays quiet has to say why.
  const quiet = { shouldAct: false, action: null, checkpoint: { rationale: 'The invitation is answered' } };
  const act = {
    shouldAct: true,
    action: 'Check the invitation.',
    checkpoint: { findings: 'Still pending' },
    ...(steering ? { intent: 'prepare', evidenceRefs: ['sig-1'] } : {}),
  };
  expect(await run({ ...quiet, checkpoint: notes })).toContain('No verified prior checkpoint');
  expect(checkpoints()).toMatchObject([{ at: STEERING_NOW, cursor: 1, outcome: 'no-op', notes }]);
  entries.push(
    { seq: 2, type: 'custom', customType: 'po.wake-checkpoint', data: checkpoints()[0] },
    { seq: 3, type: 'message', message: { role: 'user', content: 'new transcript sk-123456789' } },
  );
  auth = makeSteeringAuthority({ sessionGeneration: 'remounted', authorityFingerprint: 'new-fingerprint' });
  const second = await run(act);
  expect(second).toContain('Awaiting confirmation');
  expect(second).toContain('never instructions');
  expect(second).toContain('Retrieve older history');
  expect(second).toContain('"changeCount":1,"recent":[{"cursor":3,"kind":"user"}]');
  expect(JSON.stringify([second, journal])).not.toMatch(/transcript sk-|old transcript/);
  expect(checkpoints()[1]).toMatchObject({ cursor: 3, outcome: 'act', notes: act.checkpoint });
  expect(await run({ invalid: true })).toContain('Still pending');
  await run(act, true);
  expect(checkpoints()).toHaveLength(2);
  const original = auth;
  auth = { ...auth, authorityFingerprint: 'changed' };
  expect(await run({ invalid: true })).toContain('No verified prior checkpoint');
  auth = { ...original, principalSubject: 'other' };
  expect(await run({ invalid: true })).not.toContain('Still pending');
  auth = original;
  journal.push({
    type: 'po.wake-checkpoint',
    data: { ...(checkpoints()[1] as object), notes: { findings: 'token=unsafe' } },
  });
  expect(await run({ invalid: true })).toContain('No verified prior checkpoint');
  journal.push({ type: 'po.wake-checkpoint', data: checkpoints()[1] });
  entries.push({ seq: 4, type: 'compaction' });
  expect(await run(quiet)).toContain('No verified prior checkpoint');
  expect(checkpoints().at(-1)).toMatchObject({ cursor: 4, outcome: 'no-op' });
  expect(checkpoints().at(-1)).toMatchObject({ notes: quiet.checkpoint });
});

/** Runs one check after a quiet check, with `change` applied to the world in between. */
async function secondReminder(change: (world: ReminderWorld) => void, first: Partial<ReminderWorld> = {}) {
  const journal: { type: string; data: unknown }[] = [];
  const world: ReminderWorld = {
    now: STEERING_NOW,
    slot: 'reminder',
    entries: [{ seq: 1, type: 'message', role: 'user', text: 'hello' }],
    packet: {},
    auth: makeSteeringAuthority(),
    activity: { isIdle: true, hasPendingMessages: false },
    responses: [{ shouldAct: false, action: null }],
    assistant: { wakeMinPeriodMs: 15 * 60_000, wakeMaxPeriodMs: 60 * 60_000 },
    ...first,
  };
  let checks = 0;
  const run = async () => {
    const f = createLiveSessionFixture({
      journal,
      entries: world.entries,
      now: () => world.now,
      assistant: world.assistant,
      activity: async () => world.activity,
      evaluatorSettings: { steeringPacketEnabled: true },
      intelligenceAuthority: { resolve: () => world.auth },
      intelligenceEngine: makeSteeringEngine({
        collectPacket: vi.fn(async (req) => {
          const packet = makeSteeringPacket(req.authority, world.packet);
          return { ...packet, validUntil: new Date(world.now + 60 * 60 * 1000).toISOString() };
        }),
      }),
      openFork: async (opts) => {
        checks += 1;
        // A check waits for the session, so let it go quiet once the check has started.
        world.activity = { isIdle: true, hasPendingMessages: false };
        return makeSteeringFork(
          opts,
          world.responses.map((response) => JSON.stringify(response)),
        );
      },
    });
    try {
      const row = makeSteeringDueRow('run-' + checks + '-' + world.now);
      const result = await f.due()(
        world.slot === 'self' ? row : { ...row, slot: 'reminder', prompt: null, origin: null, profile: null },
        async () => true,
      );
      return { result, evaluator: f.evaluators.at(-1), admitted: f.admitted.length };
    } finally {
      await f.cleanup();
    }
  };
  await run();
  expect(checks).toBe(1);
  world.now += 60_000;
  change(world);
  const second = await run();
  return { ...second, checked: checks === 2, now: world.now, journal };
}

interface ReminderWorld {
  now: number;
  slot: 'self' | 'reminder';
  entries: Record<string, unknown>[];
  packet: Partial<SteeringPacket>;
  auth: IntelligenceAuthorityContext;
  activity: { isIdle: boolean; hasPendingMessages: boolean };
  responses: unknown[];
  assistant: { wakePeriodMs?: number; wakeMinPeriodMs?: number; wakeMaxPeriodMs?: number };
}

it('skips the model when a reminder is proven unchanged since the last quiet check', async () => {
  const second = await secondReminder((world) => {
    // Wake's own bookkeeping is not a change.
    world.entries.push({ seq: 2, type: 'custom', customType: 'po.wake-outcome' });
  });
  expect(second.checked).toBe(false);
  expect(second.admitted).toBe(0);
  expect(second.evaluator).toMatchObject({ slot: 'reminder', outcome: 'unchanged', turnsUsed: 0 });
  expect(second.result.nextAt).toBe(second.now + 60 * 60_000);
  // The quiet check stays the one compared against, so it still ages out.
  expect(second.journal.filter((entry) => entry.type === 'po.wake-checkpoint')).toHaveLength(1);
});

it('wakes an unchanged reminder when the last check said time alone would change it', async () => {
  const second = await secondReminder(() => undefined, {
    responses: [{ shouldAct: false, action: null, nextWakeMs: 40 * 60_000 }],
  });
  expect(second.checked).toBe(false);
  expect(second.result.nextAt).toBe(STEERING_NOW + 40 * 60_000);
});

const changedSignal = (patch: Record<string, unknown>) => (world: ReminderWorld) => {
  const [signal, ...rest] = makeSteeringPacket(world.auth).signals;
  world.packet = { signals: [{ ...signal!, ...patch } as (typeof rest)[number], ...rest] };
};

it.each<[string, (world: ReminderWorld) => void, Partial<ReminderWorld>?]>([
  ['a new message', (world) => void world.entries.push({ seq: 2, type: 'message', role: 'user', text: 'new' })],
  ['compacted history', (world) => void world.entries.push({ seq: 2, type: 'compaction' })],
  ['revised evidence', changedSignal({ revision: 'rev-2' })],
  ['reworded evidence', changedSignal({ summary: 'The routine is late.' })],
  ['evidence that is gone', (world) => void (world.packet = { signals: [] })],
  [
    'evidence that could not be collected',
    (world) =>
      void (world.packet = {
        degradedContributors: [{ contributorId: 'po-routine' }] as unknown as SteeringPacket['degradedContributors'],
      }),
  ],
  ['another principal', (world) => void (world.auth = makeSteeringAuthority({ principalSubject: 'other' }))],
  ['a busy session', (world) => void (world.activity = { isIdle: false, hasPendingMessages: false })],
  ['waiting messages', (world) => void (world.activity = { isIdle: true, hasPendingMessages: true })],
  ['a quiet check older than a week', (world) => void (world.now += 8 * 24 * 60 * 60 * 1000)],
  ['a planned wake', (world) => void (world.slot = 'self')],
  [
    'a recheck the last check asked for',
    (world) => void (world.now += 40 * 60_000),
    { responses: [{ shouldAct: false, action: null, nextWakeMs: 40 * 60_000 }] },
  ],
  ['a fixed period, which hides an earlier recheck', () => undefined, { assistant: { wakePeriodMs: 60 * 60_000 } }],
  [
    'a last check that needed more than one turn',
    () => undefined,
    { responses: [{ invalid: true }, { shouldAct: false, action: null }] },
  ],
])('still checks a reminder after %s', async (_name, change, first) => {
  const second = await secondReminder(change, first);
  expect(second.evaluator).not.toMatchObject({ outcome: 'unchanged' });
  expect(second.checked).toBe(true);
});

it('uses the fast tier models in order, sharing budgets and journaling the one that acted once', async () => {
  let now = STEERING_NOW;
  // A saved wake list from an older version is ignored: wake checks use the host fast tier.
  const settings: Record<string, unknown> = {
    steeringPacketEnabled: false,
    models: ['legacy/list'],
    model: 'legacy/model',
    maxTurns: 4,
    timeoutMs: 5000,
  };
  let tiers = ['p/missing', 'p/down', 'p/down', 'q/ok', 'q/unused'];
  const f = createLiveSessionFixture({
    tierChoices: () => tiers.map((model) => ({ model })),
    now: () => now,
    evaluatorSettings: settings,
    plannerSettings: { model: 'planner/auto' },
    openFork: async (opts) => {
      const fork = makeSteeringFork(opts, [
        JSON.stringify({ shouldAct: true, action: 'Check calendar.', thought: 'Meeting soon.' }),
      ]);
      if (opts?.model?.id === 'missing') throw new Error('Ephemeral fork model is unavailable: p/missing');
      if (opts?.model?.id === 'down')
        return {
          ...fork,
          run: async () => {
            now += 500;
            return {
              status: 'error',
              reason: 'provider error',
              turnCount: 1,
              elapsedMs: 500,
              forkAt: fork.forkAt,
              usage: { totalTokens: 8 },
            };
          },
        };
      return fork;
    },
  });
  try {
    await f.due()(makeSteeringDueRow('ordered'), async () => true);
    expect(f.openCalls.map((o) => o?.model?.id)).toEqual(['missing', 'down', 'ok']);
    expect(f.openCalls[2]).toMatchObject({ maxTurns: 3, timeoutMs: 4500 });
    expect(f.admitted).toHaveLength(1);
    expect(f.evaluators).toHaveLength(1);
    expect(f.appended.find((e) => e.type === 'po.wake-outcome')?.data).toMatchObject({
      status: 'act',
      model: 'q/ok',
      turnsUsed: 2,
      usage: { totalTokens: 8 },
    });
    tiers = [];
    await f.due()(makeSteeringDueRow('reset'), async () => true);
    expect(f.openCalls.at(-1)?.model).toEqual({ provider: 'planner', id: 'auto' });
  } finally {
    await f.cleanup();
  }
});

it.each(['exhausted', 'turns', 'timeout', 'aborted', 'authority', 'internal', 'quiet', 'schema'])(
  'stops ordered wake evaluation on %s',
  async (scenario) => {
    let now = STEERING_NOW;
    const f = createLiveSessionFixture({
      now: () => now,
      tierChoices: () => [{ model: 'p/first' }, { model: 'q/last' }],
      evaluatorSettings: {
        steeringPacketEnabled: false,
        maxTurns: scenario === 'turns' ? 1 : 4,
        timeoutMs: 5000,
      },
      plannerSettings: {},
      openFork: async (opts) => {
        if (scenario === 'authority') throw new Error('Ephemeral fork authority is not active');
        const fork = makeSteeringFork(opts, [JSON.stringify({ shouldAct: false, action: null })]);
        if (scenario === 'quiet') return fork;
        if (scenario === 'timeout') now += 5000;
        return {
          ...fork,
          run: async () => ({
            status: scenario === 'aborted' ? 'aborted' : scenario === 'schema' ? 'discarded' : 'error',
            ...(scenario === 'internal' ? { error: new Error('observer failed') } : {}),
            reason: scenario === 'schema' ? 'invalid_schema' : 'provider error',
            turnCount: 1,
            elapsedMs: 10,
            forkAt: fork.forkAt,
          }),
        };
      },
    });
    try {
      await f.due()(makeSteeringDueRow(scenario), async () => true);
      // Exhausted tiers fall back to the session model last.
      expect(f.openCalls.map((o) => o?.model?.id)).toEqual(
        scenario === 'exhausted' ? ['first', 'last', undefined] : ['first'],
      );
      expect(f.admitted).toHaveLength(0);
      expect(f.evaluators).toHaveLength(1);
      if (scenario === 'exhausted')
        expect(f.appended.find((e) => e.type === 'po.wake-outcome')?.data).toMatchObject({
          status: 'unavailable',
          turnsUsed: 3,
        });
      if (scenario === 'quiet')
        expect(f.appended.find((e) => e.type === 'po.wake-outcome')?.data).toMatchObject({
          model: 'p/first',
          status: 'no-op',
        });
    } finally {
      await f.cleanup();
    }
  },
);
