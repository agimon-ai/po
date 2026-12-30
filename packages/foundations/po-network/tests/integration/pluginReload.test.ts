import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_AGENT_RUN_CONTRACT,
  PO_CHILD_REPORT_CONTRACT,
  type PoSessionPeerDescription,
} from '@agimon-ai/po-core/hubChannel';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_STATUS_CONTRACT, type PoDbHandle } from '@agimon-ai/po-db';
import { createTestPoDb, PO_DB_SCOPED_PROVIDER, scopedNamespace } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { PO_SESSION_DELIVERY_CONTRACT } from '@agimon-ai/po-session';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations, { models } from '../../generated/migrations';
import { serverPlugin } from '../../generated/server';
import { PO_PEER_INBOX_CONTRACT } from '../../src/services/peerInbox';
import { peerRequestHeaders, PO_PEER_REPLAY_CONTRACT } from '../../src/services/peerTransport';
import { PO_SESSION_GROUP_BRIDGE_CONTRACT } from '../../src/services/sessionGroupBridge';
import { PO_SESSION_PEERS_CONTRACT } from '../../src/services/sessionPeers';

const directories: string[] = [];
const databases: PoDbHandle[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.close()));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Distinct plugin object with the same package name so PoServerScope runs a real stop-first replacement. */
function clonePlugin() {
  return { ...serverPlugin };
}

function makeUnrelatedPlugin(label: string) {
  let mounted = 0;
  let disposed = 0;
  const makeRoot = () =>
    defineRoot(
      Effect.gen(function* () {
        mounted += 1;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            disposed += 1;
          }),
        );
        return { label, mounted };
      }),
    );
  return {
    stats: () => ({ mounted, disposed }),
    hostPlugin: defineEffectServerPlugin({
      name: 'test-unrelated-host-plugin',
      host: { roots: [makeRoot()], contributions: {} },
    }),
    sessionPlugin: defineEffectServerPlugin({
      name: 'test-unrelated-session-plugin',
      session: { roots: [makeRoot()], contributions: {} },
    }),
  };
}

async function bindDatabase(host: PoServerScope) {
  const db = await createTestPoDb();
  databases.push(db);
  const migration = migrations[0];
  const raw = db.namespace(migration.prefix, { ownerPackage: migration.ownerPackage });
  await raw.migrate(migration.migrations, models);
  const withdraw = await host.bind(PO_DB_SCOPED_PROVIDER, async (ownerPackage) => {
    if (ownerPackage !== migration.ownerPackage) throw new Error('Unexpected database owner: ' + ownerPackage);
    return scopedNamespace(raw);
  });
  const stopReadiness = await host.bind(PO_DB_STATUS_CONTRACT, { status: 'ready' });
  return { db, withdraw, stopReadiness };
}

interface SessionStub {
  readonly scope: PoServerScope;
  readonly admittedMessages: Array<{ requestId?: string; type: string; text: string; details?: unknown }>;
  readonly admittedPrompts: Array<{ requestId?: string; text: string }>;
  readonly notices: string[];
  setAdmissionReady: (ready: boolean) => void;
}

async function setupTopology(options?: {
  steer?: (input: unknown) => Promise<{ deliveryId: string; recipientSessionId: string; mode: string }>;
}) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-network-reload-'));
  directories.push(homeDirectory);
  const platform = createNodePlatform();
  const hostNotices: string[] = [];
  const methods: Array<{ definition: { method: string }; invoke: (input: unknown) => Promise<unknown> }> = [];
  let ingress: ((request: Request) => Promise<Response>) | undefined;

  const sessionRows = [
    { workspaceId: 'ws-1', sessionId: 'parent-1', name: 'parent', cwd: homeDirectory },
    { workspaceId: 'ws-1', sessionId: 'child-1', name: 'child', cwd: homeDirectory, parentSessionId: 'parent-1' },
  ];

  const peerDescriptions: Record<string, Record<string, PoSessionPeerDescription>> = {
    'parent-1': {
      'child-1': {
        sessionId: 'child-1',
        name: 'child',
        sharedGroups: [],
        coordinator: false,
        coordinated: true,
        groupOnly: false,
      } as unknown as PoSessionPeerDescription,
    },
    'child-1': {
      'parent-1': {
        sessionId: 'parent-1',
        name: 'parent',
        sharedGroups: [],
        coordinator: true,
        coordinated: false,
        groupOnly: false,
      } as unknown as PoSessionPeerDescription,
    },
  };

  const sessionService = {
    scopes: () => sessionRows,
    isLive: (id: string) => sessionRows.some((row) => row.sessionId === id),
    canCommunicate: () => true,
    findByName: (name: string) => sessionRows.find((row) => row.name === name || row.sessionId === name),
    steer:
      options?.steer ??
      (async (input: { to?: string }) => ({
        deliveryId: 'd-steer-1',
        recipientSessionId: input.to ?? 'child-1',
        mode: 'followUp',
      })),
  } as unknown as PoServerHostService['context']['sessionService'];

  const hostContext: PoServerHostService['context'] = {
    scope: 'host',
    cwd: homeDirectory,
    homeDirectory,
    environment: {},
    sessionService,
    onNotice: (text: string) => hostNotices.push(text),
  };
  const registerApi: PoServerHostService['registerApi'] = (api) => {
    const handler = api.start(hostContext);
    if (api.basePath === 'session-peer') ingress = async (request) => handler.fetch(request);
    return {
      mounted: true,
      dispose() {
        handler.close();
      },
    };
  };
  const registerMethod: PoServerHostService['registerMethod'] = (definition, handler) => {
    methods.push({
      definition,
      invoke: (input) => Promise.resolve(handler(input as never, {} as never)),
    });
    return { mounted: true, dispose() {} };
  };
  const host = await PoServerScope.open('host');
  await host.serve({
    host: {
      scope: 'host',
      context: hostContext,
      registerApi,
      registerMethod,
      registerChannel: () => ({ mounted: true, dispose() {} }),
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService,
    platform,
  });

  const { db, withdraw, stopReadiness } = await bindDatabase(host);
  const hostPlugin = clonePlugin();
  await host.install([hostPlugin], { onNotice: (text) => hostNotices.push(text) });

  const openSession = async (sessionId: string, name: string, parentSessionId?: string): Promise<SessionStub> => {
    const scope = await PoServerScope.open('session', host);
    const notices: string[] = [];
    const admittedMessages: SessionStub['admittedMessages'] = [];
    const admittedPrompts: SessionStub['admittedPrompts'] = [];
    const seenRequestIds = new Set<string>();
    const admissionListeners = new Set<() => void>();
    let admissionReady = true;

    const session = {
      activity: async () => ({ isIdle: true, hasPendingMessages: false }),
      get admissionReady() {
        return admissionReady;
      },
      admissionSignal: new AbortController().signal,
      onAdmissionReady: (listener: () => void) => {
        admissionListeners.add(listener);
        if (admissionReady) listener();
        return () => admissionListeners.delete(listener);
      },
      registerInputAuthority: () => () => undefined,
      admitMessage: async (
        message: { type: string; text: string; details?: unknown },
        _mode: string,
        requestId?: string,
      ) => {
        if (requestId && seenRequestIds.has(requestId)) return { duplicate: true };
        if (requestId) seenRequestIds.add(requestId);
        admittedMessages.push({ requestId, type: message.type, text: message.text, details: message.details });
        return { accepted: true };
      },
      admitPrompt: async (text: string, _mode: string, _meta?: unknown, requestId?: string) => {
        if (requestId && seenRequestIds.has(requestId)) return;
        if (requestId) seenRequestIds.add(requestId);
        admittedPrompts.push({ requestId, text });
      },
    };

    const sessionMount = {
      scope: 'session' as const,
      context: {
        locality: 'local' as const,
        cwd: homeDirectory,
        homeDirectory,
        workspaceId: 'ws-1',
        sessionId,
        environment: {},
        sessionService,
        sessionContext: {
          workspaceId: 'ws-1',
          sessionId,
          ...(parentSessionId ? { parentSessionId, provenance: 'subagent' } : { provenance: 'user' }),
        },
        sessionCommunication: {
          sessionName: name,
          groups: ['ops'],
          describePeer: (peerId: string) => peerDescriptions[sessionId]?.[peerId],
          subscribe: () => () => undefined,
          onPeerReady: () => () => undefined,
          publish: async (target: string, type: string, payload: unknown) =>
            host.resolve(PO_PEER_INBOX_CONTRACT)?.deliver(target, sessionId, type, payload),
        },
        onNotice: (text: string) => notices.push(text),
      },
      registerApi: () => ({ mounted: true, dispose() {} }),
      registerMethod: () => ({ mounted: true, dispose() {} }),
      registerChannel: () => ({ mounted: true, dispose() {} }),
      mounted: () => [],
      mountedChannels: () => [],
    } as unknown as PoServerHostService;

    await scope.serve({ host: sessionMount, platform });
    await scope.bind(PO_CODEMODE_CONTRACT, createCodemodeRegistry());
    await scope.bind(PoHeadlessHost, {
      context: { sessionId, cwd: homeDirectory, environment: {}, session },
      registerTool: () => ({ dispose() {} }),
      registerToolRestriction: () => ({ dispose() {} }),
      registerHook: () => ({ dispose() {} }),
      registerResource: () => ({ dispose() {} }),
      registerActivity: () => ({ dispose() {} }),
      forOwner() {
        return this;
      },
    } as unknown as PoHeadlessHostService);
    await scope.install([hostPlugin], { onNotice: (text) => notices.push(text) });
    if (notices.length > 0) throw new Error('session install notices: ' + notices.join(' | '));
    return {
      scope,
      admittedMessages,
      admittedPrompts,
      notices,
      setAdmissionReady: (ready: boolean) => {
        admissionReady = ready;
        if (ready) for (const listener of admissionListeners) listener();
      },
    };
  };

  const parent = await openSession('parent-1', 'parent');
  const child = await openSession('child-1', 'child', 'parent-1');

  return {
    host,
    db,
    withdraw,
    stopReadiness,
    parent,
    child,
    hostNotices,
    methods,
    ingress: () => ingress!,
    dispose: async () => {
      await child.scope.dispose();
      await parent.scope.dispose();
      await host.dispose();
    },
  };
}

describe('po-network plugin graph reload', () => {
  it('rebuilds delivery and child reports when the host database is replaced', async () => {
    const topology = await setupTopology();
    try {
      const before = topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT);
      expect(before).toBeDefined();
      await topology.withdraw();
      await topology.stopReadiness();
      await topology.db.close();
      await bindDatabase(topology.host);
      await vi.waitFor(() =>
        expect(
          topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT),
          JSON.stringify([topology.hostNotices, topology.parent.notices]),
        ).toBeDefined(),
      );
      const after = topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT);
      expect(after).toBeDefined();
      expect(after).not.toBe(before);
      await topology.host.resolve(PO_CHILD_REPORT_CONTRACT)!.openEpisode('child-1');
    } finally {
      await topology.dispose();
    }
  });

  it('keeps live host, parent, and child operations intact across unrelated plugin reloads', async () => {
    const steerGate = deferred<{ deliveryId: string; recipientSessionId: string; mode: string }>();
    const steer = vi.fn(() => steerGate.promise);
    const topology = await setupTopology({ steer });
    try {
      const peersBefore = topology.host.resolve(PO_SESSION_PEERS_CONTRACT);
      const bridgeBefore = topology.host.resolve(PO_SESSION_GROUP_BRIDGE_CONTRACT);
      const ledgerBefore = topology.host.resolve(PO_CHILD_REPORT_CONTRACT)!;
      const inboxesBefore = topology.host.resolve(PO_PEER_INBOX_CONTRACT);
      const parentDeliveryBefore = topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT)!;
      const childDeliveryBefore = topology.child.scope.resolve(PO_SESSION_DELIVERY_CONTRACT)!;
      const agentRunBefore = topology.parent.scope.resolve(PO_AGENT_RUN_CONTRACT);

      // Start an in-flight host sendToSession call before unrelated reloads.
      const sendMethod = topology.methods.find((entry) => entry.definition.method === 'sendToSession')!;
      const sendPromise = sendMethod.invoke({ from: 'parent-1', to: 'child-1', text: 'check status' });

      await ledgerBefore.openEpisode('child-1');
      await parentDeliveryBefore.deliver({
        deliveryId: 'msg-unrelated-1',
        recipientKey: 'child-1',
        kind: 'intercom-message',
        prompt: 'hello child',
        metadata: { localAuthBasis: 'direct', lane: 'urgent' },
      });

      // Install and replace an unrelated plugin at both host and session scopes.
      const unrelatedV1 = makeUnrelatedPlugin('v1');
      const unrelatedV2 = makeUnrelatedPlugin('v2');
      await topology.host.install([unrelatedV1.hostPlugin]);
      await topology.parent.scope.install([unrelatedV1.sessionPlugin]);
      await topology.child.scope.install([unrelatedV1.sessionPlugin]);

      await topology.host.install([unrelatedV2.hostPlugin]);
      await topology.parent.scope.install([unrelatedV2.sessionPlugin]);
      await topology.child.scope.install([unrelatedV2.sessionPlugin]);

      expect(unrelatedV1.stats().mounted).toBe(3);
      expect(unrelatedV2.stats().mounted).toBe(3);

      // po-network instances must be completely untouched.
      expect(topology.host.resolve(PO_SESSION_PEERS_CONTRACT)).toBe(peersBefore);
      expect(topology.host.resolve(PO_SESSION_GROUP_BRIDGE_CONTRACT)).toBe(bridgeBefore);
      expect(topology.host.resolve(PO_CHILD_REPORT_CONTRACT)).toBe(ledgerBefore);
      expect(topology.host.resolve(PO_PEER_INBOX_CONTRACT)).toBe(inboxesBefore);
      expect(topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT)).toBe(parentDeliveryBefore);
      expect(topology.child.scope.resolve(PO_SESSION_DELIVERY_CONTRACT)).toBe(childDeliveryBefore);
      expect(topology.parent.scope.resolve(PO_AGENT_RUN_CONTRACT)).toBe(agentRunBefore);

      // Complete the in-flight sendToSession and child terminal report.
      steerGate.resolve({ deliveryId: 'd-steer-1', recipientSessionId: 'child-1', mode: 'followUp' });
      await expect(sendPromise).resolves.toEqual({ to: 'child-1', name: 'child' });
      expect(steer).toHaveBeenCalledTimes(1);

      await ledgerBefore.reportFromChild({
        childSessionId: 'child-1',
        outcome: 'done',
        text: 'finished task',
      });

      await vi.waitFor(() => {
        expect(topology.child.admittedPrompts.filter((p) => p.requestId === 'msg-unrelated-1')).toHaveLength(1);
        expect(topology.parent.admittedMessages).toHaveLength(1);
      });
      expect(topology.hostNotices).toEqual([]);
      expect(topology.parent.notices).toEqual([]);
      expect(topology.child.notices).toEqual([]);
    } finally {
      await topology.dispose();
    }
  });

  it('survives safe own replacement at host scope with parent and child sessions, no duplicate execution or dropped outcomes', async () => {
    const steerGate = deferred<{ deliveryId: string; recipientSessionId: string; mode: string }>();
    const steer = vi.fn(() => steerGate.promise);
    const topology = await setupTopology({ steer });
    try {
      const ledgerBefore = topology.host.resolve(PO_CHILD_REPORT_CONTRACT)!;
      const inboxesBefore = topology.host.resolve(PO_PEER_INBOX_CONTRACT)!;
      const replayBefore = topology.host.resolve(PO_PEER_REPLAY_CONTRACT)!;
      const parentDeliveryBefore = topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT)!;
      expect(replayBefore).toBeDefined();

      // Seed a peer replay signature before host replacement so we prove replay protection survives reload.
      const peer = {
        hostId: 'remote-host',
        secret: 's'.repeat(32),
        url: 'https://remote.test',
        allowedSessionIds: ['parent-1', 'child-1'],
        allowedVoiceSessionIds: [],
      };
      const peersBefore = topology.host.resolve(PO_SESSION_PEERS_CONTRACT)!;
      const snapshotBefore = vi
        .spyOn(peersBefore, 'current')
        .mockReturnValue({ ...peersBefore.current()!, peers: [peer] });
      const replayBody = JSON.stringify({
        sourceSessionId: 'peer',
        targetSessionId: 'child-1',
        type: 'po/session-delivery/ack',
        payload: { deliveryId: 'replay-ack-1' },
      });
      const replayHeaders = peerRequestHeaders(
        peer.hostId,
        peer,
        'POST',
        '/inbox',
        replayBody,
        undefined,
        createNodePlatform().hostCrypto,
      );
      // First request passes replay admission (404 because ack id is unknown to outbox; replay signature is now recorded).
      // Consume the response body so the generationGate HTTP response lease releases cleanly.
      const firstResponse = await topology.ingress()(
        new Request('https://local.test/inbox', { method: 'POST', body: replayBody, headers: replayHeaders }),
      );
      expect(firstResponse.status).toBe(404);
      await firstResponse.text();
      snapshotBefore.mockRestore();

      // Deliver a durable message to the child before host replacement.
      await ledgerBefore.openEpisode('child-1');
      await parentDeliveryBefore.deliver({
        deliveryId: 'msg-host-reload-1',
        recipientKey: 'child-1',
        kind: 'intercom-message',
        prompt: 'durable across host reload',
        metadata: { localAuthBasis: 'direct', lane: 'urgent' },
      });
      await vi.waitFor(() => {
        expect(topology.child.admittedPrompts.filter((p) => p.requestId === 'msg-host-reload-1')).toHaveLength(1);
      });

      // Start an in-flight sendToSession and resolve it while host replacement is queued.
      const sendMethod = topology.methods.find((entry) => entry.definition.method === 'sendToSession')!;
      const sendPromise = sendMethod.invoke({ from: 'parent-1', to: 'child-1', text: 'in-flight across host reload' });
      const reloadStarted = Date.now();
      const reloadPromise = topology.host.install([clonePlugin()], {
        onNotice: (text) => topology.hostNotices.push(text),
      });
      steerGate.resolve({ deliveryId: 'd-steer-reload', recipientSessionId: 'child-1', mode: 'followUp' });
      await reloadPromise;
      expect(Date.now() - reloadStarted).toBeLessThan(2_000);

      await expect(sendPromise).resolves.toEqual({ to: 'child-1', name: 'child' });
      expect(steer).toHaveBeenCalledTimes(1);

      // New host generation must have replaced host contracts.
      const inboxesAfter = topology.host.resolve(PO_PEER_INBOX_CONTRACT)!;
      const ledgerAfter = topology.host.resolve(PO_CHILD_REPORT_CONTRACT)!;
      expect(inboxesAfter).not.toBe(inboxesBefore);
      expect(ledgerAfter).not.toBe(ledgerBefore);
      expect(topology.parent.scope.resolve(PO_AGENT_RUN_CONTRACT)).toBeDefined();

      // Durable delivery from before reload must NOT be duplicated after child session resumes.
      expect(topology.child.admittedPrompts.filter((p) => p.requestId === 'msg-host-reload-1')).toHaveLength(1);

      // New durable delivery sent after reload flows through the new host inbox registry to child exactly once.
      const parentDeliveryAfter = topology.parent.scope.resolve(PO_SESSION_DELIVERY_CONTRACT)!;
      await parentDeliveryAfter.deliver({
        deliveryId: 'msg-host-reload-2',
        recipientKey: 'child-1',
        kind: 'intercom-message',
        prompt: 'after host reload',
        metadata: { localAuthBasis: 'direct', lane: 'urgent' },
      });
      await vi.waitFor(() => {
        expect(topology.child.admittedPrompts.filter((p) => p.requestId === 'msg-host-reload-2')).toHaveLength(1);
      });

      // Peer replay protection must survive host replacement (409 Conflict).
      const peersAfter = topology.host.resolve(PO_SESSION_PEERS_CONTRACT)!;
      const snapshotAfter = vi
        .spyOn(peersAfter, 'current')
        .mockReturnValue({ ...peersAfter.current()!, peers: [peer] });
      const replayResponse = await topology.ingress()(
        new Request('https://local.test/inbox', { method: 'POST', body: replayBody, headers: replayHeaders }),
      );
      expect(replayResponse.status).toBe(409);
      await replayResponse.text();
      snapshotAfter.mockRestore();

      // Child terminal report issued after host replacement is delivered to parent exactly once.
      await ledgerAfter.reportFromChild({
        childSessionId: 'child-1',
        outcome: 'done',
        text: 'done after host reload',
      });
      await vi.waitFor(() => {
        expect(topology.parent.admittedMessages).toHaveLength(1);
      });
      expect(topology.hostNotices).toEqual([]);
      expect(topology.parent.notices).toEqual([]);
      expect(topology.child.notices).toEqual([]);
    } finally {
      await topology.dispose();
    }
  });

  it('delivers a pending child terminal report exactly once after host replacement resumes the parent sink', async () => {
    const topology = await setupTopology();
    try {
      const ledgerBefore = topology.host.resolve(PO_CHILD_REPORT_CONTRACT)!;
      await ledgerBefore.openEpisode('child-1');

      // Pause parent admission before child reports so the report stays persisted as 'reported' across reload.
      topology.parent.setAdmissionReady(false);
      await ledgerBefore.reportFromChild({
        childSessionId: 'child-1',
        outcome: 'done',
        text: 'persisted across reload',
      });
      expect(topology.parent.admittedMessages).toHaveLength(0);

      // Replace po-network at host scope while the report waits in po/db.
      await topology.host.install([clonePlugin()], {
        onNotice: (text) => topology.hostNotices.push(text),
      });

      // Parent resumes admission after reload and must receive the waiting report exactly once.
      topology.parent.setAdmissionReady(true);
      await vi.waitFor(() => {
        expect(topology.parent.admittedMessages).toHaveLength(1);
      });
      expect(topology.parent.admittedMessages[0]!.text).toContain('persisted across reload');
      expect(topology.hostNotices).toEqual([]);
      expect(topology.parent.notices).toEqual([]);
      expect(topology.child.notices).toEqual([]);
    } finally {
      await topology.dispose();
    }
  });
});
