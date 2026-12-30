import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PoHeadlessPromptAdmissionError,
  PoSessionSetupError,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessSelection,
  PoHeadlessHost,
} from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_CONTEXT_CONTRACT, type PoWorkflowExpectedIdentity } from '@agimon-ai/po-core/workflow';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Exit, Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import serverPlugin from '../../generated/server';
import { selectSessionProfile } from '../../src/extensions/workspaces/sessions/(backend)/_lib/profileApi';
import {
  PROFILE_SESSION_ENVIRONMENT_CONTRACT,
  PROFILE_VAULT_SESSION_PROFILE_CONTRACT,
  type ProfileEffectiveEnvironment,
  type ProfileEnvironmentReader,
  type ProfileSessionEnvironmentReader,
} from '../../src/services/externalContracts';
import { PERSON_PROFILE_CONTRACT } from '../../src/services/personProfile';
import type { PersonProfileService } from '../../src/services/personProfile/type';
import { PROFILE_ACTIVITY_CONTRACT } from '../../src/services/profileActivity';
import { followProfileEnrichmentHooks } from '../../src/services/profileEnrichment';
import { createProfileMemoryNamespace } from '../../src/services/profileMemoryNamespace';
import { PROFILE_MEMORY_POLICY_CONTRACT } from '../../src/services/profileMemoryStore';
import { PROFILE_INITIAL_OUTCOME_CONTRACT, readInitialProfileOutcome } from '../../src/services/profileResolution';
import type { InitialProfileOutcome } from '../../src/services/profileResolution/type';
import { PROFILE_RUNTIME_CONTRACT } from '../../src/services/profileRuntime';
import { readProfileSources } from '../../src/services/profileSources';
import type { ProfileSources } from '../../src/services/profileSources/type';
import { mountSessionRoot, testHost, TestScope } from '../support/routeHarness';
import { fixture as memoryFixture } from '../unit/services/profileMemoryTestSupport';

const roots: string[] = [];
const scopes: PoServerScope[] = [];
const SECRET = 'synthetic-headless-profile-secret';

it('owns profile bookkeeping in each session root value, not an agent-object cache', async () => {
  // One agent object, two session roots: each root builds its own state.
  const agent = {
    context: { environment: { HOME: '/home' }, repoRoot: '/repo', sessionId: 'shared', selection: { state: {} } },
    registerInitialSelectionResolver: () => () => undefined,
    subscribeSelection: () => () => undefined,
  };
  const mount = () =>
    mountSessionRoot({
      agent,
      host: testHost('session', { homeDirectory: '/home' }),
      scope: new TestScope('session'),
      fs: createNodePlatform().env(temporaryRoot()),
    });
  const first = await mount();
  const second = await mount();
  try {
    expect(first.value.state).toBe(first.value.state);
    expect(second.value.state).not.toBe(first.value.state);
  } finally {
    await first.dispose();
    await second.dispose();
  }
});

/** The mount table a served level hands its packages; APIs are accepted and never routed here. */
function servedHost(scope: PoServerHostService['scope'], context: Partial<PoApiContext>): PoServerHostService {
  return {
    scope,
    context: { scope, onNotice: () => undefined, ...context } as PoApiContext,
    registerApi: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    registerMethod: () => ({ mounted: true, dispose() {} }),
    mounted: () => [],
    mountedChannels: () => [],
  };
}

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-headless-'));
  roots.push(root);
  return root;
}

function execution(repoRoot: string, profile: string | undefined): PoHeadlessExecutionContext {
  return {
    cwd: path.join(repoRoot, 'different-working-directory'),
    repoRoot,
    sessionId: 'headless-profile-test',
    environment: { HOME: temporaryRoot() },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      entriesNewestFirst: async function* () {
        yield* [];
      },
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    selection: {
      preset: 'copilot',
      activeLayers: [],
      domains: [],
      state: {},
      profile,
    },
    shutdown: vi.fn(),
  };
}

interface ProfileSetupOptions {
  readonly memoryPolicy?: { enabled: boolean };
  /** What a launching host published before the session started. */
  readonly outcome?: InitialProfileOutcome;
  readonly workspaceId?: string;
  readonly startedBy?: { readonly issuer: string; readonly subject: string };
  readonly homeDirectory?: string;
  readonly tracer?: Tracer.Tracer;
  readonly logger?: Logger.Logger<unknown, void>;
  readonly registerApi?: PoServerHostService['registerApi'];
  readonly onNotice?: PoApiContext['onNotice'];
}

async function profileSetup(
  initialExecution?: PoHeadlessExecutionContext,
  configureSources?: (sources: ProfileSources) => void,
  options: ProfileSetupOptions = {},
) {
  const commands: PoHeadlessCommand[] = [];
  const routeActivities: PoHeadlessActivity[] = [];
  const hooks: PoHeadlessHook<'session_start'>[] = [];
  const beforeStartHooks: PoHeadlessHook<'before_agent_start'>[] = [];
  const resources: PoHeadlessResource[] = [];
  const changeSelection = vi.fn(async (_change?: unknown): Promise<undefined> => undefined);
  const disposed = vi.fn();
  const unsubscribe = vi.fn();
  const inspectCapabilities = vi.fn(() => ({ revision: 1, ready: true, capabilities: [] }));
  type Listener = Parameters<PoHeadlessHostService['subscribeSelection']>[0];
  const selectionListeners = new Set<Listener>();
  const notifySelection = async (...args: Parameters<Listener>) => {
    for (const listener of selectionListeners) await listener(...args);
  };
  let resolveInitial:
    | ((selection: PoHeadlessSelection) => PoHeadlessSelection | Promise<PoHeadlessSelection>)
    | undefined;
  const host = {
    context: initialExecution ?? execution(temporaryRoot(), undefined),
    inspectCapabilities,
    registerInitialSelectionResolver: (
      resolve: (selection: PoHeadlessSelection) => PoHeadlessSelection | Promise<PoHeadlessSelection>,
    ) => {
      resolveInitial = resolve;
      return () => {
        resolveInitial = undefined;
      };
    },
    subscribeSelection: (listener: Parameters<PoHeadlessHostService['subscribeSelection']>[0]) => {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
        unsubscribe();
      };
    },
    registerResource: (resource: PoHeadlessResource) => {
      resources.push(resource);
      return { dispose: disposed };
    },
    registerCommand: (command: PoHeadlessCommand) => {
      commands.push(command);
      return { dispose: disposed };
    },
    registerHook: (hook: PoHeadlessHook) => {
      if (hook.event === 'session_start') hooks.push(hook as PoHeadlessHook<'session_start'>);
      if (hook.event === 'before_agent_start') beforeStartHooks.push(hook as PoHeadlessHook<'before_agent_start'>);
      return { dispose: disposed };
    },
    registerActivity: (activity: PoHeadlessActivity) => {
      if (options.registerApi && activity.name.startsWith('api:')) routeActivities.push(activity);
      return { dispose: disposed };
    },
    changeSelection,
  } as unknown as PoHeadlessHostService;
  // A host scope and a session below it, each served and running the plugin's level.
  const platform = createNodePlatform();
  const hostScope = await PoServerScope.open('host');
  scopes.push(hostScope);
  await hostScope.serve({
    host: servedHost('host', {
      cwd: os.tmpdir(),
      environment: {},
      ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
    }),
    platform,
  });
  if (options.memoryPolicy) await hostScope.bind(PROFILE_MEMORY_POLICY_CONTRACT, options.memoryPolicy);
  await hostScope.install([serverPlugin]);
  const context = await PoServerScope.open('session', hostScope);
  scopes.push(context);
  await context.serve({
    host: {
      ...servedHost('session', {
        cwd: os.tmpdir(),
        ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
        ...(options.startedBy === undefined ? {} : { startedBy: options.startedBy as PoApiContext['startedBy'] }),
        sessionId: host.context.sessionId,
        ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
        ...(options.onNotice === undefined ? {} : { onNotice: options.onNotice }),
      }),
      ...(options.registerApi ? { registerApi: options.registerApi } : {}),
    },
    platform: options.tracer
      ? {
          ...platform,
          telemetry: {
            tracer: options.tracer,
            logger: options.logger ?? Logger.make(() => undefined),
            endpointSource: 'none',
            flush: vi.fn(),
          },
        }
      : platform,
  });
  await context.bind(PoHeadlessHost, host);
  if (options.outcome) await context.bind(PROFILE_INITIAL_OUTCOME_CONTRACT, options.outcome);
  await context.install([serverPlugin]);
  for (const activity of routeActivities) await activity.start(host.context);
  const dispose = async () => {
    await context.dispose();
    await hostScope.dispose();
  };
  configureSources?.(readProfileSources(context)!);
  const selection = (await resolveInitial?.(host.context.selection)) ?? host.context.selection;
  Object.assign(host.context, { selection });
  await notifySelection(selection, {});
  return {
    context,
    hostScope,
    initial: selection,
    notify: host.context.client.notify as ReturnType<typeof vi.fn>,
    appendCustomEntry: host.context.session.appendCustomEntry as ReturnType<typeof vi.fn>,
    changeSelection,
    host,
    command: commands[0]!,
    dispose,
    disposed,
    hook: hooks[0]!,
    beforeStart: beforeStartHooks[0]!,
    resources,
    runtime: context.resolve(PROFILE_RUNTIME_CONTRACT)!,
    unsubscribe,
    selectProfile: async (profile: string | undefined, refresh = false) => {
      const next = { ...host.context.selection, profile };
      Object.assign(host.context, { selection: next });
      await notifySelection(next, refresh ? { refresh: ['profile'] } : {});
    },
    inspectCapabilities,
  };
}

async function profileResource(): Promise<PoHeadlessResource> {
  const resource = (await profileSetup()).resources.find(({ name }) => name === 'po/profile-config');
  if (!resource) throw new Error('profile headless resource was not registered');
  return resource;
}

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('profile headless resource', () => {
  it.each([false, true])('omits memory guidance without hosted authority (enabled=%s)', async (enabled) => {
    const { resources } = await profileSetup(undefined, undefined, { memoryPolicy: { enabled } });
    expect(resources.map(({ name }) => name)).not.toContain('codemode-how-to-memory');
  });

  it.each([false, true])('pins scoped recall and the report example with Help=%s', async (help) => {
    const current = execution(temporaryRoot(), undefined);
    const { resources, host } = await profileSetup({
      ...current,
      selection: { ...current.selection, state: { mode: help ? ['help'] : [] } },
    });
    const guide = resources.find(({ name }) => name === 'codemode-how-to-memory')!;
    expect(guide.pinned).toBe(true);
    expect(guide.when).toBeUndefined();
    const text = await guide.read(host.context);
    expect(text).toContain(`description: '${guide.description}'`);
    expect(text).toContain('exact scoped ID');
    expect(text).toContain('weekly-totals');
    expect(text).toContain('recorded decision and revision');
  });

  it('refuses a restricted child before it saves a report procedure or script', async () => {
    const { runtime, host } = await profileSetup();
    const { store } = await memoryFixture();
    const sessionId = host.context.sessionId;
    try {
      const namespace = createProfileMemoryNamespace({ store, runtime, sessionId, assertAvailable() {} });
      const child = namespace.bind({
        sessionId,
        signal: new AbortController().signal,
        caller: 'child',
        onDispose() {},
      }) as unknown as {
        saveScript(input: unknown): Promise<unknown>;
        saveSkill(input: unknown): Promise<unknown>;
      };
      const name = 'weekly-totals';
      await expect(child.saveScript({ name, code: 'return 0;' })).rejects.toThrow('Only the main agent');
      await expect(child.saveSkill({ name, description: 'Totals', body: 'Sum rows.' })).rejects.toThrow(
        'Only the main agent',
      );
    } finally {
      await store.close();
    }
  });

  it('corrects only the requested report format and refuses stale feedback', async () => {
    const { store } = await memoryFixture();
    const profile = 'Work';
    try {
      const weekly = await store.write(profile, { title: 'Report format', body: 'Weekly bullets' });
      const daily = await store.write(profile, { title: weekly.title, body: 'Daily bullets' });
      expect(await store.search(profile, 'bullets')).toHaveLength(2);
      expect(await store.search(profile, 'signature')).toEqual([]);
      const target = (await store.read(profile, daily.id))!;
      const change = { id: target.id, title: target.title, expectedRevision: target.revision };
      const updated = await store.write(profile, { ...change, body: 'Daily table' });
      await expect(store.write(profile, { ...change, body: 'Daily prose' })).rejects.toThrow('Memory changed');
      expect(await store.read(profile, daily.id)).toEqual(updated);
      expect(updated.body).toBe('Daily table');
      expect(await store.read(profile, weekly.id)).toEqual(weekly);
    } finally {
      await store.close();
    }
  });

  it('uses the admitted filesystem and host home for persona, command and identity reads', async () => {
    const root = temporaryRoot();
    const homeDirectory = temporaryRoot();
    const personaDirectory = path.join(homeDirectory, '.po', 'agents', 'writer');
    fs.mkdirSync(personaDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(personaDirectory, 'profile.md'),
      '---\nname: Hosted Writer\n---\nUse the admitted filesystem.',
    );
    fs.mkdirSync(path.join(homeDirectory, '.po'), { recursive: true });
    const configFile = path.join(homeDirectory, '.po', 'profiles.yaml');
    fs.writeFileSync(configFile, 'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n');
    const current = execution(root, 'writer');
    Object.assign(current, { environment: {} });
    expect(current.environment.HOME).toBeUndefined();
    const mounted = await profileSetup(current, undefined, { homeDirectory });
    expect(mounted.runtime.readSelection().profileName).toBe('writer');
    const read = vi.spyOn(mounted.context.resolve(PO_FS_CONTRACT)!, 'readTextFile');
    try {
      const resource = mounted.resources.find(({ name }) => name === 'po/profile-config')!;
      expect(await resource.read(current)).toContain('Use the admitted filesystem.');
      expect(read.mock.calls.some(([file]) => file === configFile)).toBe(true);
      read.mockClear();
      vi.mocked(current.client.request).mockResolvedValue('writer');
      await mounted.command.execute('', current);
      expect(current.client.request).toHaveBeenCalledWith(
        expect.objectContaining({ options: expect.arrayContaining([expect.objectContaining({ value: 'writer' })]) }),
      );
      expect(read.mock.calls.some(([file]) => file === configFile)).toBe(true);
      read.mockClear();
      await mounted.hook.handle({}, current);
      expect(current.session.appendCustomEntry).toHaveBeenCalledWith('po-profile-identity', {
        profile: 'writer',
        name: 'Hosted Writer',
      });
    } finally {
      read.mockRestore();
    }
  });

  it('keeps explicit session HOME ahead of host home during initial resolution', async () => {
    const current = execution(temporaryRoot(), 'writer');
    const home = current.environment.HOME!;
    fs.mkdirSync(path.join(home, '.po', 'agents', 'writer'), { recursive: true });
    fs.writeFileSync(path.join(home, '.po', 'agents', 'writer', 'SOUL.md'), 'Session home persona.');
    fs.writeFileSync(
      path.join(home, '.po', 'profiles.yaml'),
      'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n',
    );
    const mounted = await profileSetup(current, undefined, { homeDirectory: temporaryRoot() });
    expect(mounted.initial.profile).toBe('writer');
    expect(mounted.runtime.readSelection().profileName).toBe('writer');
    expect(await mounted.resources.find(({ name }) => name === 'po/profile-config')!.read(current)).toContain(
      'Session home persona.',
    );
  });

  it('reads only the selected persona, re-reads its source, and never exposes profile env', async () => {
    const root = temporaryRoot();
    const personaDirectory = path.join(root, 'agents', 'writer', 'mara');
    fs.mkdirSync(personaDirectory, { recursive: true });
    fs.writeFileSync(path.join(personaDirectory, 'profile.md'), '# Mara, first version');
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'profiles.yaml'),
      `profiles:\n  entries:\n    writer:\n      persona: agents/writer/mara\n      env:\n        API_TOKEN: ${SECRET}\n`,
    );

    const resource = await profileResource();
    const first = await resource.read(execution(root, 'writer'));
    expect(first).toContain('# Mara, first version');
    expect(first).not.toContain(SECRET);

    fs.writeFileSync(path.join(personaDirectory, 'profile.md'), '# Mara, reloaded');
    const second = await resource.read(execution(root, 'writer'));
    expect(second).toContain('# Mara, reloaded');
    expect(second).not.toContain(SECRET);
  });

  it('defers a restored persona only while its source is still loading', async () => {
    const root = temporaryRoot();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready = false;
    const wait = vi.fn(async () => {
      await gate;
      ready = true;
    });
    const mounted = await profileSetup(
      execution(root, undefined),
      (sources) =>
        sources.register('late', {
          ready: wait,
          isScopeReady: () => ready,
          list: () => [{ name: 'writer', source: 'late:writer', files: { 'SOUL.md': 'Restored writer.' } }],
        }),
      { workspaceId: 'ws-1', outcome: { intent: { kind: 'none' } } },
    );
    const resource = mounted.resources.find(({ name }) => name === 'po/profile-config')!;
    expect(resource).toMatchObject({ required: true });
    expect(await resource.preview!(execution(root, 'writer'))).toBe('');
    expect(await resource.read(execution(root, undefined))).toBe('(no active profile)');
    expect(wait).not.toHaveBeenCalled();
    const controller = new AbortController();
    const cancelled = resource.read({ ...execution(root, 'writer'), signal: controller.signal });
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    const pending = resource.read(execution(root, 'writer'));
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
    release();
    expect(await pending).toContain('Restored writer.');
    expect(await resource.read(execution(root, 'writer'))).toContain('Restored writer.');
  });

  it('reads a local persona between tools even when an unrelated catalog cannot refresh', async () => {
    const root = temporaryRoot();
    fs.mkdirSync(path.join(root, '.po'));
    fs.mkdirSync(path.join(root, 'agents', 'writer'), { recursive: true });
    const file = path.join(root, 'agents', 'writer', 'profile.md');
    fs.writeFileSync(file, '# Original');
    fs.writeFileSync(
      path.join(root, '.po', 'profiles.yaml'),
      'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n',
    );
    const current = execution(root, 'writer');
    let available = true;
    const mounted = await profileSetup(current, (sources) =>
      sources.register('unrelated', {
        list: () => [],
        isScopeReady: () => available,
        ready: async () => {
          if (!available) throw new Error('catalog refreshing');
        },
      }),
    );
    const resource = mounted.resources.find(({ name }) => name === 'po/profile-config')!;
    expect(await resource.read(current)).toContain('# Original');
    available = false;
    fs.writeFileSync(file, '# Current');
    expect(await resource.read(current)).toContain('# Current');
  });

  it('rechecks transient source readiness before failing a required persona read', async () => {
    const root = temporaryRoot();
    let ready = false;
    const wait = vi
      .fn(async () => {
        ready = true;
      })
      .mockRejectedValueOnce(new Error('publishing'));
    const mounted = await profileSetup(execution(root, undefined), (sources) =>
      sources.register('recovering', {
        ready: wait,
        isScopeReady: () => ready,
        list: () =>
          ready ? [{ name: 'writer', source: 'test:writer', files: { 'SOUL.md': 'Recovered writer.' } }] : [],
      }),
    );
    const resource = mounted.resources.find(({ name }) => name === 'po/profile-config')!;
    expect(await resource.read(execution(root, 'writer'))).toContain('Recovered writer.');
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it('rejects a same-name replacement from a different source', async () => {
    const current = execution(temporaryRoot(), 'writer');
    let original = true;
    const mounted = await profileSetup(current, (sources) => {
      sources.register('first', {
        list: () => (original ? [{ name: 'writer', source: 'first:writer', files: { 'SOUL.md': 'Original.' } }] : []),
      });
      sources.register('second', {
        list: () => [{ name: 'writer', source: 'second:writer', files: { 'SOUL.md': 'Replacement.' } }],
      });
    });
    const resource = mounted.resources.find(({ name }) => name === 'po/profile-config')!;
    expect(await resource.read(current)).toContain('Original.');
    original = false;
    await expect(resource.read(current)).rejects.toThrow('Profile owner changed');
  });

  it('rejects an unknown selected profile', async () => {
    const root = temporaryRoot();
    const resource = await profileResource();

    await expect(resource.read(execution(root, 'missing'))).rejects.toThrow('Unknown profile: missing');
  });
});

it('records the profile an open session applies, so management sees it in use', async () => {
  const root = temporaryRoot();
  fs.mkdirSync(path.join(root, 'agents', 'writer'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'writer', 'SOUL.md'), 'Writer.');
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n',
  );
  const mounted = await profileSetup(execution(root, 'writer'));
  const activity = mounted.context.resolve(PROFILE_ACTIVITY_CONTRACT)!;
  expect(activity.sessions('writer')).toEqual([{ sessionId: 'headless-profile-test' }]);
  await mounted.selectProfile(undefined);
  expect(activity.sessions('writer')).toEqual([]);
  await mounted.selectProfile('writer');
  if (typeof mounted.dispose === 'function') await mounted.dispose();
  expect(activity.sessions('writer')).toEqual([]);
});
it.each([undefined, { issuer: 'https://identity.example', subject: 'ada' }])(
  'reads current personal context for the trusted session starter %j',
  async (startedBy) => {
    const mounted = await profileSetup(undefined, undefined, { startedBy });
    const resource = mounted.resources.find(({ name }) => name === 'po/person-profile')!;
    expect(await resource.read(mounted.host.context)).toBe('');

    const snapshot = {
      id: 'u-123456abcdef',
      name: 'Ada',
      role: 'Engineer',
      objective: 'Build',
      aboutMe: '',
      revision: 1,
    };
    const read = vi.fn(async () => ({ ...snapshot, avatar: 'avatar-only-data' }));
    await mounted.hostScope.bind(PERSON_PROFILE_CONTRACT, { read } as unknown as PersonProfileService);

    const first = await resource.read(mounted.host.context);
    expect(first).toContain('"name":"Ada"');
    expect(first).not.toContain('avatar-only-data');
    expect(first).not.toContain('identity.example');
    expect(read).toHaveBeenCalledWith(startedBy);

    snapshot.name = 'Ada Lovelace';
    expect(await resource.read(mounted.host.context)).toContain('"name":"Ada Lovelace"');
  },
);

it('includes new participants on the next read and ignores display-only and inherited authors', async () => {
  const current = execution(temporaryRoot(), undefined);
  const rows: Record<string, unknown>[] = [];
  current.session.entriesNewestFirst = async function* () {
    yield* rows;
  };
  const mounted = await profileSetup(current);
  const resource = mounted.resources.find(({ name }) => name === 'po/person-profile')!;
  const starter = { id: 'u-123456abcdef', name: 'Ada', role: '', objective: '', aboutMe: '', revision: 1 };
  const second = { ...starter, id: 'u-123456abcdea', name: 'Grace', role: 'Engineer' };
  const outsider = 'u-123456abcdeb';
  const findById = vi.fn(async (id: string) => (id === second.id ? second : undefined));
  await mounted.hostScope.bind(PERSON_PROFILE_CONTRACT, {
    read: async () => starter,
    findById,
  } as unknown as PersonProfileService);

  expect(await resource.read(current)).not.toContain('Grace');
  rows.push(
    { type: 'message', message: { details: { sender: { kind: 'human', id: outsider } } } },
    { type: 'message', humanAuthor: { version: 1, profileId: outsider, sessionId: 'fork-parent' } },
    { type: 'message', humanAuthor: { version: 1, profileId: second.id, sessionId: current.sessionId } },
    { type: 'message', humanAuthor: { version: 1, profileId: second.id, sessionId: current.sessionId } },
  );
  const text = await resource.read(current);
  expect(text).toContain('"name":"Grace","role":"Engineer"');
  expect(text).not.toContain(outsider);
  expect(findById).toHaveBeenCalledExactlyOnceWith(second.id);
});
describe('headless profile command', () => {
  function configuredExecution() {
    const root = temporaryRoot();
    const personaDirectory = path.join(root, 'agents', 'writer', 'mara');
    fs.mkdirSync(personaDirectory, { recursive: true });
    fs.writeFileSync(path.join(personaDirectory, 'profile.md'), '# Mara');
    fs.mkdirSync(path.join(root, 'agents', 'reviewer', 'reed'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'reviewer', 'reed', 'profile.md'), '# Reed');
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'profiles.yaml'),
      'profiles:\n  entries:\n    writer:\n      persona: agents/writer/mara\n      env: {}\n    reviewer:\n      persona: agents/reviewer/reed\n      env: {}\n',
    );
    return execution(root, 'writer');
  }

  it.each(['', 'late'])('waits for a contributed profile before resolving %j', async (argument) => {
    const mounted = await profileSetup();
    const context = configuredExecution();
    let loaded = false;
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    readProfileSources(mounted.context)!.register('delayed', {
      list: () => (loaded ? [{ name: 'late', source: 'test:late', files: { 'SOUL.md': 'Late persona.' } }] : []),
      ready: async () => {
        await ready;
        loaded = true;
      },
    });
    vi.mocked(context.client.request).mockResolvedValue('late');
    const pending = mounted.command.execute(argument, context);
    expect(context.client.request).not.toHaveBeenCalled();
    expect(mounted.changeSelection).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(mounted.changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'profile', profile: 'late' });
    if (!argument)
      expect(context.client.request).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.arrayContaining([expect.objectContaining({ value: 'late' })]),
        }),
      );
  });

  it('opens after five seconds with partial profiles even when its notice never settles', async () => {
    const mounted = await profileSetup();
    const context = configuredExecution();
    let enterReadiness!: () => void;
    const enteredReadiness = new Promise<void>((resolve) => {
      enterReadiness = resolve;
    });
    readProfileSources(mounted.context)!.register('slow', {
      list: () => [],
      ready: () => {
        enterReadiness();
        return new Promise(() => undefined);
      },
    });
    vi.mocked(context.client.notify).mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      const pending = mounted.command.execute('', context);
      await enteredReadiness;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(context.client.request).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(context.client.request).toHaveBeenCalledOnce();
      expect(context.client.notify).toHaveBeenCalledExactlyOnceWith({
        level: 'info',
        body: 'Some profiles are unavailable. Showing the ones that loaded.',
        localization: {
          body: {
            key: 'profile.notice.someUnavailable',
            fallback: 'Some profiles are unavailable. Showing the ones that loaded.',
          },
        },
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failing source and a failing notice from blocking the picker', async () => {
    const log = vi.fn();
    const mounted = await profileSetup(undefined, undefined, {
      tracer: Tracer.nativeTracer,
      logger: Logger.make(({ logLevel, message }) => log(logLevel, message)),
    });
    const context = configuredExecution();
    readProfileSources(mounted.context)!.register('failed', {
      list: () => [],
      ready: async () => {
        throw new Error(SECRET);
      },
    });
    vi.mocked(context.client.notify).mockRejectedValue(new Error(SECRET));
    await mounted.command.execute('', context);
    expect(context.client.request).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith('Warn', ['[po-profile] Profile notice delivery unavailable.']),
    );
    expect(JSON.stringify(vi.mocked(context.client.notify).mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });

  it.each(['execution', 'lifetime'])('opens no picker when the %s aborts during file reads', async (owner) => {
    const mounted = await profileSetup();
    const controller = new AbortController();
    const context = { ...configuredExecution(), signal: controller.signal };
    let enterRead!: () => void;
    const enteredRead = new Promise<void>((resolve) => {
      enterRead = resolve;
    });
    let releaseRead!: () => void;
    const finishRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const read = vi.spyOn(mounted.context.resolve(PO_FS_CONTRACT)!, 'readTextFile').mockImplementationOnce(async () => {
      enterRead();
      await finishRead;
      throw new Error('File read cancelled');
    });
    try {
      const pending = mounted.command.execute('', context);
      await enteredRead;
      if (owner === 'execution') controller.abort(new Error('cancelled'));
      else if (typeof mounted.dispose === 'function') await mounted.dispose();
      releaseRead();
      await pending;
      expect(context.client.request).not.toHaveBeenCalled();
      expect(mounted.changeSelection).not.toHaveBeenCalled();
    } finally {
      releaseRead();
      read.mockRestore();
    }
  });

  it.each(['execution', 'lifetime'])('opens no picker when the %s aborts during readiness', async (owner) => {
    const mounted = await profileSetup();
    const controller = new AbortController();
    const context = { ...configuredExecution(), signal: controller.signal };
    let enterReadiness!: () => void;
    const enteredReadiness = new Promise<void>((resolve) => {
      enterReadiness = resolve;
    });
    readProfileSources(mounted.context)!.register('slow', {
      list: () => [],
      ready: () => {
        enterReadiness();
        return new Promise(() => undefined);
      },
    });
    const pending = mounted.command.execute('', context);
    await enteredReadiness;
    if (owner === 'execution') controller.abort(new Error('cancelled'));
    else if (typeof mounted.dispose === 'function') await mounted.dispose();
    await pending;
    expect(context.client.request).not.toHaveBeenCalled();
    expect(mounted.changeSelection).not.toHaveBeenCalled();
  });

  it('opens a typed picker and applies the selected configured profile', async () => {
    const { changeSelection, command } = await profileSetup();
    const context = configuredExecution();
    vi.mocked(context.client.request).mockResolvedValue('reviewer');
    await command.execute('', context);
    expect(context.client.request).toHaveBeenCalledExactlyOnceWith({
      kind: 'select',
      title: 'Profile (current: writer)',
      options: [
        { label: 'None', value: '' },
        { label: 'reviewer', value: 'reviewer', description: 'agents/reviewer/reed' },
        { label: 'writer', value: 'writer', description: 'agents/writer/mara' },
      ],
    });
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'profile', profile: 'reviewer' });
    expect(context.session.appendCustomEntry).toHaveBeenCalledWith('po-profile-identity', {
      profile: 'reviewer',
    });
  });

  it('publishes the selected identity when the headless session starts', async () => {
    const { hook } = await profileSetup();
    const context = configuredExecution();
    await hook.handle({}, context);
    expect(context.session.appendCustomEntry).toHaveBeenCalledWith('po-profile-identity', {
      profile: 'writer',
    });
  });

  it('clears the selection and journals an identity reset when None is picked', async () => {
    const { changeSelection, command } = await profileSetup();
    const context = configuredExecution();
    vi.mocked(context.client.request).mockResolvedValue('');
    await command.execute('', context);
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'profile', profile: undefined });
    expect(context.session.appendCustomEntry).toHaveBeenCalledExactlyOnceWith('po-profile-identity', { profile: null });
  });

  it('still applies None when the session already has no profile', async () => {
    const { changeSelection, command } = await profileSetup();
    const context = configuredExecution();
    Object.assign(context, { selection: { ...context.selection, profile: undefined } });
    vi.mocked(context.client.request).mockResolvedValue('');
    await command.execute('', context);
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'profile', profile: undefined });
  });

  it('applies a null API pick when the session already has no profile', async () => {
    const mounted = await profileSetup(execution(temporaryRoot(), undefined));
    const input = {
      agent: mounted.host,
      path: createNodePlatform().path,
      fs: mounted.context.resolve(PO_FS_CONTRACT)!,
      sources: undefined,
      scope: {},
      signal: new AbortController().signal,
    };
    const put = (profile: string | null) =>
      selectSessionProfile(
        input,
        new Request('http://localhost/current', { method: 'PUT', body: JSON.stringify({ profile }) }),
      );
    expect((await put(null)).status).toBe(200);
    expect(mounted.changeSelection).toHaveBeenCalledExactlyOnceWith(
      { axis: 'profile', profile: undefined },
      { atToolBoundary: true },
    );
  });

  it('starts with None when the saved profile no longer exists', async () => {
    const context = execution(temporaryRoot(), 'deleted');
    const mounted = await profileSetup(context);
    expect(context.selection.profile).toBeUndefined();
    expect(mounted.runtime.readSelection().profileName).toBeUndefined();
    expect(mounted.runtime.readSelection().env).toBeUndefined();
    expect(await mounted.resources.find(({ name }) => name === 'po/profile-config')!.read(context)).toBe(
      '(no active profile)',
    );
    await mounted.hook.handle({}, context);
    expect(context.session.appendCustomEntry).toHaveBeenCalledWith('po-profile-identity', { profile: null });
  });

  it('keeps a saved profile contributed by a plugin', async () => {
    const context = execution(temporaryRoot(), 'inline');
    const mounted = await profileSetup(context, (sources) =>
      sources.register('test', {
        list: () => [{ name: 'inline', source: 'test:inline', files: { 'SOUL.md': 'Inline persona.' } }],
      }),
    );
    expect(context.selection.profile).toBe('inline');
    expect(mounted.runtime.readSelection().profileName).toBe('inline');
    expect(await mounted.resources.find(({ name }) => name === 'po/profile-config')!.read(context)).toContain(
      'Inline persona.',
    );
  });

  it.each([undefined, false, 'writer'])(
    'does not transition for cancellation or the current profile: %s',
    async (answer) => {
      const { changeSelection, command } = await profileSetup();
      const context = configuredExecution();
      vi.mocked(context.client.request).mockResolvedValue(answer);
      await command.execute('', context);
      expect(changeSelection).not.toHaveBeenCalled();
    },
  );

  it('marks the picker as recovery-only and retries the current profile when admission failed', async () => {
    const mounted = await profileSetup();
    const context = configuredExecution();
    expect(mounted.command.selectionRecovery).toBe(true);
    mounted.inspectCapabilities.mockReturnValue({ revision: 1, ready: false, capabilities: [] });
    await mounted.command.execute('writer', context);
    expect(mounted.changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'profile', profile: 'writer' });
  });

  it('reports unavailable integrations without exposing the provider error or journaling identity', async () => {
    const { changeSelection, command } = await profileSetup();
    const context = configuredExecution();
    changeSelection.mockRejectedValue(new PoHeadlessPromptAdmissionError({ cause: new Error(SECRET) }));
    const result = command.execute('reviewer', context);
    await expect(result).rejects.toBeInstanceOf(PoSessionSetupError);
    await expect(result).rejects.toThrow('Restore its credential or choose another profile');
    await expect(result).rejects.not.toThrow(SECRET);
    expect(context.session.appendCustomEntry).not.toHaveBeenCalled();
  });

  it('rejects unknown values and propagates selection failures', async () => {
    const { changeSelection, command } = await profileSetup();
    const context = configuredExecution();
    await expect(command.execute('missing', context)).rejects.toThrow('Unknown profile: missing');
    vi.mocked(context.client.request).mockResolvedValue('missing');
    await expect(command.execute('', context)).rejects.toThrow('Unknown profile: missing');
    expect(changeSelection).not.toHaveBeenCalled();
    vi.mocked(context.client.request).mockResolvedValue('reviewer');
    changeSelection.mockRejectedValueOnce(new Error('Selection was not applied'));
    await expect(command.execute('', context)).rejects.toThrow('Selection was not applied');
  });
});

it('restricts profile aliases to the session environment without publishing resolved values', async () => {
  const root = temporaryRoot();
  fs.mkdirSync(path.join(root, 'agents', 'worker'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'worker', 'profile.md'), '# Worker');
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    JSON.stringify({
      profiles: {
        entries: {
          worker: {
            persona: 'agents/worker',
            env: { LOGIN: 'fixture@example.test' },
            secrets: {
              TOKEN: {
                vault: { namespace: 'secrets', key: 'FIXTURE', field: 'value' },
                purposes: ['browser', 'input'],
                allowedOrigins: ['https://example.test'],
                allowedTargets: { ios: ['com.example.app'] },
              },
              OTHER: {
                vault: { namespace: 'logins', key: 'FIXTURE', field: 'value' },
                purposes: ['browser', 'input'],
                allowedOrigins: ['https://example.test'],
                allowedTargets: { ios: ['com.example.app'] },
              },
            },
          },
        },
      },
    }),
  );
  const mounted = await profileSetup(execution(root, 'worker'));
  const contract = defineServiceContract<ProfileEnvironmentReader>()('po/environment-profile', {
    scope: 'session',
    description: 'Synthetic session environment',
  });
  const record = (value: string) => ({ value: { value }, revision: 1, updatedAt: 1 });
  const get = vi.fn(async (_namespace: string, _key: string) => record(SECRET));
  // Both generations model the environment package, not a host-provided service.
  const environmentProvider = {
    owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
    contracts: [contract],
  } as const;
  const provider = { dispose: await mounted.context.bind(contract, { get }, environmentProvider) };
  await mounted.runtime.ready();
  expect(mounted.runtime.readSelection().env).toEqual({ LOGIN: 'fixture@example.test' });
  await expect(mounted.runtime.resolveSecret('TOKEN', { origin: 'https://example.test' })).resolves.toBe(SECRET);
  await expect(
    mounted.runtime.resolveInputSecret('TOKEN', { surface: 'ios', target: 'com.example.app' }),
  ).resolves.toBe(SECRET);
  expect(get).toHaveBeenNthCalledWith(1, 'secrets', 'FIXTURE');
  await expect(mounted.runtime.resolveSecret('OTHER', { origin: 'https://example.test' })).rejects.toThrow(
    'Profile secret resolution failed',
  );
  await expect(mounted.runtime.resolveSecret('TOKEN', { origin: 'https://evil.test' })).rejects.toThrow('origin');
  expect(get).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(mounted.runtime.readSelection())).not.toContain(SECRET);
  expect(JSON.stringify(mounted.notify.mock.calls)).not.toContain(SECRET);

  let finish!: (value: ReturnType<typeof record>) => void;
  get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const generation = mounted.runtime.readSelection().generation;
  const pending = mounted.runtime.resolveSecret('TOKEN', { origin: 'https://example.test' });
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
  await provider.dispose();
  await expect(mounted.runtime.resolveSecret('TOKEN', { origin: 'https://example.test' })).rejects.toThrow(
    'Profile secret resolution failed',
  );
  await mounted.context.bind(
    contract,
    {
      get: async () => record(SECRET + '-replacement'),
    },
    environmentProvider,
  );
  finish(record(SECRET));
  await expect(pending).rejects.toThrow('Profile secret resolution failed');
  await expect(mounted.runtime.resolveSecret('TOKEN', { origin: 'https://example.test' })).resolves.toBe(
    `${SECRET}-replacement`,
  );
  expect(mounted.runtime.readSelection().generation).toBe(generation);
  await mounted.dispose?.();
});

it('resolves profile aliases through the profile, user, workspace and host vault layers', async () => {
  // The real po-vault broker, loaded by path: po-profile reads it only through the session contract.
  const vaultSource = new URL('../../../po-vault/src/exports/index.ts', import.meta.url).href;
  const memorySource = new URL('../../../po-vault/src/services/memoryVault/index.ts', import.meta.url).href;
  const vaultModule = await import(/* @vite-ignore */ vaultSource);
  const memoryModule = await import(/* @vite-ignore */ memorySource);
  const root = temporaryRoot();
  fs.mkdirSync(path.join(root, 'agents', 'worker'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'worker', 'profile.md'), '# Worker');
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    JSON.stringify({
      profiles: {
        entries: {
          worker: {
            persona: 'agents/worker',
            secrets: {
              TOKEN: {
                vault: { namespace: 'secrets', key: 'FIXTURE', field: 'value' },
                purposes: ['browser'],
                allowedOrigins: ['https://example.test'],
              },
            },
          },
        },
      },
    }),
  );
  const host = memoryModule.createMemoryVault();
  const user = memoryModule.createMemoryVault();
  const starter = { issuer: 'https://id.example', subject: 'alice' };
  const identity = {
    profile: { id: 'env-1', key: 'staging' },
    generation: 1,
    workspaceId: 'ws-1',
    agentProfile: { key: 'owner:worker', verified: true },
    user: starter,
  };
  const broker = vaultModule.createVaultBroker(host, undefined, { userVault: () => () => user });
  const reader = broker.session(
    async () => identity,
    () => undefined,
  ).profile;
  const layers: { rank: number; owner: string; segment: string }[] = await vaultModule.vaultChain({
    environment: { id: 'env-1', key: 'staging' },
    profile: 'owner:worker',
    user: starter,
    workspace: 'ws-1',
  });
  const write = (rank: number, value: string) => {
    const layer = layers.find((entry) => entry.rank === rank)!;
    const store = layer.owner === 'user' ? user : host;
    const namespace = vaultModule.vaultAddress(layer.segment, 'secrets', 'FIXTURE').namespace;
    return store.put(namespace, 'FIXTURE', { value, purposes: ['browser'], allowedOrigins: ['https://example.test'] });
  };
  const mounted = await profileSetup(execution(root, 'worker'));
  const contract = defineServiceContract<ProfileEnvironmentReader>()('po/environment-profile', {
    scope: 'session',
    description: 'Session environment backed by the real vault broker',
  });
  await mounted.context.bind(contract, reader, {
    owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
    contracts: [contract],
  } as const);
  await mounted.runtime.ready();
  const resolve = () => mounted.runtime.resolveSecret('TOKEN', { origin: 'https://example.test' });
  const steps: [number, string][] = [
    [8, 'host-default'],
    [7, 'host-env'],
    [6, 'workspace-default'],
    [5, 'workspace-env'],
    [4, 'user-default'],
    [3, 'user-env'],
    [2, 'profile-default'],
    [1, 'profile-env'],
  ];
  for (const [rank, value] of steps) {
    await write(rank, value);
    await expect(resolve()).resolves.toBe(value);
  }
  await mounted.dispose?.();
});

it('publishes the applied profile for the vault profile layers', async () => {
  const root = temporaryRoot();
  fs.mkdirSync(path.join(root, 'agents', 'worker'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'worker', 'profile.md'), '# Worker');
  fs.mkdirSync(path.join(root, '.po'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.po', 'profiles.yaml'),
    JSON.stringify({ profiles: { entries: { worker: { persona: 'agents/worker' } } } }),
  );
  const mounted = await profileSetup(execution(root, 'worker'));
  await mounted.runtime.ready();
  const vaultProfile = await vi.waitFor(() => {
    const bound = mounted.context.resolve(PROFILE_VAULT_SESSION_PROFILE_CONTRACT);
    expect(bound?.current()).toBeDefined();
    return bound!;
  });
  const applied = vaultProfile.current()!;
  expect(applied.verified).toBe(true);
  expect(applied.key).toMatch(/^(owner|name):/u);
  expect(applied.key).toContain('worker');
  const stop = vaultProfile.subscribe(vi.fn());
  stop();
  await mounted.dispose?.();
});

describe('profile readiness admission', () => {
  function integratedExecution() {
    const root = temporaryRoot();
    fs.mkdirSync(path.join(root, 'agents', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'worker', 'profile.md'), '# Worker');
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'profiles.yaml'),
      `profiles:
  worker:
    persona: agents/worker
    integration:
      provider: unsendbox
      organizationId: org-a
      mailboxId: mailbox-a
      credentialRef: local-auth
      secrets:
        PASSWORD:
          credentialId: credential-a
          field: password
          allowedOrigins: [https://example.test]
`,
    );
    return execution(root, 'worker');
  }

  it('holds objectives on the applied generation until an explicit refresh or profile change', async () => {
    const current = integratedExecution();
    const base = {
      id: 'sweeps',
      measure: 'Reviews',
      target: 2,
      unit: 'sweeps',
      doneCondition: 'Classify each new request',
      requiredEvidence: 'Report URL',
      window: { period: 'daily', timeZone: 'Australia/Sydney' },
    };
    const write = (target: number) =>
      fs.writeFileSync(
        path.join(current.repoRoot, '.po', 'profiles.yaml'),
        JSON.stringify({ profiles: { worker: { persona: 'agents/worker', objectives: [{ ...base, target }] } } }),
      );
    write(2);
    const mounted = await profileSetup(current);
    const before = mounted.runtime.readSelection();
    expect(before.settings?.objectives).toEqual([base]);
    write(3);
    expect(mounted.runtime.readSelection().settings?.objectives).toEqual([base]);
    await mounted.selectProfile('worker', true);
    expect(before.signal.aborted).toBe(true);
    expect(mounted.runtime.readSelection().settings?.objectives).toEqual([{ ...base, target: 3 }]);
    await mounted.selectProfile(undefined);
    expect(mounted.runtime.readSelection().settings?.objectives).toBeUndefined();
    await mounted.dispose?.();
  });

  it('refreshes persona and environment together and sees new profiles on switch', async () => {
    const current = integratedExecution();
    const file = path.join(current.repoRoot, '.po', 'profiles.yaml');
    const write = (value: string) =>
      fs.writeFileSync(
        file,
        `profiles:
  worker:
    persona: agents/worker
    env:
      LOGIN: ${value}
`,
      );
    write('before');
    const mounted = await profileSetup(current);
    const before = mounted.runtime.readSelection();
    expect(before.env).toEqual({ LOGIN: 'before' });
    write('after');
    fs.writeFileSync(path.join(current.repoRoot, 'agents/worker/AGENTS.md'), '# Edited');
    await mounted.selectProfile('worker', true);
    expect(mounted.runtime.readSelection().env).toEqual({ LOGIN: 'after' });
    expect(mounted.runtime.readSelection().playbookHash).not.toBe(before.playbookHash);
    fs.appendFileSync(file, '  added:\n    persona: agents/worker\n');
    await mounted.selectProfile('added');
    expect(mounted.runtime.readSelection().env).toEqual({});
    await mounted.dispose?.();
  });

  it('invalidates the previous secret generation before a failing profile refresh', async () => {
    const current = integratedExecution();
    const mounted = await profileSetup(current);
    const resolveSecret = vi.fn(async () => SECRET);
    await mounted.runtime.attachProvider('unsendbox', async () => ({ resolveSecret, dispose: async () => {} }));
    const previous = mounted.runtime.readSelection();
    fs.writeFileSync(path.join(current.repoRoot, '.po', 'profiles.yaml'), 'profiles: [invalid');
    const refresh = mounted.selectProfile('worker', true);
    await expect(refresh).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(previous.signal.aborted).toBe(true);
    await expect(mounted.runtime.resolveSecret('PASSWORD', { origin: 'https://example.test' })).rejects.toThrow(
      'invalidated',
    );
    expect(resolveSecret).not.toHaveBeenCalled();
    await mounted.dispose?.();
  });

  it('throws a fatal admission error before journaling identity when configured provider is absent', async () => {
    const current = integratedExecution();
    const mounted = await profileSetup(current);
    await expect(mounted.hook.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(current.session.appendCustomEntry).not.toHaveBeenCalled();
    await expect(mounted.beforeStart.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    await mounted.dispose?.();
  });

  it('rebuilds on host profile selection and aborts/disposes the owning generation on shutdown', async () => {
    const current = integratedExecution();
    fs.appendFileSync(
      path.join(current.repoRoot, '.po', 'profiles.yaml'),
      `  reviewer:
    persona: agents/worker
    integration:
      provider: unsendbox
      organizationId: org-a
      mailboxId: mailbox-b
      credentialRef: local-auth
      secrets: {}
`,
    );
    const mounted = await profileSetup(current);
    const closed: string[] = [];
    const factory = vi.fn(async (binding: { mailboxId: string }, generation: { signal: AbortSignal }) => ({
      resolveSecret: async () => SECRET,
      dispose: async () => {
        expect(generation.signal.aborted).toBe(true);
        closed.push(binding.mailboxId);
      },
    }));
    await mounted.runtime.attachProvider('unsendbox', factory);
    const first = mounted.runtime.readSelection();
    await mounted.selectProfile('reviewer');
    expect(first.signal.aborted).toBe(true);
    expect(closed).toEqual(['mailbox-a']);
    expect(mounted.runtime.readSelection().integration?.mailboxId).toBe('mailbox-b');
    expect(factory).toHaveBeenCalledTimes(2);
    await mounted.selectProfile('reviewer');
    expect(factory).toHaveBeenCalledTimes(2);
    const last = mounted.runtime.readSelection();
    await mounted.dispose?.();
    expect(last.signal.aborted).toBe(true);
    expect(closed).toEqual(['mailbox-a', 'mailbox-b']);
    expect(mounted.unsubscribe).toHaveBeenCalledTimes(1);
    await expect(mounted.runtime.ready()).rejects.toThrow('invalidated');
  });

  it('classifies provider selection failure as fatal admission and keeps secrets unavailable', async () => {
    const current = integratedExecution();
    const mounted = await profileSetup(current);
    fs.appendFileSync(
      path.join(current.repoRoot, '.po', 'profiles.yaml'),
      '  missing:\n    persona: agents/worker\n    integration:\n      provider: unsendbox\n      organizationId: org-a\n      mailboxId: missing\n      credentialRef: missing\n      secrets: {}\n',
    );
    await mounted.runtime.attachProvider('unsendbox', async (binding) => {
      if (binding.mailboxId === 'missing') throw new Error(SECRET);
      return { resolveSecret: async () => SECRET, dispose: async () => {} };
    });
    try {
      const result = mounted.selectProfile('missing');
      await expect(result).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      await expect(result).rejects.not.toThrow(SECRET);
      await expect(mounted.beforeStart.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      await expect(mounted.runtime.resolveSecret('PASSWORD', { origin: 'https://example.test' })).rejects.toThrow();
      expect(current.session.appendCustomEntry).not.toHaveBeenCalled();
    } finally {
      await mounted.dispose?.();
    }
  });

  it('waits for a reloading source before selecting its profile, so the session does not wedge', async () => {
    const mounted = await profileSetup();
    let loaded = false;
    let finish!: () => void;
    const published = new Promise<void>((resolve) => {
      finish = resolve;
    });
    // A package reload swaps in a catalog that lists nothing until its discovery publishes.
    readProfileSources(mounted.context)!.register('reloaded', {
      list: () => (loaded ? [{ name: 'anouk', source: 'test:anouk', files: { 'SOUL.md': 'Anouk.' } }] : []),
      ready: async () => {
        await published;
        loaded = true;
      },
    });
    const selecting = mounted.selectProfile('anouk');
    finish();
    await selecting;
    expect(mounted.runtime.readSelection().profileName).toBe('anouk');
  });

  it('still refuses a profile its sources never publish, after the bounded wait', async () => {
    const mounted = await profileSetup();
    const ready = vi.fn(() => new Promise<void>(() => undefined));
    readProfileSources(mounted.context)!.register('slow', {
      list: () => [],
      ready,
    });
    vi.useFakeTimers();
    try {
      const selecting = expect(mounted.selectProfile('ghost')).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      await vi.waitFor(() => expect(ready).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(10_000);
      await selecting;
    } finally {
      vi.useRealTimers();
    }
  });
  it('admits only initialized generations and rejects a new turn after detaching the provider', async () => {
    const current = integratedExecution();
    const mounted = await profileSetup(current);
    const dispose = vi.fn(async () => {});
    const detach = await mounted.runtime.attachProvider('unsendbox', async () => ({
      resolveSecret: async () => SECRET,
      dispose,
    }));
    await mounted.hook.handle({}, current);
    expect(current.session.appendCustomEntry).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(current.session.appendCustomEntry).mock.calls)).not.toContain(SECRET);
    await mounted.beforeStart.handle({}, current);
    await detach();
    await expect(mounted.beforeStart.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(current.session.appendCustomEntry).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    await mounted.dispose?.();
  });

  describe('expected workflow execution identity', () => {
    const profileIdentity = (overrides: { mailboxId?: string } = {}): PoWorkflowExpectedIdentity => ({
      kind: 'profile',
      scope: { workspaceId: 'workspace-a', product: 'product-a', revision: 'scope-1' },
      definitionRevision: 'definition-1',
      roles: ['writer'],
      ref: 'stable-ref',
      profile: 'worker',
      contentDigest: 'a'.repeat(64),
      policyDigest: 'b'.repeat(64),
      provider: {
        provider: 'unsendbox',
        organizationId: 'org-a',
        mailboxId: overrides.mailboxId ?? 'mailbox-a',
        credentialRef: 'local-auth',
      },
    });

    /** Binds trusted workflow context the way the step bootstrap does, after the profile plugin mounted. */
    const bindIdentity = (context: PoServerScope, identity: PoWorkflowExpectedIdentity) =>
      context.bind(PO_WORKFLOW_CONTEXT_CONTRACT, { identity } as never);

    const attachedSetup = async () => {
      const current = integratedExecution();
      const mounted = await profileSetup(current);
      await mounted.runtime.attachProvider('unsendbox', async () => ({
        resolveSecret: async () => SECRET,
        dispose: async () => {},
      }));
      return { current, mounted };
    };

    it('admits a prompt whose initialized provider matches the trusted expected identity', async () => {
      const { current, mounted } = await attachedSetup();
      await bindIdentity(mounted.context, profileIdentity());
      await expect(mounted.beforeStart.handle({}, current)).resolves.toBeUndefined();
      await mounted.dispose?.();
    });

    it('rejects a prompt whose actual integration differs from the expected identity', async () => {
      const { current, mounted } = await attachedSetup();
      await bindIdentity(mounted.context, profileIdentity({ mailboxId: 'mailbox-b' }));
      await expect(mounted.beforeStart.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      await mounted.dispose?.();
    });

    it('rejects an explicit roleless session that actually selected a profile, without switching it', async () => {
      const { current, mounted } = await attachedSetup();
      await bindIdentity(mounted.context, { kind: 'none' });
      await expect(mounted.beforeStart.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      expect(mounted.runtime.readSelection().profileName).toBe('worker');
      expect(mounted.changeSelection).not.toHaveBeenCalled();
      await mounted.dispose?.();
    });

    it('admits an explicit roleless session with no profile and leaves ordinary sessions unchanged', async () => {
      const current = execution(temporaryRoot(), undefined);
      const mounted = await profileSetup(current);
      await expect(mounted.beforeStart.handle({}, current)).resolves.toBeUndefined();
      await bindIdentity(mounted.context, { kind: 'none' });
      await expect(mounted.beforeStart.handle({}, current)).resolves.toBeUndefined();
      await mounted.dispose?.();
    });

    it('rejects a prompt when the expected profile is not the one selected', async () => {
      const current = execution(temporaryRoot(), undefined);
      const mounted = await profileSetup(current);
      await bindIdentity(mounted.context, profileIdentity());
      await expect(mounted.beforeStart.handle({}, current)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      await mounted.dispose?.();
    });

    it('rejects when the selection is invalidated while the hook awaits readiness', async () => {
      const { current, mounted } = await attachedSetup();
      await bindIdentity(mounted.context, profileIdentity());
      const admission = mounted.beforeStart.handle({}, current);
      mounted.runtime.invalidate();
      await expect(admission).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
      await mounted.dispose?.();
    });
  });
});

describe('initial profile resolution', () => {
  const contributed = (name: string) => ({
    name,
    source: `test:${name}`,
    files: { 'SOUL.md': `${name} persona.` },
  });
  const named = (name: string) => ({ kind: 'named' as const, name });

  it('applies the profile a launching host already resolved without waiting on any source', async () => {
    const ready = vi.fn(async () => undefined);
    const context = execution(temporaryRoot(), undefined);
    const mounted = await profileSetup(
      context,
      (sources) => sources.register('mail', { list: () => [contributed('inline')], ready }),
      { outcome: { intent: named('inline'), resolvedProfile: 'inline' } },
    );

    expect(mounted.initial.profile).toBe('inline');
    expect(mounted.runtime.readSelection().profileName).toBe('inline');
    expect(ready).not.toHaveBeenCalled();
    expect(mounted.notify).not.toHaveBeenCalled();
  });

  it('lets a finished decision for no profile override a carried name without consulting the default', async () => {
    const context = execution(temporaryRoot(), 'stale');
    const defaultProfile = vi.fn(() => 'inline');
    const mounted = await profileSetup(
      context,
      (sources) => sources.register('mail', { list: () => [contributed('inline')], defaultProfile }),
      { workspaceId: 'ws-1', outcome: { intent: { kind: 'none' } } },
    );

    expect(mounted.initial.profile).toBeUndefined();
    expect(mounted.runtime.readSelection().profileName).toBeUndefined();
    expect(defaultProfile).not.toHaveBeenCalled();
  });

  it('clears a resolved name that disappeared before the session started and says so', async () => {
    const context = execution(temporaryRoot(), undefined);
    const mounted = await profileSetup(context, undefined, {
      outcome: { intent: named('gone'), resolvedProfile: 'gone' },
    });

    expect(mounted.initial.profile).toBeUndefined();
    await mounted.hook.handle({}, context);
    expect(mounted.notify).toHaveBeenCalledExactlyOnceWith({
      level: 'warning',
      body: expect.stringContaining('"gone"'),
    });
  });

  it('keeps a timeout at None even when the requested name arrives before startup and warns only once', async () => {
    const context = execution(temporaryRoot(), 'writer');
    const defaultProfile = vi.fn(() => 'writer');
    const mounted = await profileSetup(
      context,
      (sources) => sources.register('mail', { list: () => [contributed('writer')], defaultProfile }),
      { workspaceId: 'ws-1', outcome: { intent: named('writer'), warning: { code: 'timeout', requested: 'writer' } } },
    );
    await mounted.hook.handle({}, context);
    await mounted.hook.handle({}, context);
    expect(mounted.notify).toHaveBeenCalledExactlyOnceWith({
      level: 'warning',
      body: expect.stringContaining('"writer" was not ready within 10 seconds'),
    });
    expect(mounted.runtime.readSelection().profileName).toBeUndefined();
    expect(defaultProfile).not.toHaveBeenCalled();
  });

  it('shows the warning of a finished decision exactly once', async () => {
    const context = execution(temporaryRoot(), undefined);
    const mounted = await profileSetup(context, undefined, {
      outcome: { intent: named('ghost'), warning: { code: 'missing', requested: 'ghost' } },
    });

    expect(mounted.notify).not.toHaveBeenCalled();
    await mounted.hook.handle({}, context);
    await mounted.hook.handle({}, context);

    expect(mounted.notify).toHaveBeenCalledExactlyOnceWith({
      level: 'warning',
      body: expect.stringContaining('"ghost"'),
    });
    expect(mounted.initial.profile).toBeUndefined();
  });

  it('does not publish a handed-over outcome a second time', async () => {
    const outcome: InitialProfileOutcome = { intent: named('inline'), resolvedProfile: 'inline' };
    const mounted = await profileSetup(
      execution(temporaryRoot(), undefined),
      (sources) => sources.register('mail', { list: () => [contributed('inline')] }),
      { outcome },
    );

    expect(readInitialProfileOutcome(mounted.context)).toBe(outcome);
  });

  describe('without a launching host', () => {
    it('waits for a saved name a source has not delivered yet', async () => {
      const context = execution(temporaryRoot(), 'inline');
      let names: ReturnType<typeof contributed>[] = [];
      const mounted = await profileSetup(context, (sources) =>
        sources.register('mail', {
          list: () => names,
          ready: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            names = [contributed('inline')];
          },
        }),
      );

      expect(mounted.initial.profile).toBe('inline');
      expect(mounted.runtime.readSelection().profileName).toBe('inline');
      expect(mounted.notify).not.toHaveBeenCalled();
    });

    it('starts without a profile and warns once when the name never arrives', async () => {
      const context = execution(temporaryRoot(), 'inline');
      const mounted = await profileSetup(context, (sources) =>
        sources.register('mail', {
          list: () => [],
          ready: async () => {
            throw new Error(SECRET);
          },
        }),
      );

      expect(mounted.initial.profile).toBeUndefined();
      await mounted.hook.handle({}, context);
      await mounted.hook.handle({}, context);
      expect(mounted.notify).toHaveBeenCalledExactlyOnceWith({
        level: 'warning',
        body: expect.stringContaining('"inline"'),
      });
      expect(JSON.stringify(mounted.notify.mock.calls)).not.toContain(SECRET);
    });

    it('applies the default of a source when nothing asked for a profile in a known workspace', async () => {
      const context = execution(temporaryRoot(), undefined);
      const defaultProfile = vi.fn(async () => 'inline');
      const mounted = await profileSetup(
        context,
        (sources) =>
          sources.register('mail', {
            list: () => [contributed('inline')],
            ready: async () => undefined,
            defaultProfile,
          }),
        { workspaceId: 'ws-1' },
      );

      expect(mounted.initial.profile).toBe('inline');
      expect(mounted.runtime.readSelection().profileName).toBe('inline');
      expect(defaultProfile).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws-1' }, expect.any(AbortSignal));
    });

    it('asks for no default without a workspace', async () => {
      const defaultProfile = vi.fn(async () => 'inline');
      const mounted = await profileSetup(execution(temporaryRoot(), undefined), (sources) =>
        sources.register('mail', { list: () => [contributed('inline')], defaultProfile }),
      );

      expect(mounted.initial.profile).toBeUndefined();
      expect(defaultProfile).not.toHaveBeenCalled();
    });

    it('starts without a profile and warns once when the default is not in the workspace catalog', async () => {
      const context = execution(temporaryRoot(), undefined);
      const mounted = await profileSetup(
        context,
        (sources) => sources.register('mail', { list: () => [], defaultProfile: () => 'ghost' }),
        { workspaceId: 'ws-1' },
      );

      expect(mounted.initial.profile).toBeUndefined();
      await mounted.hook.handle({}, context);
      expect(mounted.notify).toHaveBeenCalledExactlyOnceWith({
        level: 'warning',
        body: expect.stringContaining('"ghost"'),
      });
    });

    it('publishes its own decision on the session so other packages read the same outcome', async () => {
      const mounted = await profileSetup(
        execution(temporaryRoot(), undefined),
        (sources) => sources.register('mail', { list: () => [contributed('inline')], defaultProfile: () => 'inline' }),
        { workspaceId: 'ws-1' },
      );

      expect(readInitialProfileOutcome(mounted.context)).toEqual({
        intent: { kind: 'unspecified' },
        workspaceId: 'ws-1',
        resolvedProfile: 'inline',
      });
    });

    it('publishes the decision even when no profile applies', async () => {
      const mounted = await profileSetup(execution(temporaryRoot(), undefined));

      expect(readInitialProfileOutcome(mounted.context)).toEqual({ intent: { kind: 'unspecified' } });
    });
  });
});

describe('profile identity marker', () => {
  const contributed = (name: string) => ({
    name,
    source: `test:${name}`,
    files: { 'SOUL.md': `${name} persona.` },
  });
  const withInline = (sources: ProfileSources) =>
    sources.register('mail', { list: () => [contributed('inline'), contributed('other')] });

  it('waits for session start before journaling the first selection', async () => {
    const context = execution(temporaryRoot(), 'inline');
    const mounted = await profileSetup(context, withInline);

    expect(mounted.appendCustomEntry).not.toHaveBeenCalled();
    await mounted.hook.handle({}, context);
    expect(mounted.appendCustomEntry).toHaveBeenCalledExactlyOnceWith('po-profile-identity', { profile: 'inline' });
  });

  it('journals a change another package applies, and a clear', async () => {
    const context = execution(temporaryRoot(), 'inline');
    const mounted = await profileSetup(context, withInline);
    await mounted.hook.handle({}, context);
    mounted.appendCustomEntry.mockClear();

    await mounted.selectProfile('other');
    await mounted.selectProfile(undefined);

    expect(mounted.appendCustomEntry.mock.calls).toEqual([
      ['po-profile-identity', { profile: 'other' }],
      ['po-profile-identity', { profile: null }],
    ]);
  });

  it('journals a change once when the command and the host both report it', async () => {
    const context = execution(temporaryRoot(), 'inline');
    const mounted = await profileSetup(context, withInline);
    await mounted.hook.handle({}, context);
    mounted.appendCustomEntry.mockClear();
    mounted.changeSelection.mockImplementation(async (change: unknown) => {
      await mounted.selectProfile((change as { profile?: string }).profile);
    });

    await mounted.command.execute('other', context);

    expect(mounted.appendCustomEntry).toHaveBeenCalledExactlyOnceWith('po-profile-identity', { profile: 'other' });
  });

  it('does not journal the unchanged selection again', async () => {
    const context = execution(temporaryRoot(), 'inline');
    const mounted = await profileSetup(context, withInline);
    await mounted.hook.handle({}, context);
    mounted.appendCustomEntry.mockClear();

    await mounted.selectProfile('inline');

    expect(mounted.appendCustomEntry).not.toHaveBeenCalled();
  });

  it('journals nothing for a selection whose provider failed admission', async () => {
    const current = execution(temporaryRoot(), undefined);
    fs.mkdirSync(path.join(current.repoRoot, 'agents', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(current.repoRoot, 'agents', 'worker', 'profile.md'), '# Worker');
    fs.mkdirSync(path.join(current.repoRoot, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(current.repoRoot, '.po', 'profiles.yaml'),
      'profiles:\n  worker:\n    persona: agents/worker\n    integration:\n      provider: unsendbox\n      organizationId: o\n      mailboxId: m\n      credentialRef: r\n      secrets: {}\n',
    );
    const mounted = await profileSetup(current);
    await mounted.hook.handle({}, current);
    await mounted.runtime.attachProvider('unsendbox', async () => {
      throw new Error(SECRET);
    });
    mounted.appendCustomEntry.mockClear();

    await expect(mounted.selectProfile('worker')).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);

    expect(mounted.appendCustomEntry).not.toHaveBeenCalled();
  });

  it('shares a mounted host contribution across the guard and launch and revokes it without reselection', async () => {
    const current = execution(temporaryRoot(), 'worker');
    fs.mkdirSync(path.join(current.repoRoot, 'agents', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(current.repoRoot, 'agents', 'worker', 'profile.md'), '# Worker');
    fs.mkdirSync(path.join(current.repoRoot, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(current.repoRoot, '.po', 'profiles.yaml'),
      JSON.stringify({ profiles: { worker: { persona: 'agents/worker' } } }),
    );
    const mounted = await profileSetup(current, undefined, { workspaceId: 'ws-1' });
    const started = Promise.withResolvers<void>();
    const browser = { profileName: 'shared', allowedOrigins: ['https://example.org'] };
    const result = Promise.withResolvers<{ browser: typeof browser }>();
    const enrich = vi.fn(() => {
      started.resolve();
      return result.promise;
    });
    const hook = followProfileEnrichmentHooks(mounted.hostScope.service(), { id: 'host.test', enrich });
    await mounted.hook.handle({}, current);
    expect(enrich).not.toHaveBeenCalled();
    const base = mounted.runtime.readSelection();
    expect(base.profileName).toBe('worker');
    const admission = mounted.beforeStart.handle({}, current);
    await Promise.race([started.promise, admission]);
    expect(enrich).toHaveBeenCalledOnce();
    const launch = mounted.runtime.ensureEnriched!({ reason: 'browser-launch' });
    result.resolve({ browser });
    await Promise.all([admission, launch]);
    expect(enrich).toHaveBeenCalledOnce();
    const effective = mounted.runtime.readSelection();
    expect(effective.browser?.profileName).toBe(browser.profileName);
    expect(effective.browser?.allowedOrigins).toContain('https://example.org');
    expect(effective.generation).toBe(base.generation);
    expect(effective.signal).toBe(base.signal);
    hook.dispose();
    expect(effective.browserSignal?.aborted).toBe(true);
    expect(mounted.runtime.readSelection()).toBe(base);
    expect(base.signal.aborted).toBe(false);
  });

  it('recovers a file profile browser when its workspace catalog becomes ready after selection', async () => {
    const current = execution(temporaryRoot(), 'worker');
    fs.mkdirSync(path.join(current.repoRoot, 'agents', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(current.repoRoot, 'agents', 'worker', 'profile.md'), '# Worker');
    fs.mkdirSync(path.join(current.repoRoot, '.po'), { recursive: true });
    const integration = { provider: 'unsendbox', organizationId: 'o', mailboxId: 'm', credentialRef: 'r', secrets: {} };
    const browser = { profileName: 'shared', mode: 'playwright', fingerprint: { required: true } };
    const binding = { ...integration, browser: { ...browser, allowedOrigins: ['https://example.org'] } };
    fs.writeFileSync(
      path.join(current.repoRoot, '.po', 'profiles.yaml'),
      JSON.stringify({ profiles: { worker: { persona: 'agents/worker', integration } } }),
    );
    let ready = false;
    let notify: (() => void) | undefined;
    const mounted = await profileSetup(
      current,
      (sources) =>
        sources.register('unsendbox', {
          list: () => [],
          ready: async () => undefined,
          isScopeReady: () => ready,
          browserBinding: () => binding,
          onChange(listener) {
            notify = listener;
            return () => {
              notify = undefined;
            };
          },
        }),
      { workspaceId: 'ws-1' },
    );
    await mounted.runtime.attachProvider('unsendbox', async () => ({
      resolveSecret: async () => 'secret',
      dispose: async () => undefined,
    }));
    await mounted.hook.handle({}, current);
    expect(mounted.runtime.readSelection().integration?.browser).toBeUndefined();
    await mounted.beforeStart.handle({}, current);
    ready = true;
    notify?.();
    const base = mounted.runtime.readSelection();
    await mounted.beforeStart.handle({}, current);
    await mounted.runtime.ensureEnriched!({ reason: 'browser-launch' });
    expect(mounted.runtime.readSelection().signal).toBe(base.signal);
    expect(mounted.runtime.readSelection().generation).toBe(base.generation);
    const applied = mounted.runtime.readSelection();
    expect(applied.integration?.browser).toMatchObject(browser);
    await mounted.beforeStart.handle({}, current);
    expect(mounted.runtime.readSelection()).toBe(applied);
  });

  it('reconciles live presentation updates from ProfileSources.onChange without owner takeover and drains pre-session-start updates', async () => {
    let displayName = 'Ada v1';
    let notify: (() => void) | undefined;
    const context = execution(temporaryRoot(), 'ada');
    const mounted = await profileSetup(context, (sources) =>
      sources.register('mail', {
        list: () => [
          {
            name: 'ada',
            source: 'test:ada',
            files: { 'profile.md': `---\nname: ${displayName}\n---\nAda persona.` },
            integration: {
              provider: 'unsendbox',
              organizationId: 'org-1',
              mailboxId: 'mb-1',
              credentialRef: 'ref-1',
              secrets: {},
            },
          },
        ],
        onChange: (cb) => {
          notify = cb;
          return () => {
            if (notify === cb) notify = undefined;
          };
        },
      }),
    );

    await mounted.runtime.attachProvider('unsendbox', async () => ({
      resolveSecret: async () => 'secret',
      dispose: async () => undefined,
    }));

    // Pre-session_start update is reflected in the first journaled marker.
    displayName = 'Ada v2';
    notify?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await mounted.hook.handle({}, context);
    expect(mounted.appendCustomEntry).toHaveBeenCalledWith('po-profile-identity', {
      profile: 'ada',
      name: 'Ada v2',
    });

    // Post-session_start same-owner update appends a new identity marker.
    mounted.appendCustomEntry.mockClear();
    displayName = 'Ada v3';
    notify?.();
    await vi.waitFor(() =>
      expect(mounted.appendCustomEntry).toHaveBeenCalledWith('po-profile-identity', {
        profile: 'ada',
        name: 'Ada v3',
      }),
    );
  });

  it('rejects forced-refresh owner takeover without invalidating runtime, and rejects mismatched staged expectedOwner', async () => {
    let mailbox = 'mb-1';
    let personaBody = 'Ada persona.';
    const factory = vi.fn(async () => ({
      resolveSecret: async () => 'secret',
      dispose: async () => undefined,
    }));
    const context = execution(temporaryRoot(), 'ada');
    const mounted = await profileSetup(context, (sources) =>
      sources.register('mail', {
        list: () => [
          {
            name: 'ada',
            source: 'test:ada',
            files: { 'profile.md': `---\nname: Ada\n---\n${personaBody}` },
            integration: {
              provider: 'unsendbox',
              organizationId: 'org-1',
              mailboxId: mailbox,
              credentialRef: 'ref-1',
              secrets: {},
            },
          },
        ],
      }),
    );
    await mounted.runtime.attachProvider('unsendbox', factory);
    const before = mounted.runtime.readSelection();
    expect(factory).toHaveBeenCalledTimes(1);

    // Same owner forced refresh with unchanged inputs skips provider reinitialization.
    await expect(mounted.selectProfile('ada', true)).resolves.toBeUndefined();
    expect(before.signal.aborted).toBe(false);
    expect(factory).toHaveBeenCalledTimes(1);

    // Same owner forced refresh with changed inputs rebuilds the runtime.
    personaBody = 'Ada persona v2.';
    await expect(mounted.selectProfile('ada', true)).resolves.toBeUndefined();
    expect(before.signal.aborted).toBe(true);
    expect(factory).toHaveBeenCalledTimes(2);

    // Owner takeover during forced refresh throws ProfileRestoreError('profile-changed') without invalidating runtime.
    const stable = mounted.runtime.readSelection();
    mailbox = 'mb-2';
    await expect(mounted.selectProfile('ada', true)).rejects.toMatchObject({ code: 'profile-changed' });
    expect(stable.signal.aborted).toBe(false);
    // Mismatched staged expectedOwner rejects at applyHandoff.
    const stagedContext = execution(temporaryRoot(), 'ada');
    await expect(
      profileSetup(
        stagedContext,
        (sources) =>
          sources.register('mail', {
            list: () => [
              {
                name: 'ada',
                source: 'test:ada',
                files: { 'profile.md': '---\nname: Ada\n---\nAda persona.' },
                integration: {
                  provider: 'unsendbox',
                  organizationId: 'org-1',
                  mailboxId: 'mb-actual',
                  credentialRef: 'ref-1',
                  secrets: {},
                },
              },
            ],
          }),
        {
          outcome: {
            intent: { kind: 'named', name: 'ada' },
            resolvedProfile: 'ada',
            expectedOwner: {
              name: 'ada',
              origin: 'plugin',
              sourceId: 'mail',
              bindingKey: JSON.stringify(['unsendbox', 'org-1', 'mb-expected', 'ref-1']),
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'profile-changed' });
  });

  it('skips provider reinitialization only when forced refresh inputs are unchanged, blocks on failure, and recovers on fresh selection or provider attach', async () => {
    let personaBody = 'Ada persona.';
    let failFactory = false;
    const factory = vi.fn(async () => {
      if (failFactory) throw new Error('mailbox validation failed');
      return {
        resolveSecret: async () => 'secret-value',
        dispose: async () => undefined,
      };
    });
    const context = execution(temporaryRoot(), 'ada');
    const mounted = await profileSetup(context, (sources) =>
      sources.register('mail', {
        list: () => [
          {
            name: 'ada',
            source: 'test:ada',
            files: { 'profile.md': `---\nname: Ada\n---\n${personaBody}` },
            integration: {
              provider: 'unsendbox',
              organizationId: 'org-1',
              mailboxId: 'mb-1',
              credentialRef: 'ref-1',
              secrets: {},
            },
          },
        ],
      }),
    );
    const detach = await mounted.runtime.attachProvider('unsendbox', factory);
    const initial = mounted.runtime.readSelection();
    expect(factory).toHaveBeenCalledTimes(1);

    // Unchanged forced refresh preserves the live generation and avoids reinitializing the mailbox provider.
    await expect(mounted.selectProfile('ada', true)).resolves.toBeUndefined();
    expect(mounted.runtime.readSelection()).toBe(initial);
    expect(initial.signal.aborted).toBe(false);
    expect(factory).toHaveBeenCalledTimes(1);
    await expect(mounted.hook.handle({}, context)).resolves.toBeUndefined();

    // Changed input while provider fails invalidates previous generation and blocks prompt admission.
    personaBody = 'Ada persona v2.';
    failFactory = true;
    await expect(mounted.selectProfile('ada', true)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(initial.signal.aborted).toBe(true);
    expect(mounted.runtime.readApplied?.()).toBeUndefined();
    await expect(mounted.hook.handle({}, context)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);

    // Subsequent forced refresh cannot skip while unapplied; once provider recovers, fresh selection restores readiness.
    failFactory = false;
    await expect(mounted.selectProfile('ada', true)).resolves.toBeUndefined();
    expect(mounted.runtime.readApplied?.()?.profileName).toBe('ada');
    await expect(mounted.hook.handle({}, context)).resolves.toBeUndefined();

    // Detaching provider blocks admission and prevents skipping; reattaching restores readiness.
    await detach();
    expect(mounted.runtime.readApplied?.()).toBeUndefined();
    await expect(mounted.hook.handle({}, context)).rejects.toBeInstanceOf(PoHeadlessPromptAdmissionError);
    await mounted.runtime.attachProvider('unsendbox', factory);
    expect(mounted.runtime.readApplied?.()?.profileName).toBe('ada');
    await expect(mounted.hook.handle({}, context)).resolves.toBeUndefined();
    await mounted.dispose?.();
  });
});

it('masks person lookup failures and records only the status on the mounted profile route', async () => {
  const apis: PoApi[] = [];
  const spans: Tracer.Span[] = [];
  const mounted = await profileSetup(execution(temporaryRoot(), undefined), undefined, {
    tracer: Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    }),
    registerApi(api) {
      apis.push(api);
      return { mounted: true, dispose() {} };
    },
  });
  const read = vi.fn(async () => {
    throw new Error('private-person-data');
  });
  await mounted.hostScope.bind(PERSON_PROFILE_CONTRACT, { read } as unknown as PersonProfileService);
  const api = apis.find(({ basePath }) => basePath === 'profile')!;
  const handler = api.start({} as PoApiContext);
  const response = await handler.fetch(new Request('http://po.test/person/u-0123456789ab'));
  expect(read).toHaveBeenCalledOnce();
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'Not found' });
  const [span] = spans.filter(({ name }) => name === 'po_profile.person.read');
  expect(Object.fromEntries(span!.attributes)).toEqual({ 'http.response.status_code': 404 });
  const status = span!.status;
  expect(status._tag === 'Ended' && Exit.isSuccess(status.exit) && status.exit.value === undefined).toBe(true);
});

describe('session environment runtime invalidation', () => {
  function createSyntheticSessionEnvironment(initial: ProfileEffectiveEnvironment) {
    let active = initial;
    const listeners = new Set<() => void>();
    const events: string[] = [];
    const unsubscribed = vi.fn();
    const currentImpl = vi.fn(async (_signal?: AbortSignal) => {
      events.push('current');
      return active;
    });
    const reader: ProfileSessionEnvironmentReader = {
      current: currentImpl,
      subscribe(listener) {
        events.push('subscribe');
        listeners.add(listener);
        return () => {
          unsubscribed();
          listeners.delete(listener);
        };
      },
    };
    return {
      reader,
      events,
      currentImpl,
      unsubscribed,
      listenerCount: () => listeners.size,
      set(next: ProfileEffectiveEnvironment) {
        active = next;
      },
      notify() {
        for (const listener of Array.from(listeners)) listener();
      },
    };
  }

  function createWorkerRoot() {
    const root = temporaryRoot();
    fs.mkdirSync(path.join(root, 'agents', 'worker'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'worker', 'profile.md'), '# Worker');
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'profiles.yaml'),
      JSON.stringify({
        profiles: {
          entries: {
            worker: {
              persona: 'agents/worker',
              integration: {
                provider: 'unsendbox',
                organizationId: 'org-a',
                mailboxId: 'mailbox-a',
                credentialRef: 'local-auth',
                secrets: {
                  TOKEN: {
                    credentialId: 'credential-a',
                    field: 'password',
                    purposes: ['browser'],
                    allowedOrigins: ['https://example.test'],
                  },
                },
              },
            },
          },
        },
      }),
    );
    return root;
  }

  it('subscribes before initial current(), ignores unrelated notifications, and handles A -> B -> A with late secret rejection', async () => {
    const root = createWorkerRoot();
    const mounted = await profileSetup(execution(root, 'worker'));
    const env = createSyntheticSessionEnvironment({ profile: { id: 'env-a' }, generation: 1 });
    const providerOwner = {
      owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
      contracts: [PROFILE_SESSION_ENVIRONMENT_CONTRACT],
    } as const;

    let resolvePendingSecret!: (value: string) => void;
    const disposedGenerations: number[] = [];
    const initializedGenerations: number[] = [];
    const attach = await mounted.runtime.attachProvider('unsendbox', async (_binding, context) => {
      initializedGenerations.push(context.generation);
      return {
        resolveSecret: async () =>
          new Promise<string>((resolve) => {
            resolvePendingSecret = resolve;
          }),
        dispose: async () => {
          disposedGenerations.push(context.generation);
        },
      };
    });

    await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => env.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    await vi.waitFor(() => expect(env.currentImpl).toHaveBeenCalledTimes(1));
    expect(env.events.slice(0, 2)).toEqual(['subscribe', 'current']);

    const initialGen = mounted.runtime.readSelection().generation;
    expect(mounted.runtime.readSelection().profileName).toBe('worker');

    // Unrelated catalog notification: same [profile.id, generation] must be ignored.
    env.notify();
    await vi.waitFor(() => expect(env.currentImpl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(mounted.runtime.readSelection().generation).toBe(initialGen);
    expect(disposedGenerations).toEqual([]);

    // Start an in-flight secret lookup on initial generation.
    const inFlightSecret = mounted.runtime.resolveSecret('TOKEN', { origin: 'https://example.test' });
    await vi.waitFor(() => expect(resolvePendingSecret).toBeTypeOf('function'));

    // Rapid A -> B -> A while B's current() is still in flight: rebuilds once for final [env-a, 3].
    let releaseReadB!: (value: ProfileEffectiveEnvironment) => void;
    env.currentImpl.mockImplementationOnce(
      () =>
        new Promise<ProfileEffectiveEnvironment>((resolve) => {
          releaseReadB = resolve;
        }),
    );
    env.set({ profile: { id: 'env-a' }, generation: 10 });
    env.notify();
    await vi.waitFor(() => expect(env.currentImpl).toHaveBeenCalledTimes(3));
    // Notify again for A/3 before B/2 resolves.
    env.notify();
    releaseReadB({ profile: { id: 'env-b' }, generation: 2 });

    await vi.waitFor(() => {
      expect(env.currentImpl).toHaveBeenCalledTimes(4);
      expect(mounted.runtime.readApplied?.()?.generation).toBeGreaterThan(initialGen);
    });

    // Late secret resolution from the retired generation must be rejected.
    resolvePendingSecret('stale-secret-value');
    await expect(inFlightSecret).rejects.toThrow();

    // Po profile identity stays unchanged and rebuild happened once for the latest generation.
    const afterGen = mounted.runtime.readSelection().generation;
    expect(mounted.runtime.readSelection().profileName).toBe('worker');
    expect(afterGen).toBe(initialGen + 1);
    expect(afterGen).not.toBe(10);
    expect(disposedGenerations).toEqual([initialGen]);
    expect(initializedGenerations).toEqual([initialGen, afterGen]);

    await attach();
    await mounted.dispose?.();
    expect(env.unsubscribed).toHaveBeenCalledTimes(1);
    expect(env.listenerCount()).toBe(0);
  });

  it('handles missed notification during initial current() read and provider withdrawal/replacement', async () => {
    const root = createWorkerRoot();
    const mounted = await profileSetup(execution(root, 'worker'));
    const firstEnv = createSyntheticSessionEnvironment({ profile: { id: 'env-a' }, generation: 1 });
    const providerOwner = {
      owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
      contracts: [PROFILE_SESSION_ENVIRONMENT_CONTRACT],
    } as const;

    let releaseInitial!: (value: ProfileEffectiveEnvironment) => void;
    firstEnv.currentImpl.mockImplementationOnce(
      () =>
        new Promise<ProfileEffectiveEnvironment>((resolve) => {
          releaseInitial = resolve;
        }),
    );

    const attach = await mounted.runtime.attachProvider('unsendbox', async () => ({
      resolveSecret: async () => 'fresh',
      dispose: async () => undefined,
    }));
    const initialGen = mounted.runtime.readSelection().generation;

    const firstBindingDispose = await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => firstEnv.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    await vi.waitFor(() => expect(firstEnv.currentImpl).toHaveBeenCalledTimes(1));
    // Notification fires before the initial current() read resolves.
    firstEnv.set({ profile: { id: 'env-b' }, generation: 2 });
    firstEnv.notify();
    releaseInitial({ profile: { id: 'env-a' }, generation: 1 });

    await vi.waitFor(() => {
      expect(firstEnv.currentImpl).toHaveBeenCalledTimes(2);
      expect(mounted.runtime.readApplied?.()?.generation).toBeGreaterThan(initialGen);
    });
    const afterMissedGen = mounted.runtime.readSelection().generation;
    expect(mounted.runtime.readSelection().profileName).toBe('worker');

    // Provider withdrawal synchronously invalidates the active runtime.
    await firstBindingDispose();
    expect(firstEnv.unsubscribed).toHaveBeenCalledTimes(1);
    expect(mounted.runtime.readSelection().signal.aborted).toBe(true);
    expect(mounted.runtime.readApplied?.()).toBeUndefined();

    // Replacement binding rebuilds for the replacement environment.
    const secondEnv = createSyntheticSessionEnvironment({ profile: { id: 'env-c' }, generation: 5 });
    await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => secondEnv.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    await vi.waitFor(() => {
      expect(secondEnv.currentImpl).toHaveBeenCalledTimes(1);
      expect(mounted.runtime.readApplied?.()?.generation).toBeGreaterThan(afterMissedGen);
    });
    expect(mounted.runtime.readSelection().profileName).toBe('worker');

    await attach();
    await mounted.dispose?.();
    expect(secondEnv.unsubscribed).toHaveBeenCalledTimes(1);
  });

  it('defers initial environment current() while selection is not ready and recovers once applied without warning', async () => {
    const root = createWorkerRoot();
    const notices: string[] = [];
    const mounted = await profileSetup(execution(root, 'worker'), undefined, {
      onNotice: (message) => notices.push(message),
    });
    const env = createSyntheticSessionEnvironment({ profile: { id: 'env-a' }, generation: 1 });
    env.currentImpl.mockImplementation(async () => {
      if (!mounted.inspectCapabilities().ready) {
        throw new Error('Selection transition in progress');
      }
      env.events.push('current');
      return { profile: { id: 'env-a' }, generation: 1 };
    });
    const providerOwner = {
      owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
      contracts: [PROFILE_SESSION_ENVIRONMENT_CONTRACT],
    } as const;

    const initialGen = mounted.runtime.readSelection().generation;
    mounted.inspectCapabilities.mockReturnValue({ revision: 1, ready: false, capabilities: [] });

    await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => env.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    await Promise.resolve();
    expect(env.events).toEqual(['subscribe']);
    expect(env.currentImpl).not.toHaveBeenCalled();
    expect(notices).toEqual([]);

    // Once selection is coherently applied, the deferred initial current() establishes baseline without redundant rebuild.
    mounted.inspectCapabilities.mockReturnValue({ revision: 2, ready: true, capabilities: [] });
    await mounted.selectProfile('worker');
    await vi.waitFor(() => expect(env.currentImpl).toHaveBeenCalledTimes(1));
    expect(env.events).toEqual(['subscribe', 'current']);
    expect(mounted.runtime.readSelection().generation).toBe(initialGen);
    expect(notices).toEqual([]);

    await mounted.dispose?.();
    expect(env.unsubscribed).toHaveBeenCalledTimes(1);
    expect(env.listenerCount()).toBe(0);
  });

  it('rebuilds once ready when a notification arrives while selection is blocked before initial commit', async () => {
    const root = createWorkerRoot();
    const notices: string[] = [];
    const mounted = await profileSetup(execution(root, 'worker'), undefined, {
      onNotice: (message) => notices.push(message),
    });
    const env = createSyntheticSessionEnvironment({ profile: { id: 'env-a' }, generation: 1 });
    const providerOwner = {
      owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
      contracts: [PROFILE_SESSION_ENVIRONMENT_CONTRACT],
    } as const;

    const attach = await mounted.runtime.attachProvider('unsendbox', async () => ({
      resolveSecret: async () => 'fresh',
      dispose: async () => undefined,
    }));
    const initialGen = mounted.runtime.readSelection().generation;
    mounted.inspectCapabilities.mockReturnValue({ revision: 1, ready: false, capabilities: [] });

    await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => env.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    // Notification arrives while dispatch is still blocked.
    env.set({ profile: { id: 'env-b' }, generation: 2 });
    env.notify();
    await Promise.resolve();
    expect(env.currentImpl).not.toHaveBeenCalled();
    expect(notices).toEqual([]);

    mounted.inspectCapabilities.mockReturnValue({ revision: 2, ready: true, capabilities: [] });
    await mounted.selectProfile('worker');
    await vi.waitFor(() => {
      expect(env.currentImpl).toHaveBeenCalledTimes(1);
      expect(mounted.runtime.readApplied?.()?.generation).toBeGreaterThan(initialGen);
    });
    expect(notices).toEqual([]);

    await attach();
    await mounted.dispose?.();
    expect(env.unsubscribed).toHaveBeenCalledTimes(1);
  });

  it('handles provider withdrawal and replacement while blocked, and recovers from mid-flight dispatch-blocked errors', async () => {
    const root = createWorkerRoot();
    const notices: string[] = [];
    const mounted = await profileSetup(execution(root, 'worker'), undefined, {
      onNotice: (message) => notices.push(message),
    });
    const firstEnv = createSyntheticSessionEnvironment({ profile: { id: 'env-a' }, generation: 1 });
    const secondEnv = createSyntheticSessionEnvironment({ profile: { id: 'env-b' }, generation: 2 });
    const providerOwner = {
      owner: { kind: 'package', packageName: '@agimon-ai/po-environment', origin: 'po' },
      contracts: [PROFILE_SESSION_ENVIRONMENT_CONTRACT],
    } as const;

    const attach = await mounted.runtime.attachProvider('unsendbox', async () => ({
      resolveSecret: async () => 'fresh',
      dispose: async () => undefined,
    }));
    const initialGen = mounted.runtime.readSelection().generation;

    // Bind while unready, withdraw while unready, replace while unready.
    mounted.inspectCapabilities.mockReturnValue({ revision: 1, ready: false, capabilities: [] });
    const disposeFirst = await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => firstEnv.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    await disposeFirst();
    expect(firstEnv.unsubscribed).toHaveBeenCalledTimes(1);
    expect(firstEnv.currentImpl).not.toHaveBeenCalled();

    await mounted.context.bind(
      PROFILE_SESSION_ENVIRONMENT_CONTRACT,
      { forCaller: () => secondEnv.reader } as unknown as ProfileSessionEnvironmentReader,
      providerOwner,
    );
    expect(secondEnv.currentImpl).not.toHaveBeenCalled();

    mounted.inspectCapabilities.mockReturnValue({ revision: 2, ready: true, capabilities: [] });
    await mounted.selectProfile('worker');
    await vi.waitFor(() => {
      expect(secondEnv.currentImpl).toHaveBeenCalledTimes(1);
      expect(mounted.runtime.readApplied?.()?.generation).toBeGreaterThan(initialGen);
    });
    expect(notices).toEqual([]);

    // Mid-flight rejection when selection becomes unready during current() defers cleanly and recovers on next selection apply.
    const afterReplaceGen = mounted.runtime.readSelection().generation;
    secondEnv.currentImpl.mockImplementationOnce(async () => {
      mounted.inspectCapabilities.mockReturnValue({ revision: 3, ready: false, capabilities: [] });
      throw new Error('Selection transition in progress');
    });
    secondEnv.set({ profile: { id: 'env-c' }, generation: 3 });
    secondEnv.notify();
    await vi.waitFor(() => {
      expect(secondEnv.currentImpl).toHaveBeenCalledTimes(2);
    });
    // Let the rejection handler observe ready: false and defer before ready becomes true again.
    await Promise.resolve();
    expect(notices).toEqual([]);

    // Once ready again, selection apply flushes the deferred refresh and advances the applied generation.
    mounted.inspectCapabilities.mockReturnValue({ revision: 4, ready: true, capabilities: [] });
    await mounted.selectProfile('worker');
    await vi.waitFor(() => {
      expect(secondEnv.currentImpl).toHaveBeenCalledTimes(3);
      expect(mounted.runtime.readApplied?.()?.generation).toBeGreaterThan(afterReplaceGen);
    });
    expect(notices).toEqual([]);

    await attach();
    await mounted.dispose?.();
    expect(secondEnv.unsubscribed).toHaveBeenCalledTimes(1);
  });
});
