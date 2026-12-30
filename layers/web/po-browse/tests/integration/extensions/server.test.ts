import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
// @scaffold-generated
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { fakeBrowseRuntime } from '../../fixtures/fakeBrowseRuntime';

vi.mock('@agimon-ai/po-browse-tool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-browse-tool')>()),
  createBrowseRuntime: () => {
    const { runtime } = fakeBrowseRuntime();
    runtime.browserService.getBrowserByProfile = () => {
      throw new Error('cannot read private profile');
    };
    return runtime;
  },
}));

const SESSION_SCOPE = 'session' as const;
const WORKING_DIRECTORY = '/repo';

it('composes native contributions without a slash command', async () => {
  // A tree of one, as hub-less hosts open the session scope.
  const scope = await PoServerScope.open(SESSION_SCOPE);
  const commands: PoHeadlessCommand[] = [];
  const disposeResource = vi.fn();
  const registerResource = vi.fn((_resource: PoHeadlessResource) => ({ dispose: disposeResource }));
  const registerChannel = vi.fn(() => ({ dispose: vi.fn() }));
  const registerMethod = vi.fn<PoServerHostService['registerMethod']>(() => ({ mounted: true, dispose: vi.fn() }));
  const span = vi.fn(Tracer.nativeTracer.span.bind(Tracer.nativeTracer));
  const flush = vi.fn(async () => undefined);
  const host = {
    scope: SESSION_SCOPE,
    context: { scope: SESSION_SCOPE, sessionId: 's1', cwd: WORKING_DIRECTORY, onNotice: vi.fn() },
    registerApi: vi.fn(() => ({ mounted: true, dispose: vi.fn() })),
    registerChannel,
    registerMethod,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  await scope.serve({
    host,
    platform: {
      ...createNodePlatform(),
      telemetry: {
        tracer: Tracer.make({ span }),
        logger: Logger.make(() => undefined),
        endpointSource: 'none',
        flush,
      },
    },
  });
  await scope.bind(PoHeadlessHost, {
    registerCommand(command: PoHeadlessCommand) {
      commands.push(command);
      return { dispose: vi.fn() };
    },
    registerResource,
    registerHook: () => ({ dispose: vi.fn() }),
    registerTool: () => ({ dispose: vi.fn() }),
    registerToolRestriction: () => ({ dispose: vi.fn() }),
    registerActivity: () => ({ dispose: vi.fn() }),
  } as unknown as PoHeadlessHostService);
  await scope.install([serverPlugin]);
  try {
    // People use the Browsers tab and agents the browser API, so no slash command is registered.
    expect(commands).toEqual([]);
    expect(registerChannel).toHaveBeenCalledWith(
      expect.objectContaining({ frameType: 'browse_activity' }),
      '@agimon-ai/po-browse',
    );
    expect(registerMethod.mock.calls.map(([method]) => `${method.service}.${method.method}`).sort()).toEqual([
      'browse.close',
      'browse.frame',
      'browse.interact',
      'browse.relaunch',
      'browse.sleep',
      'browse.snapshot',
    ]);
    const [, relaunch] = registerMethod.mock.calls.find(([method]) => method.method === 'relaunch')!;
    const call = () => relaunch({ profileName: 'private-profile', headless: true, urls: [] }, {} as never);
    const refused = { ok: false, message: 'Po could not reopen this browser.' };
    expect(await call()).toEqual(refused);
    await vi.waitFor(() => expect(span).toHaveBeenCalledOnce());
    const recorded = span.mock.results[0]!.value as Tracer.Span;
    expect(recorded.name).toBe('po_browse.identity_control');
    expect(Object.fromEntries(recorded.attributes)).toEqual({ 'browse.operation': 'relaunch', 'browse.ok': false });
    span.mockImplementationOnce(() => {
      throw new Error('tracer unavailable');
    });
    expect(await call()).toEqual(refused);
    await vi.waitFor(() => expect(span).toHaveBeenCalledTimes(2));
    const execution = { cwd: WORKING_DIRECTORY, client: { notify: vi.fn() } } as unknown as PoHeadlessExecutionContext;
    // Surfaces build concurrently, so resources are found by name rather than registration order.
    const resource = (name: string) => registerResource.mock.calls.find(([entry]) => entry.name === name)![0];
    const skill = resource('codemode-how-to-browse');
    expect(await skill.read!(execution)).toContain('name: codemode-how-to-browse');
    expect(registerResource).toHaveBeenCalledTimes(2);
    expect(registerResource).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'codemode-how-to-browse',
        kind: 'skill',
        path: expect.stringContaining('src/prompts/codemode-how-to-browse/SKILL.md'),
      }),
    );
    // The skill is the only browse guidance an agent gets; gating it behind Help hides it.
    expect(skill.when).toBeUndefined();
    // Profile cleanup deletes saved sign-ins, so its guide stays behind Help.
    const cleanup = resource('help-how-to-browse-profiles');
    expect(cleanup.name).toBe('help-how-to-browse-profiles');
    expect(cleanup.when).toBe(PO_HELP_WHEN);
    expect(await cleanup.read!(execution)).toContain('name: help-how-to-browse-profiles');
  } finally {
    await scope.uninstall([serverPlugin.name]);
    await scope.uninstall([serverPlugin.name]);
    await scope.dispose();
  }
  expect(disposeResource).toHaveBeenCalledTimes(2);
  expect(flush).not.toHaveBeenCalled();
});
