import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_AGENT_RUN_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { PO_REMOTE_ORIGIN_CONTRACT } from '@agimon-ai/po-core/remoteOrigin';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_STATUS_CONTRACT, type PoDbHandle } from '@agimon-ai/po-db';
import { createTestPoDb, PO_DB_SCOPED_PROVIDER, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Exit, Logger, References, Tracer } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';

import migrations, { models } from '../../generated/migrations';
import { serverPlugin } from '../../generated/server';
import { createPeerInboxRegistry, PO_PEER_INBOX_CONTRACT } from '../../src/services/peerInbox';
import { peerRequestHeaders, PO_PEER_REPLAY_CONTRACT } from '../../src/services/peerTransport';
import { PO_SESSION_GROUP_BRIDGE_CONTRACT } from '../../src/services/sessionGroupBridge';
import { PO_SESSION_PEERS_CONTRACT } from '../../src/services/sessionPeers';

const directories: string[] = [];
const databases: PoDbHandle[] = [];
async function bindDatabase(host: PoServerScope, ready = true) {
  const db = await createTestPoDb();
  databases.push(db);
  const migration = migrations[0];
  const raw = db.namespace(migration.prefix, { ownerPackage: migration.ownerPackage });
  await raw.migrate(migration.migrations, models);
  await host.bind(PO_DB_SCOPED_PROVIDER, async (ownerPackage) => {
    if (ownerPackage !== migration.ownerPackage) throw new Error('Unexpected database owner: ' + ownerPackage);
    if (!ready) throw new Error('Missing network migration');
    return scopedNamespace(raw);
  });
  await host.bind(PO_DB_STATUS_CONTRACT, { status: 'ready' });
  return db;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.close()));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function mountTable(scope: 'host' | 'session', homeDirectory: string, notices: string[]): PoServerHostService {
  return {
    scope,
    context: {
      locality: 'local',
      cwd: homeDirectory,
      homeDirectory,
      environment: {},
      sessionId: scope === 'session' ? 'session-1' : undefined,
      onNotice: (text: string) => notices.push(text),
    },
    registerApi: () => ({ mounted: true, dispose() {} }),
    registerMethod: () => ({ mounted: true, dispose() {} }),
    registerChannel: () => ({ mounted: true, dispose() {} }),
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
}

it('borrows the host database for peer maintenance and releases replay on host disposal', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-network-mount-'));
  directories.push(directory);
  const notices: string[] = [];
  const platform = createNodePlatform();
  const mount = mountTable('host', directory, notices);
  const host = await PoServerScope.open('host');
  const inboxes = createPeerInboxRegistry('primary');
  await host.bind(PO_PEER_INBOX_CONTRACT, inboxes);
  let ingress: ((request: Request) => Promise<Response>) | undefined;
  await host.bind(PO_REMOTE_ORIGIN_CONTRACT, { current: () => undefined, revision: () => 0 });
  const open = vi.spyOn(platform.sqlite, 'open');
  await host.serve({
    host: {
      ...mount,
      registerApi(api) {
        const handler = api.start(mount.context);
        if (api.basePath === 'session-peer') ingress = async (request) => handler.fetch(request);
        return {
          mounted: true,
          dispose() {
            handler.close();
          },
        };
      },
    },
    platform,
  });
  try {
    await bindDatabase(host);
    await host.install([serverPlugin], { onNotice: (notice) => notices.push(notice) });
    expect(host.resolve(PO_PEER_REPLAY_CONTRACT)).toBeDefined();
    const peer = {
      hostId: 'remote',
      secret: 's'.repeat(32),
      url: 'https://remote.test',
      allowedSessionIds: ['primary', 'child'],
      allowedVoiceSessionIds: [],
    };
    const peers = host.resolve(PO_SESSION_PEERS_CONTRACT)!;
    const snapshot = vi.spyOn(peers, 'current').mockReturnValue({ ...peers.current()!, peers: [peer] });
    const receive = vi.fn(async () => 'accepted' as const);
    inboxes.register('primary', receive);
    inboxes.register('child', receive);
    const post = (targetSessionId: string) => {
      const body = JSON.stringify({
        sourceSessionId: 'peer',
        targetSessionId,
        type: 'po/session-delivery/envelope',
        payload: {},
      });
      return ingress!(
        new Request('https://local.test/inbox', {
          method: 'POST',
          body,
          headers: peerRequestHeaders(peer.hostId, peer, 'POST', '/inbox', body, undefined, platform.hostCrypto),
        }),
      );
    };
    expect((await post('primary')).status).toBe(202);
    expect((await post('child')).status).toBe(404);
    inboxes.close();
    expect((await post('primary')).status).toBe(404);
    snapshot.mockRestore();
    expect(receive).toHaveBeenCalledTimes(1);
    expect(open.mock.calls.some(([file]) => file.endsWith('peer-replay.sqlite'))).toBe(false);
    await host.dispose();
    expect(host.resolve(PO_PEER_REPLAY_CONTRACT)).toBeUndefined();
    expect(notices).toEqual([]);
  } finally {
    await host.dispose();
    open.mockRestore();
  }
});

it('installs the generated plugin at host and session scope, publishing and withdrawing its contracts', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-plugin-'));
  directories.push(homeDirectory);
  const notices: string[] = [];
  const logs = vi.fn();
  const flush = vi.fn();
  let failLogging = false;
  const platform = {
    ...createNodePlatform(),
    telemetry: {
      tracer: Tracer.nativeTracer,
      logger: Logger.make(({ message, fiber }) => {
        logs(message, fiber.getRef(References.CurrentLogAnnotations));
        if (failLogging) throw new Error('logger unavailable');
      }),
      minimumLogLevel: 'debug' as const,
      endpointSource: 'none' as const,
      flush,
    },
  };
  const host = await PoServerScope.open('host');
  await host.serve({ host: mountTable('host', homeDirectory, notices), platform });
  await bindDatabase(host);
  await host.install([serverPlugin], { onNotice: (notice) => notices.push(notice) });
  expect(host.resolve(PO_SESSION_PEERS_CONTRACT)).toBeDefined();
  expect(host.resolve(PO_SESSION_GROUP_BRIDGE_CONTRACT)).toBeDefined();

  const session = await PoServerScope.open('session', host);
  const status = { text: 'private status', busy: true as const, expiresAt: '2026-12-12T00:00:00Z' };
  const sessionMount = mountTable('session', homeDirectory, notices);
  await session.serve({
    host: {
      ...sessionMount,
      context: {
        ...sessionMount.context,
        publishStatus: () => ({ status, persisted: false }),
      },
    },
    platform,
  });
  const codemode = createCodemodeRegistry();
  await session.bind(PO_CODEMODE_CONTRACT, codemode);
  const registerTool = vi.fn(() => ({ dispose: vi.fn() }));
  await session.bind(PoHeadlessHost, {
    context: { sessionId: 'session-1', cwd: homeDirectory, environment: {} },
    registerTool,
    registerToolRestriction: () => ({ dispose() {} }),
    registerHook: () => ({ dispose() {} }),
    registerResource: () => ({ dispose() {} }),
    registerActivity: () => ({ dispose() {} }),
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService);
  await session.install([serverPlugin], { onNotice: (notice) => notices.push(notice) });
  const shared = host.resolve(PO_PEER_INBOX_CONTRACT);
  expect(shared).toBeDefined();
  expect(session.resolve(PO_PEER_INBOX_CONTRACT)).toBe(shared);
  expect(session.resolve(PO_BACKGROUND_WORK_CONTRACT)?.generation).toMatch(/^po-background-work:/u);
  expect(session.resolve(PO_AGENT_RUN_CONTRACT)).toBeDefined();
  // The start-session tool registers with the agent; delivery reports why it cannot start without communication.
  expect(registerTool).toHaveBeenCalled();
  expect(notices).toEqual([expect.stringMatching(/^Session delivery did not start: /u)]);

  const sessions = codemode.list().find(({ name }) => name === 'sessions');
  const { setStatus } = sessions!.bind({
    sessionId: 'session-1',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  }) as { setStatus(input: unknown): Promise<unknown> };
  const update = () => setStatus({ text: status.text, busy: true });
  await expect(update()).resolves.toEqual({ status, persisted: false });
  await vi.waitFor(() =>
    expect(logs).toHaveBeenCalledWith(['po_session.status_set'], {
      'service.name': 'po-network',
      busy: true,
      has_text: true,
      cleared: false,
    }),
  );
  failLogging = true;
  await expect(update()).resolves.toEqual({ status, persisted: false });
  await vi.waitFor(() =>
    expect(logs.mock.calls.filter(([message]) => message[0] === 'po_session.status_set')).toHaveLength(2),
  );
  await session.dispose();
  expect(flush).not.toHaveBeenCalled();
  expect(host.resolve(PO_SESSION_PEERS_CONTRACT)).toBeDefined();
  await host.dispose();
  expect(host.resolve(PO_SESSION_PEERS_CONTRACT)).toBeUndefined();
});

it('withdraws all network contracts when database readiness fails', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-network-failure-'));
  directories.push(homeDirectory);
  const host = await PoServerScope.open('host');
  try {
    await host.serve({ host: mountTable('host', homeDirectory, []), platform: createNodePlatform() });
    await bindDatabase(host, false);
    await host.install([serverPlugin]);
    expect(host.resolve(PO_SESSION_PEERS_CONTRACT)).toBeUndefined();
    expect(host.resolve(PO_SESSION_GROUP_BRIDGE_CONTRACT)).toBeUndefined();
    expect(host.resolve(PO_PEER_REPLAY_CONTRACT)).toBeUndefined();
  } finally {
    await host.dispose();
  }
});

it('keeps the send refusal public but not in the borrowed host span', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-send-'));
  directories.push(homeDirectory);
  const spans: Tracer.Span[] = [];
  const calls: { definition: { method: string }; invoke: (input: unknown) => unknown }[] = [];
  const registerMethod: PoServerHostService['registerMethod'] = (definition, handler) => {
    calls.push({ definition, invoke: (input) => handler(input as never, {} as never) });
    return { mounted: true, dispose() {} };
  };
  const host = await PoServerScope.open('host');
  const mount = mountTable('host', homeDirectory, []);
  try {
    await host.serve({
      host: { ...mount, registerMethod },
      platform: {
        ...createNodePlatform(),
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
          flush: vi.fn(),
        },
      },
    });
    await bindDatabase(host);
    await host.install([serverPlugin]);
    const registered = calls.find(({ definition }) => definition.method === 'sendToSession');
    expect(registered).toBeDefined();
    await expect(registered!.invoke({ from: 'name-a', to: 'name-b', text: 'private message' })).rejects.toThrow(
      'This host cannot deliver to another session.',
    );
    const [span] = spans.filter(({ name }) => name === 'po_session.send');
    expect(Object.fromEntries(span!.attributes)).toEqual({ 'po.outcome': 'refused' });
    const status = span!.status;
    expect(status._tag === 'Ended' && Exit.isSuccess(status.exit) && status.exit.value === undefined).toBe(true);
  } finally {
    await host.dispose();
  }
});

it('leaves the objectives channel and namespace to po-intelligence', async () => {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-network-assistant-'));
  directories.push(homeDirectory);
  const notices: string[] = [];
  const platform = createNodePlatform();
  const host = await PoServerScope.open('host');
  const root = mountTable('host', homeDirectory, notices);
  const channels: Parameters<PoServerHostService['registerChannel']>[0][] = [];
  // po-assistant-terminology: ignore - persisted hub session scope key and po-core event field
  const row = { workspaceId: 'ws', sessionId: 'session-1', cwd: homeDirectory, bot: undefined as object | undefined };
  const sessionService = { scopes: () => [row] } as unknown as PoServerHostService['context']['sessionService'];
  try {
    await host.serve({
      host: {
        ...root,
        context: { ...root.context, sessionService },
        registerChannel(channel) {
          channels.push(channel);
          return { mounted: true, dispose() {} };
        },
      },
      platform,
    });
    await bindDatabase(host);
    await host.install([serverPlugin]);
    expect(channels.find((c) => c.frameType === 'objective_lifecycle')).toBeUndefined();
    const session = await PoServerScope.open('session', host);
    try {
      const surface = mountTable('session', homeDirectory, notices);
      await session.serve({
        host: { ...surface, context: { ...surface.context, workspaceId: row.workspaceId } },
        platform,
      });
      const codemode = createCodemodeRegistry();
      await session.bind(PO_CODEMODE_CONTRACT, codemode);
      const register = () => ({ dispose() {} });
      await session.bind(PoHeadlessHost, {
        context: { sessionId: row.sessionId, cwd: homeDirectory, environment: {} },
        registerTool: register,
        registerHook: register,
        registerResource: register,
        registerActivity: register,
        registerToolRestriction: register,
        forOwner() {
          return this;
        },
      } as unknown as PoHeadlessHostService);
      await session.install([serverPlugin]);
      row.bot = {};
      expect(codemode.list().find((e) => e.name === 'objectives')).toBeUndefined();
    } finally {
      await session.dispose();
    }
  } finally {
    await host.dispose();
  }
});

it('purges delivery and child report rows on session removal and unhooks on close', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-network-db-'));
  directories.push(home);
  const platform = createNodePlatform();
  const host = await PoServerScope.open('host');
  try {
    await host.serve({ host: mountTable('host', home, []), platform });
    const db = await bindDatabase(host);
    await db.connection.run(
      `INSERT INTO agimon_ai_po_network_32181186_inbox (session_key, delivery_id, recipient_key, sender_key, kind, prompt, delivery_mode, metadata_json, state, created_at, updated_at, consumed_at, held_at_admission)
       VALUES ('active', 'd1', 'active', 'peer', 'task', 'text', 'prompt', '{}', 'admitted', 2, 2, NULL, 'held'),
              ('dormant', 'd2', 'dormant', 'peer', 'task', 'text', 'prompt', '{}', 'admitted', 2, 2, NULL, 'held')`,
    );
    await db.connection.run(
      `INSERT INTO agimon_ai_po_network_32181186_outbox (session_key, delivery_id, recipient_key, kind, prompt, delivery_mode, metadata_json, state, created_at, recipient_state, acknowledged_at)
       VALUES ('dormant', 'o1', 'peer', 'task', 'pending', 'prompt', '{}', 'queued', 1, NULL, NULL)`,
    );
    await db.connection.run(
      `INSERT INTO agimon_ai_po_network_32181186_reports (report_key, child_session_id, episode, parent_session_id, workspace_id, state, steers, outcome, text, summary, context_json, revived_parent, admit_failures, reported_at, updated_at, delivery_id, host_key, host_payload)
       VALUES ('report', 'dormant', 1, 'parent', 'ws', 'reported', 0, NULL, NULL, NULL, NULL, 0, 0, NULL, 5, NULL, NULL, NULL)`,
    );
    await host.install([serverPlugin]);
    await db.notifySessionRemoved('dormant');
    expect(await db.connection.all('SELECT session_key FROM agimon_ai_po_network_32181186_inbox')).toEqual([
      { session_key: 'active' },
    ]);
    expect(await db.connection.all('SELECT session_key FROM agimon_ai_po_network_32181186_outbox')).toEqual([]);
    expect(await db.connection.all('SELECT report_key FROM agimon_ai_po_network_32181186_reports')).toEqual([]);
    await host.dispose();
    await db.notifySessionRemoved('active');
    expect(await db.connection.all('SELECT session_key FROM agimon_ai_po_network_32181186_inbox')).toEqual([
      { session_key: 'active' },
    ]);
  } finally {
    await host.dispose();
  }
});
