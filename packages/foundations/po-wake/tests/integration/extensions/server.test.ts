import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import {
  createHostServicesRegistry,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { poHubChannelHarness, type PoHubChannelHarness } from '@agimon-ai/po-core/testing';
import { PO_DB_CONTRACT, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { serverPlugin as dbPlugin } from '@agimon-ai/po-db/extensions/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { PO_WAKE_RECORDS_CONTRACT } from '../../../src/schemas/wakeRecords';
import { WAKE_ROOT_CONTRACT } from '../../../src/services/wakeRoot/type';
import { admitted, serveStorage } from '../../wakeStorage';

const ASSISTANT = { sessionId: 'session', workspaceId: 'workspace', cwd: '/repo', bot: {} };
const ORDINARY = { sessionId: 'session', workspaceId: 'workspace', cwd: '/repo' };
let live: Array<typeof ASSISTANT | typeof ORDINARY> = [ASSISTANT];
const channels: PoHubChannelHarness[] = [];

/** A server host for one scope level that records nothing beyond what the routed files register. */
const serverHost = (level: 'host' | 'workspace' | 'session', workspaceId = 'workspace'): PoServerHostService => {
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  return {
    scope: level,
    context: {
      scope: level,
      cwd: '/repo',
      onNotice: vi.fn(),
      ...(level === 'host' ? { sessionService: { scopes: () => live } } : { workspaceId, sessionId: 'session' }),
    },
    registerApi: registration,
    registerChannel(channel: Parameters<PoServerHostService['registerChannel']>[0]) {
      const mounted = poHubChannelHarness(channel, { sessions: [] });
      channels.push(mounted);
      return { mounted: true, dispose: () => mounted.close() };
    },
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
};

it('mounts the host root and a session that takes providers, hooks and the /wake command', async () => {
  const host = await PoServerScope.open('host');
  let cleanup: (() => void) | undefined;
  try {
    cleanup = await serveStorage(host, serverHost('host'));

    await host.install(await admitted('host'));
    await host.install([dbPlugin]);
    await vi.waitFor(() => expect(host.resolve(WAKE_ROOT_CONTRACT)).toBeDefined());
    await host.uninstall([dbPlugin.name]);
    await vi.waitFor(() => expect(host.resolve(WAKE_ROOT_CONTRACT)).toBeUndefined());
    await host.install([dbPlugin]);
    // The wake root binds once po/db has migrated its namespace.
    await vi.waitFor(() => expect(host.resolve(WAKE_ROOT_CONTRACT)).toBeDefined());
    const session = await PoServerScope.open('session', host);
    const commands: PoHeadlessCommand[] = [];
    const resources: PoHeadlessResource[] = [];
    const resourceDisposals = new Map<string, ReturnType<typeof vi.fn>>();
    const hooks: PoHeadlessHook[] = [];
    const hookDisposals: Array<ReturnType<typeof vi.fn>> = [];
    const registration = () => ({ mounted: true, dispose: vi.fn() });
    const sessionNotify = vi.fn();
    const spans: Tracer.Span[] = [];
    const platform = createNodePlatform();
    await session.serve({
      host: serverHost('session'),
      platform: {
        ...platform,
        telemetry: {
          tracer: Tracer.make({
            span(options) {
              const span = Tracer.nativeTracer.span(options);
              spans.push(span);
              return span;
            },
          }),
          logger: Logger.make(() => undefined),
          endpointSource: 'none',
          flush: vi.fn(async () => undefined),
        },
      },
    });
    await session.bind(PoHeadlessHost, {
      forOwner() {
        return this;
      },
      context: { sessionId: 'session', environment: {}, client: { notify: sessionNotify } },
      registerCommand: (command: PoHeadlessCommand) => (commands.push(command), registration()),
      registerResource: (resource: PoHeadlessResource) => {
        resources.push(resource);
        const entry = registration();
        resourceDisposals.set(resource.name, entry.dispose);
        return entry;
      },
      registerHook: (hook: PoHeadlessHook) => {
        hooks.push(hook);
        const entry = registration();
        hookDisposals.push(entry.dispose);
        return entry;
      },
      registerTool: registration,
      registerToolRestriction: registration,
      registerActivity: registration,
    } as unknown as PoHeadlessHostService);
    await session.install(await admitted('session'));

    expect(hooks.map((hook) => hook.event).sort()).toEqual(['agent_settled', 'agent_start', 'message_end']);
    const records = session.resolve(PO_WAKE_RECORDS_CONTRACT);
    expect(records).toBeDefined();
    const remove = records!.register({
      source: 'test',
      records: async () => [{ source: 'test', title: 'Inbox', covers: false, due: true, line: '- Inbox (0/1 today)' }],
    });
    const notify = vi.fn();
    const execution = { cwd: '/repo', notify, client: { notify } } as unknown as PoHeadlessExecutionContext;
    await commands.find((command) => command.name === 'wake')!.execute('', execution);
    expect(notify).toHaveBeenLastCalledWith({ body: '- Inbox (0/1 today) [due]', level: 'info' });
    remove();
    await commands.find((command) => command.name === 'wake')!.execute('', execution);
    expect(notify).toHaveBeenLastCalledWith({ body: 'No standing work.', level: 'info' });
    await commands.find((command) => command.name === 'wake')!.execute(' describe ', execution);
    expect(notify).toHaveBeenLastCalledWith({
      body: expect.stringContaining('Period: 60 min (default)\n- reminder at '),
      level: 'info',
    });
    const readSpans = spans.filter((span) => span.name === 'po_wake.read_state');
    expect(readSpans.map((span) => [...span.attributes])).toEqual([[], [], []]);
    const guide = resources.find((resource) => resource.name === 'help-how-to-wake');
    const text = await guide!.read!(execution);
    expect(text).toContain('po/wake-records');
    expect(text).toContain('codemode-how-to-wake-admin');
    for (const term of [
      'wakeAdmin.read()',
      'wakeAdmin.setPlanner(',
      'provider/model-id',
      'thinkingLevel',
      'null',
      'unavailable',
    ])
      expect(text).toContain(term);
    for (const skill of ['help-how-to-config', 'codemode-how-to-wake-admin'])
      expect(guide?.relations).toContainEqual(expect.objectContaining({ skill }));
    const admin = resources.find((resource) => resource.name === 'codemode-how-to-wake-admin');
    expect(admin).toMatchObject({ pinned: true, when: expect.anything() });
    expect(await admin!.read!(execution)).toContain('wakeAdmin.setProfileDefaults');
    const self = resources.find((resource) => resource.name === 'codemode-how-to-wake');
    expect(self).toMatchObject({ pinned: true });
    expect(await self!.read!(execution)).toContain('wake.schedule');

    // The hub reports the assistant live; with no session store the recovery reports an unconfirmed wake.
    channels[0]!.addSession(ASSISTANT);
    await vi.waitFor(() =>
      expect(sessionNotify).toHaveBeenCalledWith({
        body: 'Po could not confirm the assistant wake nudge.',
        level: 'warning',
      }),
    );

    // The assistant designation is withdrawn while the session stays open: hooks go and /wake says why.
    live = [ORDINARY];
    channels[0]!.addSession(ORDINARY);
    for (const dispose of hookDisposals) expect(dispose).toHaveBeenCalled();
    expect(resourceDisposals.get('codemode-how-to-wake')).toHaveBeenCalled();
    // The records contract stays bound for the session; a non-assistant session never reads its providers.
    const ignored = vi.fn(async () => []);
    const stopIgnored = session.resolve(PO_WAKE_RECORDS_CONTRACT)!.register({ source: 'late', records: ignored });
    await commands.find((command) => command.name === 'wake')!.execute('', execution);
    expect(notify).toHaveBeenLastCalledWith({ body: 'Wake is off: this is not an assistant session.', level: 'info' });
    expect(ignored).not.toHaveBeenCalled();
    stopIgnored();
    live = [ASSISTANT];
    channels[0]!.addSession(ASSISTANT);
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    session.resolve(PO_WAKE_RECORDS_CONTRACT)!.register({
      source: 'pending',
      records: async () => {
        entered();
        await released;
        return [];
      },
    });
    notify.mockClear();
    const pending = commands.findLast((command) => command.name === 'wake')!.execute('', execution);
    try {
      await reading;
      await session.dispose();
    } finally {
      release();
    }
    await pending;
    expect(notify).not.toHaveBeenCalled();
  } finally {
    await host.dispose();
    cleanup?.();
    live = [ASSISTANT];
  }
});

it('reports an unavailable po/db instead of waiting for it', async () => {
  const host = await PoServerScope.open('host');
  const served = serverHost('host');
  try {
    await host.serve({ host: served, platform: createNodePlatform() });
    await host.bind(PO_DB_STATUS_CONTRACT, { status: 'unavailable', reason: 'no_home' });
    await host.install(await admitted('host'));
    await vi.waitFor(() => expect(served.context.onNotice).toHaveBeenCalledWith('Wake: po/db unavailable (no_home)'));
    expect(host.resolve(WAKE_ROOT_CONTRACT)).toBeUndefined();
  } finally {
    await host.dispose();
  }
});

it('keeps the elected purge hook through workspace withdrawal, failed replacement and handoff', async () => {
  const host = await PoServerScope.open('host');
  const served = serverHost('host');
  let cleanup: (() => void) | undefined;
  const notices: string[] = [];
  let preferWorkspace = false;
  const registry = createHostServicesRegistry({
    identify: (owner) => (owner.scope === 'host' ? 'host' : owner.context.workspaceId),
    rank: (id) => (id === 'host' ? (preferWorkspace ? 2 : 0) : 1),
    onNotice: (message) => notices.push(message),
    open: async (_name, metadata) => host.openActivationSite(metadata),
  });
  const workspace = async (id: string) => {
    const child = await PoServerScope.open('workspace', host);
    await child.serve({ host: serverHost('workspace', id), platform: createNodePlatform() });
    await child.install(await admitted('workspace'));
    await registry.reconcile();
    return child;
  };
  const purge = async (sessionId: string) => {
    const root = host.resolve(WAKE_ROOT_CONTRACT)!;
    const owner = { workspaceId: 'one', sessionId };
    live = [{ ...ASSISTANT, ...owner }];
    await root.schedule(owner, 'reminder', Date.now() + 60_000);
    expect(await root.deadlines(owner)).toHaveLength(1);
    await host.resolve(PO_DB_CONTRACT)!.notifySessionRemoved(sessionId);
    expect(await root.deadlines(owner)).toEqual([]);
  };
  try {
    cleanup = await serveStorage(host, served);
    await host.bind(PO_HOST_SERVICES_CONTRACT, registry);

    await host.install([dbPlugin]);
    await host.install(await admitted('host'));
    await registry.reconcile();
    await vi.waitFor(() => expect(host.resolve(WAKE_ROOT_CONTRACT), notices.join()).toBeDefined());
    const first = host.resolve(WAKE_ROOT_CONTRACT);
    const one = await workspace('one');
    const two = await workspace('two');
    await two.dispose();
    await purge('withdrawn');
    const failed = vi.fn();
    // A different workspace build conflicts with the running host build.
    await one.install([{ ...serverPlugin }], { onPackageFailed: failed, onNotice: (message) => notices.push(message) });
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ previous: 'restored' }));
    await purge('replaced');
    expect(host.resolve(WAKE_ROOT_CONTRACT)).toBe(first);
    preferWorkspace = true;
    await registry.reconcile();
    expect(registry.owner('@agimon-ai/po-wake')).toBe('one');
    await vi.waitFor(() => expect(host.resolve(WAKE_ROOT_CONTRACT)).toBeDefined());
    expect(host.resolve(WAKE_ROOT_CONTRACT)).not.toBe(first);
    await purge('handoff');
    await one.dispose();
  } finally {
    live = [ASSISTANT];
    await registry.close();
    await host.dispose();
    cleanup?.();
  }
});
