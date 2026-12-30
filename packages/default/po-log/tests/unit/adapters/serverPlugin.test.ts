import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessActivity,
  type PoHeadlessHook,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin as logServerPlugin } from '../../../generated/server';
import { api } from '../../../src/services/hubApi';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

function hostContext(scope: PoServerHostService['scope']) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const host: PoServerHostService = {
    scope,
    context: { scope } as PoServerHostService['context'],
    registerApi(candidate) {
      registered.push(candidate);
      // A scope's host wrapper and the plugin lifecycle both dispose a registration, which is idempotent.
      let live = true;
      return {
        mounted: true,
        dispose: () => {
          if (!live) return;
          live = false;
          state.disposed += 1;
        },
      };
    },
    registerMethod() {
      return { mounted: true, dispose() {} };
    },
    registerChannel() {
      return { mounted: true, dispose: () => undefined };
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  };
  return { host, registered, state };
}

describe('logServerPlugin', () => {
  it('declares no level dependencies beyond the implicit host and scope grants', () => {
    // The session root lists the headless host plus the implicit grants; the host level has no root.
    expect(logServerPlugin.injects.host).toBeUndefined();
    expect(logServerPlugin.injects.session?.map((tag) => tag.key)).toContain('po/server-scope');
  });

  it('registers the exact API on the hub scope', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([logServerPlugin])).toEqual([logServerPlugin.name]);
    expect(harness.registered).toHaveLength(1);
    // Built per scope so it can resolve a host-bound metrics store, so it matches by what it mounts, not identity.
    expect(harness.registered[0]?.basePath).toBe(api.basePath);
    expect(typeof harness.registered[0]?.start).toBe('function');
    await scope.dispose();
  });

  it('unregisters the API when disposed', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([logServerPlugin])).toEqual([logServerPlugin.name]);
    await scope.dispose();
    expect(harness.state.disposed).toBe(1);
  });

  it('records the mounted session start via borrowed telemetry without flushing the host', async () => {
    const logs = vi.fn();
    const flush = vi.fn(async () => {});
    const telemetry = {
      tracer: Tracer.nativeTracer,
      logger: Logger.make(({ message }) => logs(message)),
      endpointSource: 'none' as const,
      flush,
    };
    const harness = hostContext('session');
    const scope = await PoServerScope.open('session');
    await scope.serve({ host: harness.host, platform: { ...createNodePlatform(), telemetry } });
    const hooks: PoHeadlessHook[] = [];
    const activities: PoHeadlessActivity[] = [];
    const registration = () => ({ dispose() {} });
    const execution = { sessionId: 'log-session', cwd: '/private-path', environment: {} };
    const agent = new Proxy(
      {
        context: execution,
        registerActivity(activity: PoHeadlessActivity) {
          activities.push(activity);
          return registration();
        },
        registerHook(hook: PoHeadlessHook) {
          hooks.push(hook);
          return registration();
        },
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : registration) },
    );
    try {
      await scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
      expect(await scope.install([logServerPlugin])).toEqual([logServerPlugin.name]);
      expect(hooks.some((hook) => hook.event === 'provider_request_observed')).toBe(true);
      const start = hooks.find((hook) => hook.event === 'session_start')!;
      const stop = await activities
        .find((activity) => activity.name === logServerPlugin.name)!
        .start(agent.context as never);
      await start.handle({} as never, agent.context as never);
      await vi.waitFor(() => expect(logs).toHaveBeenCalledWith(['po.session.started']));
      expect(JSON.stringify(logs.mock.calls)).not.toContain('private-path');
      await stop?.();
    } finally {
      await scope.dispose();
    }
    expect(flush).not.toHaveBeenCalled();
  });

  it('cascades the API into the session scope', async () => {
    const harness = hostContext('session');
    // Installed directly on a session scope, a tree of one as hub-less hosts open it.
    const scope = await PoServerScope.open('session');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    try {
      // The session root waits for a headless host. The stub carries the context the root reads, and every
      // other register* call (tools, hooks) returns a no-op registration. A session agent mounts the API as an
      // activity, so the stub keeps activities and the test starts them as the session would.
      const registration = () => ({ dispose() {} });
      const activities: { start: () => unknown }[] = [];
      const agent = new Proxy(
        {
          context: { sessionId: 'log-session', cwd: '/repo', environment: {} },
          assertActive: () => {},
          registerActivity: (activity: { start: () => unknown }) => {
            activities.push(activity);
            return registration();
          },
        },
        { get: (target, key) => (key in target ? Reflect.get(target, key) : registration) },
      );
      await scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
      expect(await scope.install([logServerPlugin])).toEqual([logServerPlugin.name]);
      expect(harness.registered).toEqual([]);
      for (const activity of activities.filter(
        (candidate) => 'name' in candidate && candidate.name === `api:${api.basePath}`,
      ))
        await activity.start();
      expect(harness.registered.map((candidate) => candidate.basePath)).toEqual([api.basePath]);
    } finally {
      await scope.dispose();
    }
  });
});
