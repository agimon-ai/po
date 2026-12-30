import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

const spans: Tracer.Span[] = [];
const flush = vi.fn(async () => undefined);
const telemetry = {
  tracer: Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  }),
  logger: Logger.make(() => undefined),
  endpointSource: 'none' as const,
  flush,
};

/** A session scope, a tree of one as hub-less hosts open it, with fake hosts that record every registration. */
async function fixture() {
  const scope = await PoServerScope.open('session');
  const resources: PoHeadlessResource[] = [];
  const dispose = vi.fn();
  const count = { registered: 0 };
  // API, channel and method features register through the server host; tools, hooks and the rest through the agent host.
  const registration = () => (count.registered++, { mounted: true, dispose });
  const host = {
    scope: 'session',
    context: { scope: 'session', cwd: '/repo', onNotice: vi.fn() },
    registerApi: registration,
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const platform = createNodePlatform();
  const read = vi.fn(platform.packageResource.read);
  await scope.serve({
    host,
    platform: { ...platform, telemetry, packageResource: { ...platform.packageResource, read } },
  });
  await scope.bind(PoHeadlessHost, {
    context: { sessionId: 'session', environment: {} },
    registerCommand: registration,
    registerResource: (resource: PoHeadlessResource) => (resources.push(resource), registration()),
    registerTool: registration,
    registerToolRestriction: registration,
    registerHook: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService);
  return { scope, resources, dispose, count, read };
}

it('composes the routed contributions and releases every registration once', async () => {
  const { scope, resources, dispose, count, read } = await fixture();
  try {
    expect(await scope.install([serverPlugin])).toEqual([serverPlugin.name]);
    const execution = { cwd: '/repo' } as unknown as PoHeadlessExecutionContext;
    const guide = resources.find((resource) => resource.name === 'help-how-to-lang');
    expect(guide).toMatchObject({
      kind: 'skill',
      path: expect.stringContaining('src/prompts/help-how-to-lang/SKILL.md'),
    });
    expect(await guide!.read!(execution)).toContain('@agimon-ai/po-lang');
    const operation = spans.findLast((span) => span.name === 'po_lang.read_help');
    expect(operation?.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
    expect([...operation!.attributes]).toEqual([]);
    expect(flush).not.toHaveBeenCalled();
    const failure = new Error('Guide unavailable');
    const cause = { reason: 'fixture rejection' };
    read.mockRejectedValueOnce(failure).mockRejectedValueOnce(cause);
    await expect(guide!.read!(execution)).rejects.toBe(failure);
    await expect(guide!.read!(execution)).rejects.toMatchObject({ message: 'Language guide read failed.', cause });
    // A second uninstall finds nothing to release, so no registration is disposed twice.
    await scope.uninstall([serverPlugin.name]);
    expect(() => guide!.read!(execution)).toThrow(
      expect.objectContaining({ name: 'PoProtocolError', code: 'reloading' }),
    );
    await scope.uninstall([serverPlugin.name]);
    expect(dispose).toHaveBeenCalledTimes(count.registered);
  } finally {
    await scope.dispose();
  }
});
