import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT } from '@agimon-ai/po-core/childSession';
import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { createEditPresence, PO_EDIT_PRESENCE_CONTRACT } from '@agimon-ai/po-core/packageApi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PoServerScope,
  type PoServerHostService,
  type PoServerScopeHost,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin as fileEditsServerPlugin } from '../../../generated/server';
import { PO_FILE_EDIT_CHANGES_CONTRACT } from '../../../src/schemas/fileEditChanges';
import { filesChannelType } from '../../../src/types/webFiles';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

type MountedChannel = Parameters<PoServerHostService['registerChannel']>[0];

function hostContext(
  scope: PoServerHostService['scope'],
  sessionContext: Partial<PoServerHostService['context']> = {},
) {
  const registered: MountedApi[] = [];
  const channels: MountedChannel[] = [];
  const state = { disposed: 0 };
  // A scope's host wrapper and the plugin lifecycle both dispose a registration, which is idempotent.
  const registration = () => {
    let live = true;
    return {
      mounted: true,
      dispose: () => {
        if (!live) return;
        live = false;
        state.disposed += 1;
      },
    };
  };
  const host: PoServerHostService = {
    scope,
    context: { locality: 'local', ...sessionContext } as PoServerHostService['context'],
    registerApi(candidate) {
      registered.push(candidate);
      return registration();
    },
    registerMethod() {
      return { mounted: true, dispose() {} };
    },
    registerChannel(candidate) {
      channels.push(candidate);
      return registration();
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => channels.map((candidate) => candidate.frameType),
  };
  return { host, registered, channels, state, mountedApis: () => host.mounted() };
}

/** Host, workspace and session scopes; the session serves the fake host and the Node platform's po/fs. */
async function openTree(
  harness: ReturnType<typeof hostContext>,
  telemetry?: PoServerScopeHost['platform']['telemetry'],
) {
  const host = await PoServerScope.open('host');
  const workspace = await PoServerScope.open('workspace', host);
  const scope = await PoServerScope.open('session', workspace);
  await scope.serve({ host: harness.host, platform: { ...createNodePlatform(), telemetry } });
  const dispose = async () => {
    await scope.dispose();
    await workspace.dispose();
    await host.dispose();
  };
  return { workspace, scope, dispose };
}

/** An agent host that starts API activities on registration, as a running session starts them. */
function agentHost(): PoHeadlessHostService {
  const registration = () => ({ dispose() {} });
  const registerActivity = (activity: PoHeadlessActivity) => {
    // The file-edits tracking activity needs a real cwd; only the API mount matters here.
    if (!activity.name.startsWith('api:')) return registration();
    const stop = Promise.resolve(activity.start(agent.context as unknown as PoHeadlessExecutionContext));
    return { dispose: () => void stop.then((cleanup) => cleanup?.()) };
  };
  const agent = {
    context: { sessionId: 'session-1', cwd: '/repo', environment: {} },
    assertActive: () => {},
    forOwner: () => agent,
    registerHook: registration,
    registerActivity,
    registerTool: registration,
    registerCommand: registration,
    registerResource: registration,
    registerToolRestriction: registration,
  } as unknown as PoHeadlessHostService;
  return agent;
}

function sessionWithEvents(environment: Record<string, string> = {}) {
  return hostContext('session', {
    environment,
    onNotice: vi.fn(),
    directEvents: { publish: vi.fn() } as unknown as PoServerHostService['context']['directEvents'],
  });
}

describe('fileEditsServerPlugin', () => {
  it('declares PO_FS_CONTRACT on its session root and keeps presence optional', () => {
    // The file system is injected by the session root; the presence ledger is followed at use time.
    expect(fileEditsServerPlugin.session?.roots).toHaveLength(1);
    expect(fileEditsServerPlugin.session?.roots[0]?.inject).toEqual([PO_FS_CONTRACT, PO_HOST_CRYPTO_CONTRACT]);
  });

  it('mounts the file-edits API and channel in session scope', async () => {
    const harness = hostContext('session');
    const { scope, dispose } = await openTree(harness);
    try {
      expect(await scope.install([fileEditsServerPlugin])).toEqual([fileEditsServerPlugin.name]);
      // This assertion used to read `toEqual([])`, and it was correct: the API
      // was declared, contracted and unit-tested, and mounted nowhere.
      expect(harness.mountedApis()).toEqual(['file-edits']);
      expect(harness.channels).toHaveLength(1);
      expect(harness.channels[0]?.frameType).toBe(filesChannelType);
      // Without an agent there is no change feed to publish.
      expect(scope.service().resolve(PO_FILE_EDIT_CHANGES_CONTRACT)).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it('publishes the mounted timeline before emitting a fixed startup event', async () => {
    const logs = vi.fn();
    const flush = vi.fn(async () => {});
    const telemetry = {
      tracer: Tracer.nativeTracer,
      logger: Logger.make(({ message }) => logs(message)),
      endpointSource: 'none' as const,
      flush,
    };
    const home = mkdtempSync(join(tmpdir(), 'po-file-edit-session-'));
    const harness = sessionWithEvents({ HOME: home });
    const { scope, dispose } = await openTree(harness, telemetry);
    const activities: PoHeadlessActivity[] = [];
    const agent = agentHost();
    const register = agent.registerActivity;
    agent.registerActivity = (activity) => {
      if (activity.name === 'file-edits') activities.push(activity);
      return register(activity);
    };
    await scope.bind(PoHeadlessHost, agent);
    try {
      expect(await scope.install([fileEditsServerPlugin])).toEqual([fileEditsServerPlugin.name]);
      const execution = {
        ...agent.context,
        cwd: process.cwd(),
        client: { setStatus: vi.fn() },
      } as unknown as PoHeadlessExecutionContext;
      const stop = await activities[0]!.start(execution);
      expect(harness.host.context.directEvents?.publish).toHaveBeenCalledWith(filesChannelType, 'session-1', {
        items: [],
      });
      expect(logs).toHaveBeenCalledExactlyOnceWith(['po_file_edit.timeline_started']);
      await stop?.();
    } finally {
      await dispose();
      rmSync(home, { recursive: true, force: true });
    }
    expect(flush).not.toHaveBeenCalled();
  });

  it('mounts the API with edit presence, publishes changes, and disposes its child hooks', async () => {
    const harness = sessionWithEvents();
    const { workspace, scope, dispose } = await openTree(harness);
    const presence = createEditPresence();
    const forget = vi.spyOn(presence, 'forget');
    await workspace.bind(PO_EDIT_PRESENCE_CONTRACT, presence);
    const disposeHooks = vi.fn();
    const register = vi.fn(() => ({ dispose: disposeHooks }));
    await scope.bind(PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT, { register, list: () => [] });
    await scope.bind(PoHeadlessHost, agentHost());
    try {
      await scope.install([fileEditsServerPlugin]);
      expect(harness.mountedApis()).toEqual(['file-edits']);
      expect(register).toHaveBeenCalledOnce();
      expect(scope.service().resolve(PO_FILE_EDIT_CHANGES_CONTRACT)?.sessionId).toBe('session-1');
      await scope.uninstall([fileEditsServerPlugin.name]);
      expect(disposeHooks).toHaveBeenCalledOnce();
      await scope.uninstall([fileEditsServerPlugin.name]);
      expect(disposeHooks).toHaveBeenCalledOnce();
      expect(forget).toHaveBeenCalledExactlyOnceWith('session:session-1');
      expect(scope.service().resolve(PO_FILE_EDIT_CHANGES_CONTRACT)).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it('keeps the root mounted as optional presence appears, is replaced, and disappears', async () => {
    const harness = sessionWithEvents();
    const { workspace, scope, dispose } = await openTree(harness);
    const disposeHooks = vi.fn();
    const register = vi.fn(() => ({ dispose: disposeHooks }));
    await scope.bind(PO_CHILD_SESSION_HOOK_REGISTRY_CONTRACT, { register, list: () => [] });
    await scope.bind(PoHeadlessHost, agentHost());
    const first = createEditPresence();
    const second = createEditPresence();
    const forgetFirst = vi.spyOn(first, 'forget');
    const forgetSecond = vi.spyOn(second, 'forget');
    try {
      await scope.install([fileEditsServerPlugin]);
      expect(register).not.toHaveBeenCalled();
      expect(harness.mountedApis()).toEqual(['file-edits']);
      const releaseFirst = await workspace.bind(PO_EDIT_PRESENCE_CONTRACT, first);
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
      await releaseFirst();
      await vi.waitFor(() => expect(forgetFirst).toHaveBeenCalledExactlyOnceWith('session:session-1'));
      expect(disposeHooks).toHaveBeenCalledTimes(1);
      const releaseSecond = await workspace.bind(PO_EDIT_PRESENCE_CONTRACT, second);
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
      await releaseSecond();
      await vi.waitFor(() => expect(forgetSecond).toHaveBeenCalledExactlyOnceWith('session:session-1'));
      expect(disposeHooks).toHaveBeenCalledTimes(2);
      expect(harness.registered).toHaveLength(1);
      await scope.uninstall([fileEditsServerPlugin.name]);
      await scope.uninstall([fileEditsServerPlugin.name]);
      expect(forgetFirst).toHaveBeenCalledTimes(1);
      expect(forgetSecond).toHaveBeenCalledTimes(1);
      expect(disposeHooks).toHaveBeenCalledTimes(2);
    } finally {
      await dispose();
    }
  });

  it('registers the file-edits channel in hub scope, but mounts no session API there', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([fileEditsServerPlugin])).toEqual([fileEditsServerPlugin.name]);
    expect(harness.mountedApis()).toEqual([]);
    expect(harness.channels).toHaveLength(1);
    expect(harness.channels[0]?.frameType).toBe(filesChannelType);
    await scope.dispose();
  });

  it('unregisters the API and channel on disposal', async () => {
    const session = hostContext('session');
    const tree = await openTree(session);
    try {
      await tree.scope.install([fileEditsServerPlugin]);
      await tree.scope.uninstall([fileEditsServerPlugin.name]);
      // Two now: the channel, and the API this package spent its life not mounting.
      expect(session.state.disposed).toBe(2);
    } finally {
      await tree.dispose();
    }

    const hub = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: hub.host, platform: createNodePlatform() });
    expect(await scope.install([fileEditsServerPlugin])).toEqual([fileEditsServerPlugin.name]);
    await scope.dispose();
    expect(hub.state.disposed).toBe(1);
  });
});
