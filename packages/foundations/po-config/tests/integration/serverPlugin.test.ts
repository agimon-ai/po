import type {
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { createPoServerHost, PO_FS_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import {
  PO_HOST_CONFIG_CONTRACT,
  PO_WORKSPACE_CONFIG_CONTRACT,
  PO_REVIEW_CONFIG_CONTRACT,
} from '../../src/schemas/configContract';

describe('config server resources', () => {
  it('declares its host and scope dependencies and publishes selection and authoring resources', async () => {
    const resources: PoHeadlessResource[] = [];
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const headlessHost = {
      context: {
        cwd: '/missing',
        sessionId: 'config-resource-test',
        environment: {},
        client: { notify: vi.fn() },
        session: { entries: async () => [], appendCustomEntry: vi.fn() },
      },
      forOwner() {
        return headlessHost;
      },
      registerActivity: (activity: { start: () => unknown }) => {
        const stop = activity.start();
        return { dispose: () => (typeof stop === 'function' ? stop() : undefined) };
      },
      registerResource: (resource: PoHeadlessResource) => {
        resources.push(resource);
        const dispose = vi.fn();
        disposers.push(dispose);
        return { dispose };
      },
    } as unknown as PoHeadlessHostService;
    const host = await PoServerScope.open('host');
    await host.serve({
      host: createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice: vi.fn() } }),
      platform: createNodePlatform(),
    });
    const scope = await PoServerScope.open('session', host);
    await scope.bind(PoHeadlessHost, headlessHost);

    expect(serverPlugin.session?.roots.flatMap((root) => root.inject.map((tag) => tag.po.id))).toEqual([
      PoHeadlessHost.key,
      PO_FS_CONTRACT.name,
      'po/config-engine',
    ]);
    await scope.install([serverPlugin]);
    const execution = {
      selection: {
        preset: 'development',
        activeLayers: ['tools'],
        domains: ['typescript'],
        profile: 'focused',
        modes: [],
      },
    } as unknown as PoHeadlessExecutionContext;

    // The selection is not restated to the model as raw JSON.
    expect(resources.some(({ name }) => name === 'po/config')).toBe(false);
    const authoring = resources.find(({ name }) => name === 'help-how-to-config');
    if (!authoring) throw new Error('Config resources were not registered');
    expect(await authoring.read(execution)).toContain('po');
    const review = scope.resolve(PO_REVIEW_CONFIG_CONTRACT);
    expect(await review?.resolve({ directory: '/missing' })).toMatchObject({
      candidates: [],
      identity: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await host.dispose();
    expect(scope.resolve(PO_REVIEW_CONFIG_CONTRACT)).toBeUndefined();
    await expect(review?.resolve({ directory: '/missing' })).rejects.toMatchObject({ name: 'AbortError' });
    expect(disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });
});

it('keeps a mounted settings validation response and traces only a fixed outcome', async () => {
  const native = Effect.runSync(Effect.tracer);
  const spans: Tracer.Span[] = [];
  const flush = vi.fn(async () => undefined);
  const host = createPoServerHost({
    scope: 'host',
    context: { scope: 'host', homeDirectory: '/tmp/po-test-home', onNotice: vi.fn() },
  });
  const scope = await PoServerScope.open('host');
  try {
    await scope.serve({
      host,
      platform: {
        ...createNodePlatform(),
        telemetry: {
          tracer: Tracer.make({
            span: (options) => {
              const span = native.span(options);
              spans.push(span);
              return span;
            },
          }),
          logger: Logger.make(() => undefined),
          endpointSource: 'none',
          flush,
        },
      },
    });
    await scope.install([serverPlugin]);
    const handler = host.handlerFor('settings')!;
    const request = new Request('http://localhost/?keyPath=private-config-sentinel');
    const urlRead = vi.spyOn(request, 'url', 'get');
    const response = await handler.fetch(request);
    expect(urlRead).toHaveBeenCalledOnce();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid keyPath query parameter.' });
    await scope.uninstall([serverPlugin.name]);
    const settingsSpans = spans.filter((span) => span.name === 'po_config.settings');
    expect(settingsSpans).toHaveLength(1);
    expect([...settingsSpans[0]!.attributes]).toEqual([['config.outcome', 'failure']]);
    expect(settingsSpans[0]!.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
    expect(flush).not.toHaveBeenCalled();
  } finally {
    await scope.dispose();
    host.dispose();
  }
});

it('publishes saved settings only at their admitted levels and revokes them with the provider', async () => {
  const host = await PoServerScope.open('host');
  const workspace = await PoServerScope.open('workspace', host);
  const session = await PoServerScope.open('session', workspace);
  const platform = createNodePlatform();
  const machine = createPoServerHost({
    scope: 'host',
    context: { scope: 'host', homeDirectory: '/owner', environment: { PO_HOME: '/owner/custom' }, onNotice: vi.fn() },
  });
  const project = createPoServerHost({
    scope: 'workspace',
    context: { scope: 'workspace', homeDirectory: '/owner', workspaceRoot: '/project', onNotice: vi.fn() },
  });
  try {
    await host.serve({ host: machine, platform });
    await workspace.serve({ host: project, platform });
    await host.install([serverPlugin]);
    await workspace.install([serverPlugin]);
    expect(() => host.resolve(PO_WORKSPACE_CONFIG_CONTRACT)).toThrow(/cannot see/);
    expect(session.resolve(PO_HOST_CONFIG_CONTRACT)?.path).toBe('/owner/custom/config.yaml');
    expect(session.resolve(PO_WORKSPACE_CONFIG_CONTRACT)?.path).toBe('/project/.po/config.yaml');
    await workspace.uninstall([serverPlugin.name]);
    expect(session.resolve(PO_WORKSPACE_CONFIG_CONTRACT)).toBeUndefined();
    expect(session.resolve(PO_HOST_CONFIG_CONTRACT)).toBeDefined();
    await workspace.install([serverPlugin]);
    expect(session.resolve(PO_WORKSPACE_CONFIG_CONTRACT)?.path).toBe('/project/.po/config.yaml');
  } finally {
    await host.dispose();
    project.dispose();
    machine.dispose();
  }
});
