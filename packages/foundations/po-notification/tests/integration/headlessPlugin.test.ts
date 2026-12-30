import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessResource,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Exit, Logger, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';

describe('notification headless command', () => {
  it('trims and forwards a non-empty notification body', async () => {
    let command: PoHeadlessCommand | undefined;
    const dispose = vi.fn();
    const resources: PoHeadlessResource[] = [];
    const host = {
      registerCommand: (registered: PoHeadlessCommand) => {
        command = registered;
        return { dispose };
      },
      registerResource: (resource: PoHeadlessResource) => {
        resources.push(resource);
        return { dispose: () => {} };
      },
      registerHook: () => ({ dispose: () => {} }),
    } as unknown as PoHeadlessHostService;
    // A tree of one, as hub-less hosts open the session scope.
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const scope = await PoServerScope.open('session');
    // Serving binds the platform filesystem the session root waits for, as real hosts do.
    await scope.serve({
      host: { scope: 'session', context: { scope: 'session' } } as unknown as PoServerHostService,
      platform: {
        ...createNodePlatform(),
        telemetry: { tracer, logger: Logger.make(() => undefined), endpointSource: 'none', flush: async () => {} },
      },
    });
    await scope.bind(PoHeadlessHost, host);
    expect(await scope.install([serverPlugin])).toEqual([serverPlugin.name]);
    if (!command) throw new Error('Notification command was not registered');
    const notify = vi.fn();
    const execution = { client: { notify } } as unknown as PoHeadlessExecutionContext;

    const guide = resources.find((resource) => resource.name === 'help-how-to-notification');
    expect(guide).toMatchObject({
      kind: 'skill',
      when: PO_HELP_WHEN,
      relations: expect.arrayContaining([
        { kind: 'references', skill: 'help-how-to-config' },
        { kind: 'references', skill: 'codemode-how-to-notification-settings' },
      ]),
    });
    expect(resources.find((resource) => resource.name === 'codemode-how-to-notification-settings')).toMatchObject({
      pinned: true,
      when: PO_HELP_WHEN,
    });
    const text = await guide!.read!(execution);
    for (const key of ['idleCheckModel', 'idleCheckThinking', 'idleCheckDelaySeconds', 'notificationSettings.read()'])
      expect(text).toContain(key);

    await command.execute('  Build complete  ', execution);
    expect(notify).toHaveBeenCalledWith({ body: 'Build complete', level: 'info' });

    notify.mockClear();
    await command.execute('   ', execution);
    expect(notify).not.toHaveBeenCalled();
    const failure = new Error('private transport detail');
    notify.mockRejectedValueOnce(failure);
    await expect(command.execute('private body', execution)).rejects.toBe(failure);
    expect(spans.map((span) => span.name)).toEqual(['po_notification.notify', 'po_notification.notify']);
    expect(spans.map((span) => [...span.attributes])).toEqual([[['outcome', 'success']], [['outcome', 'failure']]]);
    expect(spans.map((span) => span.status._tag === 'Ended' && span.status.exit)).toEqual([Exit.void, Exit.void]);
    await scope.uninstall([serverPlugin.name]);
    await scope.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
