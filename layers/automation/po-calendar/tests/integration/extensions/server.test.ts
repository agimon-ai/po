import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PO_FEDERATION_CLIENT_SERVICE, type PoFederationClient } from '@agimon-ai/po-core';
import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
  type PoHeadlessSession,
} from '@agimon-ai/po-core/headless';
import { COORDINATOR_SESSION_PROVENANCE, type PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { createDirectHarnessRuntime, type DirectHarnessRuntimeOptions } from '@agimon-ai/po-core/server';
import {
  defineServiceContract,
  loadServerPackages,
  PO_SESSION_FILES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { poHubChannelHarness, type PoHubChannelHarness } from '@agimon-ai/po-core/testing';
import { PO_WORKFLOW_OUTCOME_CONTRACT, type PoWorkflowOutcomeService } from '@agimon-ai/po-core/workflow';
import { PO_DB_CONTRACT } from '@agimon-ai/po-db';
import { serverPlugin as poDbServerPlugin } from '@agimon-ai/po-db/extensions/server';
import { createHistoryOwnership, createNodePlatform } from '@agimon-ai/po-host-node';
import { createProfileSources, PROFILE_SOURCES_SERVICE, type ProfileSources } from '@agimon-ai/po-profile';
import { Logger, Tracer } from 'effect';
import { Check } from 'typebox/value';
import { afterEach, expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
import { serverPlugin } from '../../../generated/server';
import { CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE } from '../../../src/constants/calendar';
import { CalendarEventInputSchema } from '../../../src/schemas/calendar';
import { CalendarAgentDraftSchema } from '../../../src/schemas/calendarApi';
import { createCalendarRoot } from '../../../src/services/calendarRoot';
import { createCalendarRoot as createEdgeCalendarRoot } from '../../../src/services/calendarRoot/index.edge';
import {
  CALENDAR_ROOT_SERVICE,
  type CalendarRoot,
  type CalendarOwnerOptions,
} from '../../../src/services/calendarRoot/type';
import type { CalendarSetupResult } from '../../../src/services/calendarSetup/type';
import type { CalendarEvent, CalendarEventInput, CalendarOwner } from '../../../src/types/calendar';
import type { CalendarWorkerRequest } from '../../../src/types/calendarApi';
import { draft } from '../../unit/services/calendarScopeTestSupport';
import { eventInput, fixtureStore } from '../../unit/services/calendarTestSupport';

async function admitted(scope: PoServerScope, ...plugins: (typeof serverPlugin)[]) {
  const entries = plugins.map(({ name }) => ({
    packageName: name,
    module: name,
    url: 'file:///fixture/' + name,
    entry: 'server.ts',
    required: false,
    scopes: [scope.level],
    owners: [{ preset: 'test', layer: 'default' }],
  }));
  return (
    await loadServerPackages(scope.level, {
      entries,
      trustedStorageSources: new Map(entries.map((entry) => [entry.packageName, entry])),
      preset: 'test',
      activeLayers: [],
      importer: async (url) => ({ default: plugins[entries.findIndex((entry) => entry.url === url)] }),
    })
  ).packages;
}
const FEDERATION_CLIENT = defineServiceContract<PoFederationClient>()(PO_FEDERATION_CLIENT_SERVICE, {
  scope: 'host',
  description: 'Federation client for the Calendar integration test.',
});
const PROFILE_SOURCES = defineServiceContract<ProfileSources>()(PROFILE_SOURCES_SERVICE, {
  scope: 'host',
  description: 'Profile sources for the Calendar integration test.',
});
const calendarRootOf = (scope: PoServerScope) => scope.resolve(CALENDAR_ROOT_SERVICE) as CalendarRoot;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'po-calendar-mounted-'));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const spans: Tracer.Span[] = [];
  const platform = createNodePlatform({
    homeDirectory: home,
    temporaryDirectory: home,
    sessionsRoot: path.join(home, 'sessions'),
  });
  const global = await PoServerScope.open('host');
  cleanup.push(() => global.dispose());
  const bridge = {
    scopes: (): PoHubSessionScope[] => [{ sessionId: 'session', workspaceId: 'workspace', cwd: home }],
    homeWorkspaceId: vi.fn<() => string | undefined>(),
    resolveCreator: vi.fn<NonNullable<NonNullable<PoApiContext['sessionService']>['resolveCreator']>>(),
    dormant: () => [{ sessionId: 'sleeping', workspaceId: 'workspace', name: 'Sleeping' }],
    isLive: () => true,
    create: vi.fn(async () => ({ sessionId: 'created', workspaceId: 'workspace', cwd: home })),
    close: vi.fn(async () => undefined),
    prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    readExecutionState: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
    release: vi.fn(async () => undefined),
    revive: vi.fn(async () => undefined),
  };
  const commands: PoHeadlessCommand[] = [];
  const tools: PoHeadlessTool[] = [];
  const activities: Promise<unknown>[] = [];
  const disposed = vi.fn();
  const register = () => ({ dispose: disposed });
  const agent = {
    context: { selection: { state: { mode: ['calendar'] } }, client: { setStatus: vi.fn(), notify: vi.fn() } },
    changeSelection: vi.fn(),
    subscribeSelection: vi.fn(() => () => undefined),
    registerCommand: (command: PoHeadlessCommand) => {
      commands.push(command);
      return register();
    },
    registerTool: (tool: PoHeadlessTool) => {
      tools.push(tool);
      return register();
    },
    registerResource: vi.fn(register),
    registerHook: vi.fn(register),
    registerActivity(activity: PoHeadlessActivity) {
      const started = Promise.resolve(activity.start({ cwd: home } as PoHeadlessExecutionContext));
      activities.push(started);
      return {
        dispose: async () => {
          const stop = await started;
          await stop();
        },
      };
    },
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService;
  const mount = async (
    scope: PoServerScope,
    options: { workflow?: boolean; withDb?: boolean; notices?: string[]; session?: Partial<PoHeadlessSession> } = {},
  ) => {
    const workflowMigration = new URL('../../../../po-workflow/generated/migrations.ts', import.meta.url).href;
    const handlers = new Map<string, PoApiHandler>();
    const channels = new Map<string, PoHubChannelHarness>();
    const context: PoApiContext = {
      scope: scope.level,
      cwd: home,
      homeDirectory: home,
      environment: { PO_TEST: '1', HOME: home },
      ...(scope.level !== 'host' ? { workspaceId: 'workspace', workspaceRoot: home } : {}),
      ...(scope.level === 'session' ? { sessionId: 'session' } : {}),
      sessionService: bridge as unknown as PoApiContext['sessionService'],
      repositories: () => [{ id: 'workspace', name: 'Test', path: home, active: true }],
      onNotice: vi.fn(),
    };
    const host: PoServerHostService = {
      scope: scope.level,
      context,
      registerApi(api) {
        const handler = api.start(context);
        handlers.set(api.basePath, handler);
        return {
          mounted: true,
          dispose() {
            handler.close();
            if (handlers.get(api.basePath) === handler) handlers.delete(api.basePath);
          },
        };
      },
      registerChannel(channel) {
        const mounted = poHubChannelHarness(channel, { sessions: [] });
        channels.set(channel.frameType, mounted);
        return { mounted: true, dispose: () => mounted.close() };
      },
      registerMethod: register,
      mounted: () => [...handlers.keys()],
      mountedChannels: () => [],
    };
    await scope.serve({
      host,
      platform: {
        ...platform,
        dbMigrationSources: [
          {
            ownerPackage: '@agimon-ai/po-calendar',
            required: true,
            contributions: migrations,
            models: models.sqlite,
          },
          ...(options.workflow
            ? [
                {
                  ownerPackage: '@agimon-ai/po-workflow',
                  required: true,
                  contributions: (await import(workflowMigration)).default,
                  models: (await import(workflowMigration)).models.sqlite,
                },
              ]
            : []),
        ],
        telemetry: {
          tracer: Tracer.make({
            span: (options) => {
              const span = Tracer.nativeTracer.span(options);
              spans.push(span);
              return span;
            },
          }),
          logger: Logger.defaultLogger,
          endpointSource: 'none',
          flush: async () => {},
        },
      },
    });
    if (scope.level === 'session')
      await scope.bind(
        PoHeadlessHost,
        options.session
          ? { ...agent, context: { ...agent.context, session: options.session as PoHeadlessSession } }
          : agent,
      );
    // The Node host installs po-db at the global level before calendar, whose global root waits for it.
    const withDb = options.withDb ?? true;
    await scope.install(
      await admitted(scope, ...(scope.level === 'host' && withDb ? [poDbServerPlugin, serverPlugin] : [serverPlugin])),
      {
        onNotice(message) {
          if (!options.notices) throw new Error(message);
          options.notices.push(message);
        },
      },
    );
    await Promise.all(activities);
    if (!options.notices) expect(host.mounted()).toEqual(['calendar']);
    const request = (route: string, init?: RequestInit) =>
      Promise.resolve(handlers.get('calendar')!.fetch(new Request(`http://calendar${route}`, init)));
    return { request, handlers, context, channels };
  };
  return { home, global, mount, commands, tools, agent, bridge, disposed, spans };
}

it('keeps the canonical path failure as a private cause', async () => {
  const f = await fixture();
  await f.mount(f.global);
  const scope = calendarRootOf(f.global).forOwner({ level: 'workspace', workspaceId: 'workspace' }).scope;
  const creation = scope.create({
    title: 'Missing directory',
    prompt: 'Check',
    schedule: { kind: 'interval', seconds: 30 },
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: path.join(f.home, 'private-missing') },
  });
  await expect(creation).rejects.toMatchObject({
    status: 400,
    message: 'The session directory is unavailable.',
    cause: expect.anything(),
  });
  await expect(creation.catch((error: unknown) => Object.keys(error as Error))).resolves.not.toContain('cause');
});

// Allow for the cold Workflow import and both sequential 5s completion waits.
it('runs a session-owned Calendar workflow directly in its owner session, never in one created for the run', async () => {
  const f = await fixture();
  // Calendar has no production dependency on optional Workflow. Load its real generated entry
  // as a host would, without adding a package dependency just for this integration fixture.
  const workflowEntry = new URL('../../../../po-workflow/generated/server.ts', import.meta.url).href;
  const { serverPlugin: workflowPlugin } = (await import(workflowEntry)) as {
    serverPlugin: typeof serverPlugin;
  };
  const key = 'hierarchy.workflow.yml';
  await writeFile(
    path.join(f.home, key),
    'name: Hierarchy\nsessionConfig:\n  preset: dev\njobs:\n  check:\n    steps:\n      - run: "true"\n',
  );
  const events = new EventTarget();
  const publishedRuns = vi.fn();
  const directEvents: NonNullable<PoApiContext['directEvents']> = {
    close() {},
    publish(type, sessionId, payload) {
      if (type === 'workflow_runs' && sessionId === 'session') publishedRuns(payload);
      events.dispatchEvent(new CustomEvent(JSON.stringify([type, sessionId]), { detail: payload }));
    },
    subscribe(type, sessionId, listener) {
      const key = JSON.stringify([type, sessionId]);
      const receive = (event: Event) => listener((event as CustomEvent<unknown>).detail);
      events.addEventListener(key, receive);
      return () => events.removeEventListener(key, receive);
    },
  };
  // Workflow runs the launch in the session that owns it, so the owner API boundary must stay unused.
  const requestApi = vi.fn<NonNullable<PoApiContext['requestApi']>>(async () => Response.json({}));
  Object.assign(f.agent.context, {
    cwd: f.home,
    repoRoot: f.home,
    sessionId: 'session',
    environment: { HOME: f.home },
    session: { appendMessage: vi.fn(), appendCustomEntry: vi.fn(), admitMessage: vi.fn() },
  });
  Object.assign(f.agent, {
    assertActive: vi.fn(),
    registerToolRestriction: () => ({ dispose() {} }),
  });
  await f.mount(f.global, { workflow: true });
  const workspace = await PoServerScope.open('workspace', f.global);
  const session = await PoServerScope.open('session', workspace);
  const mounted = await f.mount(session);
  Object.assign(mounted.context, { directEvents, requestApi });
  // Keep the native terminal socket below the macOS Unix path limit.
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'wf-'));
  cleanup.unshift(() => rm(temporaryDirectory, { recursive: true, force: true }));
  await session.bind(PO_SESSION_FILES_CONTRACT, { temporaryDirectory } as never);
  await session.install(await admitted(session, workflowPlugin), {
    onNotice(message) {
      throw new Error(message);
    },
  });
  const root = calendarRootOf(f.global);
  const scope = root.forOwner({ level: 'session', sessionId: 'session', workspaceId: 'workspace' }).scope;
  const event = await scope.create({
    title: 'Hierarchy',
    schedule: { kind: 'once', at: Date.now() + 3_600_000, tz: 'UTC' },
    workflow: { key },
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
  });
  await scope.action(event.id, 'run-now');
  await vi.waitFor(async () =>
    expect((await scope.history(event.id)).occurrences[0]).toMatchObject({
      state: 'succeeded',
      sessionId: 'session',
      workflowRun: {
        runId: expect.any(String),
        ownerSessionId: 'session',
        runKey: expect.stringMatching(/^hierarchy-/),
        registryWorkspace: 'default',
      },
    }),
  );
  expect(f.bridge.create).not.toHaveBeenCalledWith(expect.objectContaining({ sessionProvenance: 'workflow-session' }));
  expect(f.bridge.create).not.toHaveBeenCalledWith(expect.objectContaining({ sessionProvenance: 'calendar' }));
  expect(requestApi).not.toHaveBeenCalled();
  expect(f.bridge.readExecutionState).toHaveBeenCalledWith('session');
  expect(f.bridge.prompt).not.toHaveBeenCalled();
  expect(f.bridge.release).not.toHaveBeenCalled();
  // Calendar acknowledges registration, not completion. Keep the owning store bound
  // until the engine finishes, rather than racing the test fixture's teardown.
  await vi.waitFor(
    () =>
      expect(f.spans.find((span) => span.name === 'workflow.run')?.status).toMatchObject({
        _tag: 'Ended',
        exit: { _tag: 'Success' },
      }),
    { timeout: 5000 },
  );
  // The launcher still flushes its log after the engine span ends. Wait for the terminal run update.
  await vi.waitFor(
    () => expect(publishedRuns).toHaveBeenCalledWith({ runs: [expect.objectContaining({ outcome: 'success' })] }),
    { timeout: 5000 },
  );
  expect(f.spans.filter((span) => span.name === 'workflow.step.attempt')).toHaveLength(1);
}, 15_000);

it('recovers a Calendar workflow notice with no Workflow session mounted and commits it once on recipient wake', async () => {
  const f = await fixture();
  const receipt = { runId: 'workflow-run', ownerSessionId: 'created', runKey: 'nightly', registryWorkspace: 'test' };
  const outcome = vi.fn<PoWorkflowOutcomeService['read']>(async () => ({ pending: true }));
  await f.global.bind(PO_WORKFLOW_OUTCOME_CONTRACT, {
    read: outcome,
  });
  await f.mount(f.global);
  const root = calendarRootOf(f.global);
  const scoped = root.forOwner(
    { level: 'session', sessionId: 'session', workspaceId: 'workspace' },
    { creator: () => ({ sessionId: 'session', workspaceId: 'workspace' }) },
  ).scope;
  const event = await scoped.create({
    title: 'Nightly',
    schedule: { kind: 'once', at: Date.now() + 3_600_000, tz: 'UTC' },
    workflow: { key: 'nightly' },
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
  });
  f.bridge.resolveCreator.mockResolvedValue({ sessionId: 'session', live: true, match: 'creator' });
  const execute = vi.fn(async () => ({ workflowRun: receipt }));
  root.executors.register('session', { run: execute });
  await scoped.action(event.id, 'run-now');
  await vi.waitFor(async () => {
    await root.notices!.process();
    expect(outcome).toHaveBeenCalledWith(receipt);
  });
  // The launcher goes dormant after admission. Notice polling must not wake it or require its Workflow mount.
  f.bridge.scopes = () => [];
  f.bridge.dormant = () => [{ sessionId: 'session', workspaceId: 'workspace', name: 'Recipient' }];
  expect(f.bridge.revive).not.toHaveBeenCalled();
  outcome.mockResolvedValue({ outcome: 'succeeded' });
  await root.notices!.process();

  const streamSimple = vi.fn(() => {
    throw new Error('Calendar notice started a model turn');
  });
  const open = () =>
    createDirectHarnessRuntime({
      sessionId: 'session',
      cwd: f.home,
      platform: createNodePlatform({
        homeDirectory: f.home,
        sessionsRoot: path.join(f.home, 'sessions'),
        historyOwnership: createHistoryOwnership(),
      }),
      models: {
        getModels: () => [],
        getAvailable: async () => [],
        getModel: () => undefined,
        getAuth: vi.fn(),
        complete: vi.fn(),
        streamSimple,
      } as unknown as DirectHarnessRuntimeOptions['models'],
    });
  let runtime = await open();
  const followUp = vi.fn<NonNullable<PoHeadlessSession['admitMessage']>>();
  const append = vi.fn<NonNullable<PoHeadlessSession['appendMessageOnce']>>(async (message, requestId) =>
    runtime.appendMessage(
      { role: 'custom', customType: message.type, content: message.text, display: true, timestamp: Date.now() },
      requestId,
    ),
  );
  try {
    const workspace = await PoServerScope.open('workspace', f.global);
    const firstMount = await PoServerScope.open('session', workspace);
    await f.mount(firstMount, {
      session: {
        admitMessage: followUp,
        async appendMessageOnce(message, requestId) {
          await append(message, requestId);
          throw new Error('Delivery acknowledgement lost');
        },
      },
    });
    await root.notices!.process();
    expect(append).toHaveBeenCalled();
    const first = (await runtime.readEntries()).entries.filter((entry) => entry.type === 'message');
    expect(first).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({ content: 'Calendar event "Nightly" finished successfully.' }),
      }),
    ]);
    await firstMount.dispose();
    await runtime.dispose();

    runtime = await open();
    const secondMount = await PoServerScope.open('session', workspace);
    append.mockClear();
    await f.mount(secondMount, { session: { admitMessage: followUp, appendMessageOnce: append } });
    await root.notices!.process();
    await root.notices!.process();
    expect(append).toHaveBeenCalledTimes(1);
    expect((await runtime.readEntries()).entries.filter((entry) => entry.type === 'message')).toEqual(first);
    expect(followUp).not.toHaveBeenCalled();
    expect(streamSimple).not.toHaveBeenCalled();
    expect(f.bridge.revive).not.toHaveBeenCalled();
  } finally {
    await runtime.dispose();
  }
});

it('reads only this assistant’s enrolled-host events and finds open central fires beyond the first page', async () => {
  const f = await fixture();
  const owner = { level: 'session' as const, workspaceId: 'workspace', sessionId: 'session' };
  const now = Date.now();
  const event = {
    ...draft,
    id: 'central-event',
    owner: { ...owner, hostId: 'node' },
    homeHostId: 'central',
    revision: 1,
    status: 'active',
    nextDueAt: now + 172_800_000,
    createdAt: now,
    updatedAt: now,
  };
  const first = {
    id: 'skipped',
    eventId: event.id,
    revision: 1,
    dueAt: now,
    state: 'skipped',
    skippedCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  const calendarCall = vi.fn<NonNullable<PoFederationClient['calendarCall']>>(async ({ method, args }) => {
    if (method === 'listOwned')
      return { ok: true, value: [event, { ...event, id: 'peer', owner: { ...owner, hostId: 'peer-host' } }] };
    if (method !== 'history') throw new Error('Unexpected Calendar operation.');
    return {
      ok: true,
      value:
        args[1] === first.id
          ? { occurrences: [{ ...first, id: 'running', state: 'running' }] }
          : { occurrences: [first], cursor: first.id },
    };
  });
  const client: PoFederationClient = {
    hostId: () => 'node',
    owner: () => ({ issuer: 'https://po.test', subject: 'person' }),
    saveGrant: vi.fn(),
    fire: vi.fn(),
    calendarCall,
  };
  await f.global.bind(FEDERATION_CLIENT, client);
  await f.mount(f.global);
  const root = calendarRootOf(f.global);
  const schedule = await root.forOwner(owner).ownedSchedule!();
  expect(schedule.status).toBe('ok');
  if (schedule.status !== 'ok') throw new Error(schedule.reason);
  expect(schedule.events.map((row) => row.id)).toEqual([event.id]);
  expect(await schedule.busy(event.id)).toBe(true);
  expect(calendarCall).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: 'history', args: [event.id, first.id] }),
    expect.any(String),
  );
});
const appliedSetup: CalendarSetupResult = {
  digest: 'applied-setup',
  portable: true,
  assignment: { profile: 'applied-profile', preset: 'applied-preset', domains: ['work'], modes: ['calendar'] },
};

function registerSetup(
  root: CalendarRoot,
  sessionId: string,
  workspaceId = 'workspace',
  setup = appliedSetup,
  ready: CalendarOwnerOptions['ready'] = async () => undefined,
) {
  const lifetime = new AbortController();
  root.forOwner(
    { level: 'session', workspaceId, sessionId },
    { ready, setup: async () => setup, signal: lifetime.signal },
  );
  return lifetime;
}

async function centralFixture() {
  const f = await fixture();
  const queue = await fixtureStore(':memory:', undefined, { hostId: 'cloud' });
  cleanup.push(() => queue.poDb.close());
  queue.setNow(Date.now());
  const principal = { issuer: 'https://po.test', subject: 'person' };
  let event: CalendarEvent | undefined;
  const calendarWorker = vi.fn(async (input: Parameters<NonNullable<PoFederationClient['calendarWorker']>>[0]) => {
    const request = input as CalendarWorkerRequest;
    const context = {
      hostId: 'node',
      principal,
      workspaceId: event!.owner.level === 'global' ? 'workspace' : event!.owner.workspaceId,
      ...event!.centralJob!.lane,
    };
    switch (request.operation) {
      case 'receive':
        return queue.store.receive(context, request.input, Date.now());
      case 'start':
        return queue.store.start(context, request.input, Date.now());
      case 'settle':
        return queue.store.settle(context, request.input, Date.now());
      case 'reconcile':
        return queue.store.reconcile(context, request.input, Date.now());
    }
  });
  const client: PoFederationClient = {
    hostId: () => 'node',
    owner: () => principal,
    saveGrant: vi.fn(),
    fire: vi.fn(),
    calendarAuthorities: async () =>
      event
        ? [
            {
              workId: 'calendar/source',
              workspaceId: event.owner.level === 'global' ? 'workspace' : event.owner.workspaceId,
              ...event.centralJob!.lane,
            },
          ]
        : [],
    calendarCall: async (request) => {
      const input = {
        ...(request.args[request.method === 'writeSourced' ? 1 : 0] as CalendarEventInput),
        owner: request.owner as CalendarOwner,
      };
      event =
        request.method === 'writeSourced'
          ? (await queue.store.writeSourced(input, request.args[0] as NonNullable<CalendarEvent['source']>, 'create'))
              .event
          : await queue.store.create(input);
      return { ok: true, value: event };
    },
    calendarWorker,
  };
  await f.global.bind(FEDERATION_CLIENT, client);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const mounted = await f.mount(f.global);
  const root = calendarRootOf(f.global);
  await vi.advanceTimersByTimeAsync(0);
  const poll = () => vi.advanceTimersByTimeAsync(15_000);
  const enqueue = async (input: CalendarEventInput) => {
    event = await queue.store.create(input);
    await queue.store.runNow(event.id, Date.now());
    return event;
  };
  return { ...f, queue, root, mounted, principal, poll, enqueue, calendarWorker, client };
}

it.each(['prompt', 'failed', 'interrupted'] as const)(
  'executes central Node jobs through the durable worker and preserves %s outcomes',
  async (outcome) => {
    const f = await centralFixture();
    const setup = { ...appliedSetup, portable: false };
    registerSetup(f.root, 'session', 'workspace', setup);
    f.bridge.create.mockImplementation(async () => {
      registerSetup(f.root, 'created', 'workspace', setup);
      f.bridge.scopes = () => [
        { sessionId: 'session', workspaceId: 'workspace', cwd: f.home },
        { sessionId: 'created', workspaceId: 'workspace', cwd: f.home },
      ];
      return { sessionId: 'created', workspaceId: 'workspace', cwd: f.home };
    });
    const scoped = f.root.forOwner({ level: 'workspace', workspaceId: 'workspace' }).scope;
    const run = vi.fn(async () => ({ state: outcome === 'prompt' ? ('succeeded' as const) : outcome, summary: 'ran' }));
    f.root.executors.register('created', { run });
    const created = await scoped.create({
      title: 'Central work',
      ...(outcome === 'prompt' ? { prompt: 'Check status' } : { workflow: { key: 'daily' } }),
      schedule: { kind: 'interval', seconds: 300 },
      target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
    });
    expect(await f.root.store.get(created.id)).toBeUndefined();
    expect(created.homeHostId).toBe('cloud');
    expect(created.assignment).toEqual(setup.assignment);
    expect(created.centralJob!.lane.targetHostId).toBe('node');
    await f.queue.store.runNow(created.id, Date.now());
    await f.poll();
    await vi.waitFor(async () =>
      expect((await f.queue.store.history(created.id))[0]?.state).toBe(outcome === 'prompt' ? 'succeeded' : outcome),
    );
    expect(f.bridge.create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'workspace', cwd: f.home, selection: setup.assignment }),
    );
    if (outcome === 'prompt') expect(f.bridge.prompt).toHaveBeenCalledWith('created', 'Check status');
    else expect(run).toHaveBeenCalledOnce();
    // A created session is released on the next poll, idle-only, so a child can still report to its parent.
    expect(f.bridge.release).not.toHaveBeenCalled();
    await f.poll();
    if (outcome === 'prompt')
      await vi.waitFor(() => expect(f.bridge.release).toHaveBeenCalledWith('created', { onlyIfIdle: true }));
    else expect(f.bridge.release).not.toHaveBeenCalled();
  },
);

it.each((['create', 'writeSourced'] as const).flatMap((method) => [[method, false] as const, [method, true] as const]))(
  'captures full live assignment and source policy through central %s (metadata: %s)',
  async (method, metadata) => {
    const f = await centralFixture();
    registerSetup(f.root, 'session');
    const owner = { level: 'session' as const, workspaceId: 'workspace', sessionId: 'session' };
    const input = {
      title: 'Portable',
      prompt: 'Check.',
      assignment: { profile: appliedSetup.assignment.profile },
      schedule: { kind: 'interval' as const, seconds: 300 },
      target: { kind: 'newSession' as const, workspaceId: 'workspace', cwd: f.home },
      centralJob: {
        portable: true,
        visibility: 'shared' as const,
        pendingExpiryMs: 60000,
        ...(metadata
          ? {
              origin: { hostId: 'forged', owner },
              lane: { securityScope: 'forged', setupDigest: 'forged', targetHostId: 'forged' },
            }
          : {}),
      },
    };
    expect(Check(CalendarAgentDraftSchema, input)).toBe(true);
    if (!metadata) expect(Check(CalendarEventInputSchema, { ...input, owner })).toBe(false);
    const scope = f.root.forOwner(owner).scope;
    const created =
      method === 'create'
        ? await scope.create(input)
        : await scope.writeSourced({ packageName: 'plugin', externalId: 'one' }, input, 'create');
    expect(created.assignment).toEqual(appliedSetup.assignment);
    expect(created.centralJob).toMatchObject({
      portable: true,
      visibility: 'shared',
      pendingExpiryMs: 60000,
      origin: { hostId: 'node', workspaceId: 'workspace', owner: { ...owner, hostId: 'node' }, principal: f.principal },
      lane: { setupDigest: appliedSetup.digest },
    });
    expect(created.centralJob!.lane.targetHostId).toBeUndefined();
  },
);

it('retains consent per setup and routes assignment writes through matching authority', async () => {
  const f = await centralFixture();
  const owner = { level: 'session' as const, workspaceId: 'workspace', sessionId: 'session' };
  const scope = f.root.forOwner(owner).scope;
  const authorities: Awaited<ReturnType<NonNullable<PoFederationClient['calendarAuthorities']>>> = [];
  f.client.calendarAuthorities = async () => authorities;
  const saved = vi.spyOn(f.client, 'saveGrant').mockImplementation(async (workId, grant) => {
    authorities.push({
      workId,
      workspaceId: grant.payload.workspaceId,
      securityScope: String(grant.payload.constraints.securityScope),
      setupDigest: String(grant.payload.constraints.setupDigest),
    });
  });
  const call = vi.spyOn(f.client, 'calendarCall');
  const input = {
    title: 'Check',
    prompt: 'Check',
    schedule: { kind: 'interval', seconds: 300 },
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
  };
  const securityScope = JSON.stringify({ principal: f.principal });
  for (const digest of ['first', 'second']) {
    registerSetup(f.root, 'session', 'workspace', { ...appliedSetup, digest });
    // Routing fixture only. Signed consent admission is tested by OrgCalendarOwner.
    await scope.create({
      ...input,
      grant: { payload: { workspaceId: 'workspace', constraints: { setupDigest: digest, securityScope } } },
    });
    expect(call).toHaveBeenLastCalledWith(
      expect.objectContaining({ setupDigest: digest }),
      `calendar/workspace/${digest}`,
    );
  }
  expect(saved.mock.calls.map(([workId]) => workId)).toEqual(['calendar/workspace/first', 'calendar/workspace/second']);
  call.mockResolvedValue({ ok: true, value: {} });
  await scope.update('central-event', { assignment: { profile: appliedSetup.assignment.profile } });
  expect(call).toHaveBeenLastCalledWith(
    expect.objectContaining({
      method: 'update',
      setupDigest: 'second',
      args: ['central-event', { assignment: appliedSetup.assignment }],
    }),
    'calendar/workspace/second',
  );
  const writes = call.mock.calls.length;
  await expect(scope.update('central-event', { assignment: { domains: [] } })).rejects.toThrow('unavailable');
  expect(call).toHaveBeenCalledTimes(writes);
});

it.each(['workspaceId', 'setupDigest', 'securityScope'] as const)(
  'refuses mismatched %s in setup consent',
  async (field) => {
    const f = await centralFixture();
    registerSetup(f.root, 'session');
    const payload = {
      workspaceId: 'workspace',
      constraints: { setupDigest: appliedSetup.digest, securityScope: JSON.stringify({ principal: f.principal }) },
    };
    if (field === 'workspaceId') payload.workspaceId = 'other';
    else payload.constraints[field] = 'other';
    await expect(
      f.root.forOwner({ level: 'session', workspaceId: 'workspace', sessionId: 'session' }).scope.create({
        title: 'Check',
        prompt: 'Check',
        schedule: { kind: 'interval', seconds: 300 },
        target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
        grant: { payload },
      }),
    ).rejects.toThrow('consent does not match');
    expect(f.client.saveGrant).not.toHaveBeenCalled();
  },
);

it('fences source identity drift while resolving Calendar authority', async () => {
  const f = await centralFixture();
  registerSetup(f.root, 'session');
  const call = vi.spyOn(f.client, 'calendarCall');
  f.client.calendarAuthorities = async () => {
    f.principal.subject = 'changed';
    return [];
  };
  await expect(
    f.root.forOwner({ level: 'session', workspaceId: 'workspace', sessionId: 'session' }).scope.create({
      title: 'Check',
      prompt: 'Check',
      schedule: { kind: 'interval', seconds: 300 },
      target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
    }),
  ).rejects.toThrow('identity changed');
  expect(call).not.toHaveBeenCalled();
});

it('keeps pinned existing-session events valid without assigning a new-session setup', async () => {
  const f = await centralFixture();
  registerSetup(f.root, 'session');
  const created = await f.root
    .forOwner({ level: 'session', workspaceId: 'workspace', sessionId: 'session' })
    .scope.create({
      title: 'Existing',
      prompt: 'Continue.',
      schedule: { kind: 'interval', seconds: 300 },
      target: { kind: 'existingSession', sessionId: 'session' },
    });
  expect(created.assignment).toBeUndefined();
  await f.queue.store.runNow(created.id, Date.now());
  await f.poll();
  await vi.waitFor(async () => expect((await f.queue.store.history(created.id))[0]?.state).toBe('succeeded'));
  expect(f.bridge.create).not.toHaveBeenCalled();
  expect(f.bridge.revive).toHaveBeenCalledWith('session', { automatic: true });
  expect(f.bridge.prompt).toHaveBeenCalledWith('session', 'Continue.');
});

it.each([CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE])(
  'rejects a claimed central $externalId snapshot before reviving or prompting',
  async (source) => {
    const f = await centralFixture();
    registerSetup(f.root, 'session');
    const owner = { level: 'session' as const, workspaceId: 'workspace', sessionId: 'session' };
    const event = await f.root.forOwner(owner).scope.writeSourced(
      source,
      {
        title: 'Legacy wake',
        prompt: 'Legacy prompt must never be submitted.',
        schedule: { kind: 'interval', seconds: 300 },
        target: { kind: 'existingSession', sessionId: 'session' },
      },
      'create',
    );
    await f.queue.store.runNow(event.id, Date.now());
    await f.poll();
    await vi.waitFor(async () => expect((await f.queue.store.history(event.id))[0]?.state).toBe('skipped'));
    expect((await f.queue.store.history(event.id))[0]?.error).toBe('retired-wake-source');
    expect(f.bridge.revive).not.toHaveBeenCalled();
    expect(f.bridge.prompt).not.toHaveBeenCalled();
    expect(f.bridge.create).not.toHaveBeenCalled();
  },
);

it('uses a ready portable receiver without waiting for an unready peer or opening source cwd', async () => {
  const f = await centralFixture();
  const cwd = path.join(f.home, 'receiver');
  await mkdir(cwd);
  f.mounted.context.repositories = () => [{ id: 'receiver-workspace', name: 'Receiver', path: cwd, active: true }];
  f.bridge.scopes = () => [
    { sessionId: 'unready', workspaceId: 'receiver-workspace', cwd },
    { sessionId: 'receiver', workspaceId: 'receiver-workspace', cwd },
  ];
  registerSetup(f.root, 'unready', 'receiver-workspace', appliedSetup, () => new Promise<void>(() => undefined));
  registerSetup(f.root, 'receiver', 'receiver-workspace');
  const authorities = f.client.calendarAuthorities!;
  f.client.calendarAuthorities = async () => {
    const lanes = await authorities();
    return [
      ...lanes.map((lane) => ({ ...lane, workId: 'calendar/stale', setupDigest: 'unavailable-setup' })),
      ...lanes,
    ];
  };
  f.bridge.create.mockImplementation(async () => {
    registerSetup(f.root, 'created', 'receiver-workspace');
    f.bridge.scopes = () => [
      { sessionId: 'receiver', workspaceId: 'receiver-workspace', cwd },
      { sessionId: 'created', workspaceId: 'receiver-workspace', cwd },
    ];
    return { sessionId: 'created', workspaceId: 'receiver-workspace', cwd };
  });
  const owner = { level: 'workspace' as const, workspaceId: 'source-workspace' };
  const event = await f.enqueue(
    eventInput({
      owner,
      assignment: appliedSetup.assignment,
      target: { kind: 'newSession', workspaceId: 'source-workspace', cwd: '/source-machine/unavailable' },
      centralJob: {
        portable: true,
        origin: { hostId: 'source-host', owner, workspaceId: owner.workspaceId, principal: f.principal },
        lane: { securityScope: 'source-security', setupDigest: appliedSetup.digest },
      },
    }),
  );
  await f.poll();
  await vi.waitFor(async () => expect((await f.queue.store.history(event.id))[0]?.state).toBe('succeeded'));
  expect(f.bridge.create).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceId: 'receiver-workspace',
      cwd,
      selection: appliedSetup.assignment,
      startedByOf: 'receiver',
    }),
  );
  expect(f.bridge.prompt).toHaveBeenCalledOnce();
});

it('rejects ambiguous workspace setup creation while a session owner selects its own live setup', async () => {
  const f = await centralFixture();
  f.bridge.scopes = () => [
    { sessionId: 'one', workspaceId: 'workspace', cwd: f.home },
    { sessionId: 'two', workspaceId: 'workspace', cwd: f.home },
  ];
  registerSetup(f.root, 'one');
  registerSetup(f.root, 'two', 'workspace', { ...appliedSetup, digest: 'different-profile-runtime' });
  const input = {
    title: 'Work',
    prompt: 'Check.',
    schedule: { kind: 'interval' as const, seconds: 300 },
    target: { kind: 'newSession' as const, workspaceId: 'workspace', cwd: f.home },
  };
  await expect(f.root.forOwner({ level: 'workspace', workspaceId: 'workspace' }).scope.create(input)).rejects.toThrow(
    'Choose a session or an assignment',
  );
  const created = await f.root
    .forOwner({ level: 'session', workspaceId: 'workspace', sessionId: 'one' })
    .scope.create(input);
  expect(created.assignment).toEqual(appliedSetup.assignment);
  expect(created.centralJob!.lane.setupDigest).toBe(appliedSetup.digest);
  registerSetup(f.root, 'two');
  const equivalent = await f.root.forOwner({ level: 'workspace', workspaceId: 'workspace' }).scope.create(input);
  expect(equivalent.centralJob!.lane.setupDigest).toBe(appliedSetup.digest);
});

it.each(['receiver-aborted', 'target-drift', 'provider-failed'] as const)(
  'fences %s after session creation before portable effects',
  async (failure) => {
    const f = await centralFixture();
    const lifetime = registerSetup(f.root, 'session');
    f.bridge.create.mockImplementation(async () => {
      if (failure === 'receiver-aborted') lifetime.abort();
      registerSetup(
        f.root,
        'created',
        'workspace',
        failure === 'target-drift' ? { ...appliedSetup, digest: 'changed' } : appliedSetup,
        failure === 'provider-failed'
          ? async () => {
              throw new Error('Provider unavailable.');
            }
          : undefined,
      );
      f.bridge.scopes = () => [
        { sessionId: 'session', workspaceId: 'workspace', cwd: f.home },
        { sessionId: 'created', workspaceId: 'workspace', cwd: f.home },
      ];
      return { sessionId: 'created', workspaceId: 'workspace', cwd: f.home };
    });
    const owner = { level: 'workspace' as const, workspaceId: 'source-workspace' };
    const event = await f.enqueue(
      eventInput({
        owner,
        assignment: appliedSetup.assignment,
        target: { kind: 'newSession', workspaceId: owner.workspaceId, cwd: '/not-local' },
        centralJob: {
          portable: true,
          origin: { hostId: 'source-host', owner, principal: f.principal },
          lane: { securityScope: 'source-security', setupDigest: appliedSetup.digest },
        },
      }),
    );
    await f.poll();
    await vi.waitFor(async () => expect((await f.queue.store.history(event.id))[0]?.state).toBe('failed'));
    expect(f.bridge.prompt).not.toHaveBeenCalled();
    await f.poll();
    await vi.waitFor(() => expect(f.bridge.release).toHaveBeenCalledWith('created', { onlyIfIdle: true }));
  },
);

it('keeps another host pinned-only jobs off portable receivers', async () => {
  const f = await centralFixture();
  registerSetup(f.root, 'session');
  const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
  const event = await f.enqueue(
    eventInput({
      owner,
      assignment: appliedSetup.assignment,
      target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
      centralJob: {
        origin: { hostId: 'other-host', owner, principal: f.principal },
        lane: { securityScope: 'scope', setupDigest: appliedSetup.digest, targetHostId: 'other-host' },
      },
    }),
  );
  await f.poll();
  await vi.waitFor(() =>
    expect(
      f.calendarWorker.mock.calls.filter(([request]) => request.operation === 'receive').length,
    ).toBeGreaterThanOrEqual(2),
  );
  expect(f.bridge.create).not.toHaveBeenCalled();
  expect((await f.queue.store.history(event.id))[0]?.centralJob?.phase).toBe('pending');
});

it('does not receive pinned payloads using stale grant identity before a matching live setup is ready', async () => {
  const f = await centralFixture();
  const wrongReady = vi.fn(async () => undefined);
  registerSetup(f.root, 'session', 'workspace', { ...appliedSetup, digest: 'stale-grant-mismatch' }, wrongReady);
  const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
  const event = await f.enqueue(
    eventInput({
      owner,
      assignment: appliedSetup.assignment,
      target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
      centralJob: {
        origin: { hostId: 'node', owner, principal: f.principal },
        lane: { securityScope: 'scope', setupDigest: appliedSetup.digest, targetHostId: 'node' },
      },
    }),
  );
  await f.poll();
  await vi.waitFor(() => expect(wrongReady).toHaveBeenCalled());
  expect(f.calendarWorker).not.toHaveBeenCalled();
  expect((await f.queue.store.history(event.id))[0]?.centralJob?.phase).toBe('pending');
  expect(f.bridge.create).not.toHaveBeenCalled();
  registerSetup(f.root, 'session');
  f.bridge.create.mockImplementation(async () => {
    registerSetup(f.root, 'created');
    f.bridge.scopes = () => [
      { sessionId: 'session', workspaceId: 'workspace', cwd: f.home },
      { sessionId: 'created', workspaceId: 'workspace', cwd: f.home },
    ];
    return { sessionId: 'created', workspaceId: 'workspace', cwd: f.home };
  });
  await f.poll();
  await vi.waitFor(async () => expect((await f.queue.store.history(event.id))[0]?.state).toBe('succeeded'));
  expect(f.bridge.prompt).toHaveBeenCalledOnce();
});

it.each(['grant-revoked', 'principal-changed'] as const)(
  'fences %s after creation before prompting',
  async (failure) => {
    const f = await centralFixture();
    registerSetup(f.root, 'session');
    f.bridge.create.mockImplementation(async () => {
      registerSetup(f.root, 'created');
      f.bridge.scopes = () => [
        { sessionId: 'session', workspaceId: 'workspace', cwd: f.home },
        { sessionId: 'created', workspaceId: 'workspace', cwd: f.home },
      ];
      if (failure === 'grant-revoked') f.client.calendarAuthorities = async () => [];
      else f.principal.subject = 're-enrolled';
      return { sessionId: 'created', workspaceId: 'workspace', cwd: f.home };
    });
    const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
    await f.enqueue(
      eventInput({
        owner,
        assignment: appliedSetup.assignment,
        target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
        centralJob: {
          portable: true,
          origin: { hostId: 'source', owner, principal: f.principal },
          lane: { securityScope: 'scope', setupDigest: appliedSetup.digest },
        },
      }),
    );
    await f.poll();
    // The created session is released idle-only on a later poll.
    await vi.waitFor(async () => {
      await f.poll();
      expect(f.bridge.release).toHaveBeenCalledWith('created', { onlyIfIdle: true });
    });
    expect(f.bridge.prompt).not.toHaveBeenCalled();
  },
);

it('mounts real global/workspace/session roots with route-owned APIs and one global scheduler', async () => {
  const f = await fixture();
  const global = await f.mount(f.global);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const cleared = vi.spyOn(globalThis, 'clearTimeout');
  const created = await global.request('/events', {
    method: 'POST',
    body: JSON.stringify({ ...draft, schedule: { kind: 'once', at: Date.now() + 3600000, tz: 'UTC' } }),
  });
  expect(created.status).toBe(201);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(timer).toHaveBeenCalledOnce();
  expect(timer.mock.calls[0]![1]).toBeGreaterThan(3500000);
  const schedulerTimer = timer.mock.results[0]!.value;
  timer.mockClear();
  const workspaceScope = await PoServerScope.open('workspace', f.global);
  const workspace = await f.mount(workspaceScope);
  const sessionScope = await PoServerScope.open('session', workspaceScope);
  const session = await f.mount(sessionScope);
  // Mounting descendants borrows global roots, and must not start another scheduler.
  // PoServerScope adds package loading and installation deadlines per child, not scheduling timers.
  expect(timer.mock.calls.map((call) => call[1])).toEqual([15000, 10000, 15000, 10000]);
  expect(await (await global.request('/targets')).json()).toMatchObject({ owner: { level: 'global' } });
  expect(await (await workspace.request('/targets')).json()).toMatchObject({
    owner: { level: 'workspace', workspaceId: 'workspace' },
  });
  expect(await (await session.request('/targets')).json()).toMatchObject({
    owner: { level: 'session', workspaceId: 'workspace', sessionId: 'session' },
  });
  const own = await session.request('/events', { method: 'POST', body: JSON.stringify(draft) });
  expect(own.status).toBe(201);
  const event = (await own.json()) as { id: string };
  expect((await workspace.request(`/events/${event.id}`, { method: 'DELETE' })).status).toBe(403);
  expect(f.commands.map((c) => c.name).sort()).toEqual(['calendar', 'loops']);
  expect(f.tools.map((t) => t.name).sort()).toEqual([
    'calendar_cancel',
    'calendar_list',
    'calendar_schedule',
    'calendar_update',
  ]);
  const notify = vi.fn();
  const execution = { cwd: f.home, client: { notify } } as unknown as Parameters<PoHeadlessCommand['execute']>[1];
  await f.commands.find((c) => c.name === 'calendar')!.execute(`pause ${event.id}`, execution);
  await f.commands.find((c) => c.name === 'loops')!.execute(`stop ${event.id}`, execution);
  expect(notify).toHaveBeenCalledTimes(2);
  const from = Date.now() - 86400000;
  expect(await (await session.request(`/events?from=${from}&to=${from + 2 * 86400000}`)).json()).toMatchObject({
    events: [expect.objectContaining({ id: event.id, status: 'cancelled' })],
  });
  await sessionScope.dispose();
  expect(session.handlers.size).toBe(0);
  expect(global.handlers.size).toBe(1);
  expect(f.disposed).toHaveBeenCalled();
  await f.global.dispose();
  expect(global.handlers.size).toBe(0);
  expect(cleared).toHaveBeenCalledWith(schedulerTimer);
});

it('scopes inventory by the coordinator role the live host reports', async () => {
  const f = await fixture();
  const global = await f.mount(f.global);
  const workspaceScope = await PoServerScope.open('workspace', f.global);
  const workspace = await f.mount(workspaceScope);
  const sessionScope = await PoServerScope.open('session', f.global);
  await f.mount(sessionScope);
  cleanup.push(
    () => workspaceScope.dispose(),
    () => sessionScope.dispose(),
  );
  for (const api of [global, workspace]) {
    expect((await api.request('/events', { method: 'POST', body: JSON.stringify(draft) })).status).toBe(201);
  }
  const tool = f.tools.find((entry) => entry.name === 'calendar_list')!;
  const run = () => tool.execute('list', {}, undefined, undefined, { cwd: f.home } as PoHeadlessExecutionContext);
  expect((await run()).details).toEqual({ events: [] });
  f.bridge.scopes = () => [
    {
      sessionId: 'session',
      workspaceId: 'workspace',
      cwd: f.home,
      sessionContext: {
        sessionId: 'session',
        workspaceId: 'workspace',
        cwd: f.home,
        workspaceRoot: f.home,
        checkoutRoot: f.home,
        provenance: COORDINATOR_SESSION_PROVENANCE,
      },
    },
  ];
  expect((await run()).details).toMatchObject({ events: [{ view: 'full', owner: { level: 'workspace' } }] });
  f.bridge.homeWorkspaceId.mockReturnValue('workspace');
  expect((await run()).details).toEqual({
    events: expect.arrayContaining([
      expect.objectContaining({ view: 'full', owner: { level: 'global' } }),
      expect.objectContaining({ view: 'full', owner: { level: 'workspace', workspaceId: 'workspace' } }),
    ]),
  });
  f.bridge.scopes = () => [];
  expect((await run()).details).toEqual({ events: [] });
});
it('shows an event a session created in its workspace and global calendars', async () => {
  const f = await fixture();
  const global = await f.mount(f.global);
  const workspaceScope = await PoServerScope.open('workspace', f.global);
  const workspace = await f.mount(workspaceScope);
  const sessionScope = await PoServerScope.open('session', workspaceScope);
  const session = await f.mount(sessionScope);
  const at = Date.now() + 3600000;
  const created = await session.request('/events', {
    method: 'POST',
    body: JSON.stringify({ ...draft, schedule: { kind: 'once', at, tz: 'UTC' } }),
  });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const range = `from=${Date.now()}&to=${Date.now() + 2 * 86400000}`;
  for (const level of [session, workspace, global])
    expect(
      ((await (await level.request(`/events?${range}`)).json()) as { events: { id: string }[] }).events.map(
        (event) => event.id,
      ),
    ).toContain(id);
});
it('manages a saved event from the global API after its owner session and workspace are unavailable', async () => {
  const f = await fixture();
  const global = await f.mount(f.global);
  const workspaceScope = await PoServerScope.open('workspace', f.global);
  await f.mount(workspaceScope);
  const sessionScope = await PoServerScope.open('session', workspaceScope);
  const session = await f.mount(sessionScope);
  const response = await session.request('/events', {
    method: 'POST',
    body: JSON.stringify({ ...draft, schedule: { kind: 'once', at: Date.now() + 3600000, tz: 'UTC' } }),
  });
  expect(response.status).toBe(201);
  const event = (await response.json()) as { id: string; owner: unknown };
  await sessionScope.dispose();
  await workspaceScope.dispose();
  vi.spyOn(f.bridge, 'scopes').mockReturnValue([]);
  vi.spyOn(f.bridge, 'dormant').mockReturnValue([]);
  vi.spyOn(global.context, 'repositories').mockReturnValue([]);

  const paused = await global.request(`/events/${event.id}/pause`, { method: 'POST' });
  expect(paused.status).toBe(200);
  expect(await paused.json()).toMatchObject({ owner: event.owner, status: 'paused' });
  // Scheduling work still validates its missing target; stopping work does not need a live owner.
  expect((await global.request(`/events/${event.id}/resume`, { method: 'POST' })).status).toBe(400);
  expect((await global.request(`/events/${event.id}/run-now`, { method: 'POST' })).status).toBe(400);
  const cancelled = await global.request(`/events/${event.id}`, { method: 'DELETE' });
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toMatchObject({ owner: event.owner, status: 'cancelled' });
  expect((await global.request('/events/missing', { method: 'DELETE' })).status).toBe(404);
});

it('asks a new session to change a global event and lets only that session change it', async () => {
  const f = await fixture();
  const global = await f.mount(f.global);
  const created = await global.request('/events', {
    method: 'POST',
    body: JSON.stringify({ ...draft, target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home } }),
  });
  const event = (await created.json()) as { id: string };
  const workspaceScope = await PoServerScope.open('workspace', f.global);
  await f.mount(workspaceScope);
  const sessionScope = await PoServerScope.open('session', workspaceScope);
  await f.mount(sessionScope);
  const cancel = () =>
    f.tools
      .find((t) => t.name === 'calendar_cancel')!
      .execute('call', { id: event.id }, undefined, undefined, { cwd: f.home } as PoHeadlessExecutionContext);
  expect(await cancel()).toMatchObject({ isError: true, content: [{ text: 'Calendar event was not found.' }] });

  expect((await global.request(`/events/${event.id}/ask`, { method: 'POST', body: '{}' })).status).toBe(400);
  f.bridge.create.mockResolvedValueOnce({ sessionId: 'session', workspaceId: 'workspace', cwd: f.home });
  const asked = await global.request(`/events/${event.id}/ask`, {
    method: 'POST',
    body: JSON.stringify({ request: 'Cancel this one' }),
  });
  expect(asked.status).toBe(201);
  expect(await asked.json()).toEqual({ sessionId: 'session' });
  expect(f.bridge.create).toHaveBeenLastCalledWith({ workspaceId: 'workspace', cwd: f.home, name: 'Change: Check' });
  expect(f.bridge.prompt).toHaveBeenLastCalledWith('session', expect.stringContaining('Cancel this one'));
  expect(await cancel()).toMatchObject({ details: { id: event.id, status: 'cancelled' } });
  const spans = f.spans.filter((span) => span.name === 'po_calendar.cancel');
  expect(spans.map((span) => [...span.attributes])).toEqual([
    [['calendar.outcome', 'not_found']],
    [['calendar.outcome', 'cancelled']],
  ]);
  for (const span of spans) {
    expect(span.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
  }
  // Cancelled through the grant, so the event can no longer change.
  expect((await global.request(`/events/${event.id}/ask`, { method: 'POST', body: '{"request":"x"}' })).status).toBe(
    409,
  );
});
it('resumes descendant Calendar routes after a host database replacement', async () => {
  const f = await fixture();
  await f.mount(f.global);
  const workspace = await PoServerScope.open('workspace', f.global);
  await f.mount(workspace);
  const session = await PoServerScope.open('session', workspace);
  const mounted = await f.mount(session);
  const before = calendarRootOf(f.global);
  await f.global.install([{ ...poDbServerPlugin }]);
  expect(calendarRootOf(f.global)).not.toBe(before);
  await vi.waitFor(() => expect(mounted.handlers.has('calendar')).toBe(true));
  expect((await mounted.request('/targets')).status).toBe(200);
  expect(vi.mocked(mounted.context.onNotice).mock.calls).toEqual([]);
  await session.dispose();
});

it('keeps leased roots usable when global and workspace packages reload before a live session', async () => {
  const f = await fixture();
  const global = await f.mount(f.global);
  const workspaceScope = await PoServerScope.open('workspace', f.global);
  await f.mount(workspaceScope);
  const sessionScope = await PoServerScope.open('session', workspaceScope);
  const session = await f.mount(sessionScope);
  const logged = vi.spyOn(console, 'error');
  const replacement = { ...serverPlugin };
  await f.global.install(await admitted(f.global, replacement));
  await workspaceScope.install(await admitted(workspaceScope, replacement));
  expect(global.handlers.size).toBe(1);
  expect(sessionScope.resolve(CALENDAR_ROOT_SERVICE)).toBeDefined();
  expect(vi.mocked(session.context.onNotice).mock.calls).toEqual([]);
  await expect
    .poll(() => ({ mounted: session.handlers.has('calendar'), errors: logged.mock.calls }), { timeout: 1000 })
    .toEqual({ mounted: true, errors: [] });
  expect((await session.request('/targets')).status).toBe(200);
  const response = await session.request('/events', { method: 'POST', body: JSON.stringify(draft) });
  expect(response.status).toBe(201);
  const event = (await response.json()) as { id: string };
  expect((await session.request(`/events/${event.id}/pause`, { method: 'POST' })).status).toBe(200);
  await sessionScope.dispose();
});

it('rejects a detached session mount rather than allocating a second global scheduler', async () => {
  const f = await fixture();
  const detached = await PoServerScope.open('session');
  cleanup.push(() => detached.dispose());
  // Without a global level there is no po/db either, so the root never runs.
  await expect(f.mount(detached)).rejects.toThrow(/global Node host|po\/calendar-root|po\/db/u);
});

it('mounts an edge facade without filesystem, SQLite or scheduler activity and returns Node-only conflicts', async () => {
  const scope = await PoServerScope.open('host');
  cleanup.push(() => scope.dispose());
  const onNotice = vi.fn();
  // No platform services are installed. Unexpected host capability reads fail rather than access disk.
  const context = new Proxy(
    { scope: 'host' as const, onNotice },
    {
      get(target, key) {
        if (key in target) return target[key as keyof typeof target];
        throw new Error(`Unexpected edge host capability ${String(key)}`);
      },
    },
  );
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const root = await createEdgeCalendarRoot({
    // The plugin scope service publishes through the server scope's bind.
    scope: {
      resolve: (contract: Parameters<PoServerScope['resolve']>[0]) => scope.resolve(contract),
      provide: (contract: Parameters<PoServerScope['bind']>[0], value: unknown) => scope.bind(contract, value),
    } as unknown as PoServerScopeService,
    host: { scope: 'host', context } as never,
  });
  await root.start();
  expect(onNotice).toHaveBeenCalledExactlyOnceWith('Calendar scheduling is unavailable on the edge host.');
  expect(scope.resolve(CALENDAR_ROOT_SERVICE)).toBe(root.value);
  const session = root.value.forOwner({ level: 'session', workspaceId: 'workspace', sessionId: 'session' });
  expect(session.scope.targets()).toEqual({ workspaces: [], sessions: [] });
  const handler = session.api.start(context);
  for (const [route, init] of [
    ['/events?from=0&to=1', undefined],
    ['/events', { method: 'POST', body: JSON.stringify(draft) }],
    ['/events/id', { method: 'PATCH', body: '{}' }],
    ['/events/id', { method: 'DELETE' }],
    ['/events/id/history', undefined],
  ] as const) {
    const response = await handler.fetch(new Request(`http://calendar${route}`, init));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Calendar scheduling requires a Node host.' });
  }
  const targets = await handler.fetch(new Request('http://calendar/targets'));
  expect(await targets.json()).toEqual({ owner: session.scope.owner, workspaces: [], sessions: [] });
  handler.close();
  await root.dispose();
  expect(scope.resolve(CALENDAR_ROOT_SERVICE)).toBeUndefined();
  await scope.dispose();
  expect(timer).not.toHaveBeenCalled();
});
it('waits with a notice when no po/db is installed', async () => {
  const f = await fixture();
  const notices: string[] = [];
  const global = await f.mount(f.global, { withDb: false, notices });
  expect(notices).toEqual([expect.stringContaining("waits for contract 'po/db-status'")]);
  expect(global.handlers.size).toBe(0);
});

it('refuses a global host without a home directory before waiting on any service', async () => {
  const follow = vi.fn();
  const resolve = vi.fn();
  const input = {
    scope: { follow, resolve },
    host: {
      scope: 'host',
      context: { scope: 'host', onNotice: vi.fn(), sessionService: { scopes: () => [], dormant: () => [] } },
    },
    db: {},
  } as unknown as Parameters<typeof createCalendarRoot>[0];
  await expect(createCalendarRoot(input)).rejects.toThrow('admitted home directory');
  expect(follow).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

it('validates assigned configuration on writes from one cached workspace snapshot', async () => {
  const f = await fixture();
  await mkdir(path.join(f.home, '.po'), { recursive: true });
  const modesPath = path.join(f.home, '.po', 'presets.yaml');
  const modes = {
    default: { packages: [] },
    defaultPreset: 'included',
    layers: { calendar: { packages: ['@agimon-ai/po-calendar'] } },
    preset: {
      included: { description: 'Calendar', layers: ['calendar'] },
      excluded: { description: 'No Calendar', layers: [] },
    },
  };
  await writeFile(modesPath, JSON.stringify(modes));
  const global = await f.mount(f.global);
  const input = {
    title: 'Workflow',
    workflow: { key: 'daily' },
    schedule: { kind: 'once', at: Date.now() + 3600000, tz: 'UTC' },
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
  };
  const create = (assignment: Record<string, unknown>) =>
    global.request('/events', { method: 'POST', body: JSON.stringify({ ...input, assignment }) });
  for (const assignment of [
    { profile: 'not-a-profile' },
    { domains: ['not-a-domain'] },
    { preset: 'not-a-mode' },
    { preset: 'excluded' },
  ]) {
    const response = await create(assignment);
    expect(response.status, JSON.stringify(await response.json())).toBe(400);
  }
  const created = await create({ preset: 'included' });
  expect(created.status, JSON.stringify(await created.clone().json())).toBe(201);
  const event = (await created.json()) as { id: string };
  const response = await global.request(`/events/${event.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ assignment: { preset: 'excluded' } }),
  });
  expect(response.status).toBe(400);
  modes.preset.included.layers = [];
  await writeFile(modesPath, JSON.stringify(modes));
  expect((await create({ preset: 'included' })).status).toBe(201);
});

it('accepts a profile assignment the way session start does: plugin profiles and profiles.yaml edits made after the first write', async () => {
  const f = await fixture();
  const sources = createProfileSources();
  let publishLate: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (publishLate = resolve));
  let lateListed = false;
  sources.register('mail', {
    list: () => [{ name: 'outreach', source: 'test:outreach', files: { 'SOUL.md': 'Mail.' } }],
  });
  sources.register('slow', {
    list: () => (lateListed ? [{ name: 'slowpoke', source: 'test:slowpoke', files: { 'SOUL.md': 'Slow.' } }] : []),
    ready: () => late,
  });
  await f.global.bind(PROFILE_SOURCES, sources);
  const global = await f.mount(f.global);
  const create = (profile: string) =>
    global.request('/events', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Follow up',
        prompt: 'Check the inbox.',
        schedule: { kind: 'once', at: Date.now() + 3600000, tz: 'UTC' },
        target: { kind: 'newSession', workspaceId: 'workspace', cwd: f.home },
        assignment: { profile },
      }),
    });

  const plugin = await create('outreach');
  expect(plugin.status, JSON.stringify(await plugin.clone().json())).toBe(201);
  const pending = create('slowpoke');
  lateListed = true;
  publishLate();
  expect((await pending).status).toBe(201);
  const unknown = await create('file-later');
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ error: expect.stringContaining('Unknown profile: file-later') });

  await mkdir(path.join(f.home, '.po', 'agents', 'file-later'), { recursive: true });
  await writeFile(path.join(f.home, '.po', 'agents', 'file-later', 'SOUL.md'), 'Added later.');
  await writeFile(
    path.join(f.home, '.po', 'profiles.yaml'),
    'profiles:\n  entries:\n    file-later:\n      persona: agents/file-later\n',
  );
  expect((await create('file-later')).status).toBe(201);
});

it('withdraws Calendar and replays missed session removals before republishing the root', async () => {
  const f = await fixture();
  await f.mount(f.global);
  const db = f.global.resolve(PO_DB_CONTRACT)!;
  const before = calendarRootOf(f.global);
  const owner = { level: 'session' as const, workspaceId: 'workspace', sessionId: 'session' };
  const event = await before.forOwner(owner).scope.create({
    title: 'pending',
    prompt: 'stay pending',
    schedule: { kind: 'once', at: Date.now() + 3600000, tz: 'UTC' },
    target: { kind: 'existingSession', sessionId: 'session' },
  });
  await f.global.uninstall([serverPlugin.name]);
  await vi.waitFor(() => expect(f.global.resolve(CALENDAR_ROOT_SERVICE)).toBeUndefined());
  await db.notifySessionRemoved('session');
  expect((await db.purgeLag()).find((row) => row.prefix === migrations[0].prefix)?.pending).toBe(1);
  await f.global.install(await admitted(f.global, serverPlugin));
  await vi.waitFor(() => expect(f.global.resolve(CALENDAR_ROOT_SERVICE)).toBeDefined());
  const after = calendarRootOf(f.global);
  expect(after).not.toBe(before);
  expect(await after.store.get(event.id)).toMatchObject({ status: 'cancelled' });
});
