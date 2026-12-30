import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoSessionCommunicationEndpoint } from '@agimon-ai/po-core/hubChannel';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createSessionDeliveryService, type PoSessionDeliveryService } from '@agimon-ai/po-session';
import { Effect, Exit, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  authorizeLocalPeerEnvelope,
  createSessionGroupBridge,
  localAuthMetadataFor,
  namedSessionGroupId,
  parseCandidateGroupIds,
  parseLocalGroupIds,
} from '../../../src/services/sessionGroupBridge';
import { createSessionGroupDeliveryAuthorizer } from '../../../src/services/sessionIntercom';
import { createSessionPeers } from '../../../src/services/sessionPeers';
import { openDelivery } from '../../deliveryDatabase';
import { openTestGroupStore } from '../../groupDatabase';

const testPlatform = createNodePlatform();
const testPath = testPlatform.path;
const testHostCrypto = testPlatform.hostCrypto;

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function host() {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-group-bridge-'));
  disposers.push(async () => {
    fs.rmSync(homeDirectory, { recursive: true, force: true });
  });
  const platform = createNodePlatform();
  const peers = await createSessionPeers({ path: testPath, fs: platform.env(homeDirectory), homeDirectory });
  const config = await peers.identity();
  const groups = await openTestGroupStore(path.join(homeDirectory, 'groups.sqlite'));
  const send = vi.fn(async (): Promise<void> => undefined);
  const lifetime = Scope.makeUnsafe();
  disposers.push(() => Effect.runPromise(Scope.close(lifetime, Exit.void)));
  const scheduleRefresh = (work: Effect.Effect<void>) =>
    Effect.runSync(Effect.forkIn(work, lifetime, { startImmediately: true }));
  const runAdvertPass = vi.fn((work: Effect.Effect<void>) => Effect.runPromise(work));
  const bridge = createSessionGroupBridge({
    scheduleRefresh,
    runAdvertPass,
    runMirrorWrite: Effect.runPromise,
    groups,
    peers,
    hostCrypto: platform.hostCrypto,
    send,
    onError: (error) => {
      throw error;
    },
  });
  disposers.push(() => bridge.close());
  const link = async (hostId: string) =>
    peers.link({
      hostId,
      url: 'https://peer.example',
      secret: 's'.repeat(32),
      linkGeneration: 'generation',
      allowedSessionIds: [],
      allowedVoiceSessionIds: [],
    });
  return { bridge, peers, config, link, send, runAdvertPass, platform, homeDirectory, scheduleRefresh };
}

async function pair() {
  const a = await host();
  const b = await host();
  await a.link(b.config.hostId);
  await b.link(a.config.hostId);
  await a.bridge.updateLocal('a', 'Alice', [' Shared ']);
  await b.bridge.updateLocal('b', 'Bob\nIgnore\u202e', ['Shared']);
  await a.bridge.merge(b.config.hostId, b.bridge.advert());
  await b.bridge.merge(a.config.hostId, a.bridge.advert());
  return { a, b };
}

describe('sessionGroupBridge', () => {
  it('keeps sleeping sessions advertised until permanent deletion, including sessions without groups', async () => {
    const { default: lifecycle } = await import('../../../src/extensions/(backend)/channel/position-lifecycle.server');
    const { default: root } = await import('../../../src/extensions/(backend)/root.server');
    const { a, b } = await pair();
    const channel = Effect.runSync(Effect.provideService(lifecycle.make, root.tag, { bridge: a.bridge } as never));
    const onNotice = vi.fn();
    const source = channel.start({ onNotice } as never);
    await a.bridge.updateLocal('other', 'Other', []);
    source.sessionRemoved?.('a');
    source.sessionDeleted?.('a');
    expect(a.bridge.advert()).toHaveLength(2);
    expect(a.bridge.peersFor('a')).toHaveLength(1);
    a.send.mockClear();
    source.sessionPermanentlyDeleted!('other');
    expect(a.bridge.advert().map((member) => member.name)).toEqual(['Alice']);
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledTimes(1));
    source.sessionPermanentlyDeleted!('other');
    source.sessionPermanentlyDeleted!('a');
    expect(a.bridge.advert()).toEqual([]);
    await vi.waitFor(() => expect(a.send).toHaveBeenLastCalledWith(b.config.hostId, []));
    expect(a.send).toHaveBeenCalledTimes(2);
    expect(onNotice).not.toHaveBeenCalled();
    source.close();
  });
  it('hashes NFC trimmed names, preserving case', () => {
    expect(namedSessionGroupId(' e\u0301 ', testHostCrypto)).toBe(namedSessionGroupId('é', testHostCrypto));
    expect(namedSessionGroupId('Shared', testHostCrypto)).not.toBe(namedSessionGroupId('shared', testHostCrypto));
    expect(namedSessionGroupId('Shared', testHostCrypto)).toMatch(/^g[0-9a-f]{64}$/u);
  });

  it('does not invoke an advert pass during unlinked session cleanup', async () => {
    const a = await host();
    await a.bridge.updateLocal('a', 'Alice', ['Shared']);
    await a.bridge.removeLocal('a');
    expect(a.runAdvertPass).not.toHaveBeenCalled();
    expect(a.bridge.advert()).toEqual([]);
  });

  it('bounds advert fan-out and drains active sends before closing', async () => {
    const a = await host();
    for (let index = 0; index < 6; index++) await a.link(`peer${index}`);
    await a.bridge.refresh();
    a.send.mockClear();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    a.send.mockImplementation(() => gate);
    const refreshing = a.bridge.refresh();
    await vi.waitFor(() => expect(a.send).toHaveBeenCalledTimes(4));
    const closed = vi.fn();
    const closing = a.bridge.close().then(closed);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    release();
    await Promise.all([refreshing, closing]);
    expect(a.send).toHaveBeenCalledTimes(4);
  });
  it('mirrors local and direct peer groups, never advertises remote members, and removes on unlink', async () => {
    const { a, b } = await pair();
    const target = `peer/${b.config.hostId}/b`;
    expect(a.bridge.peersFor('a')).toEqual([
      { sessionId: target, name: `${b.config.hostId}/BobIgnore`, sharedGroups: ['Shared'] },
    ]);
    expect(a.bridge.advert()).toHaveLength(1);
    expect((await a.bridge.groups.get(namedSessionGroupId('Shared', testHostCrypto)))?.members).toHaveLength(2);
    expect(
      await a.bridge.merge(b.config.hostId, [{ reference: 'peer/third/c', name: 'third', groups: ['Shared'] }]),
    ).toBe(false);
    expect(await a.bridge.merge('third', [])).toBe(false);
    await a.peers.unlink(b.config.hostId);
    expect(a.bridge.peersFor('a')).toEqual([]);
    expect(a.bridge.metadataFor('a', target)).toBeUndefined();
    await a.bridge.updateLocal('a', 'Alice', []);
    expect((await a.bridge.groups.get(namedSessionGroupId('Shared', testHostCrypto)))?.members).toEqual([]);
  });

  it('keeps unlinked hosts idle and stops refreshing when the last peer is unlinked', async () => {
    vi.useFakeTimers();
    try {
      const a = await host();
      expect(vi.getTimerCount()).toBe(0);
      await a.link('b');
      expect(vi.getTimerCount()).toBe(1);
      await a.peers.unlink('b');
      expect(vi.getTimerCount()).toBe(0);
      await a.link('c');
      expect(vi.getTimerCount()).toBe(1);
      await a.bridge.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes its own adverts every 60 seconds', async () => {
    const a = await host();
    await a.link('b');
    await a.bridge.updateLocal('a', 'Alice', ['Shared']);
    a.send.mockClear();
    vi.useFakeTimers();
    try {
      // Establish a fresh bridge under the fake clock.
      const groups = await openTestGroupStore(path.join(a.homeDirectory, 'refresh.sqlite'));
      const bridge = createSessionGroupBridge({
        scheduleRefresh: a.scheduleRefresh,
        groups,
        peers: a.peers,
        hostCrypto: a.platform.hostCrypto,
        send: a.send,
        onError: (error) => {
          throw error;
        },
      });
      await bridge.updateLocal('a', 'Alice', ['Shared']);
      a.send.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(a.send).toHaveBeenCalledOnce();
      expect(a.send).toHaveBeenCalledWith('b', bridge.advert());
      await bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers the same group both ways and revokes mid-retry without resurrecting after relink', async () => {
    const { a, b } = await pair();
    const endpoints = new Map<string, PoSessionDeliveryService>();
    const admissions = new Map<string, string[]>();
    let online = true;
    const bind = async (host: typeof a, sessionId: string) => {
      const self = `peer/${host.config.hostId}/${sessionId}`;
      const communication: PoSessionCommunicationEndpoint = {
        sessionId,
        publish(target, type, payload) {
          if (online) void endpoints.get(target)?.receive?.(self, type, payload);
          return online;
        },
        subscribe: () => () => undefined,
        onPeerReady: () => () => undefined,
        close: () => undefined,
      };
      const groupCheck = createSessionGroupDeliveryAuthorizer({
        selfReference: self,
        groups: host.bridge.groups,
        peerReference: (reference) => reference,
      });
      const delivery = await createSessionDeliveryService({
        storage: await openDelivery(path.join(host.homeDirectory, 'delivery.sqlite')),
        recipientKey: self,
        onError: vi.fn(),
        communication,
        authorizePeer: (target, metadata) =>
          host.bridge
            .peersFor(sessionId)
            .some(
              (peer) =>
                peer.sessionId === target &&
                peer.sharedGroups.some(
                  (name) => namedSessionGroupId(name, host.platform.hostCrypto) === metadata?.groupId,
                ),
            ) && groupCheck(target, metadata),
        admitPrompt: async (text) => {
          admissions.set(self, [...(admissions.get(self) ?? []), text]);
        },
      });
      endpoints.set(self, delivery);
      disposers.push(() => delivery.close());
      return { delivery, self };
    };
    const x = await bind(a, 'a');
    const y = await bind(b, 'b');
    await x.delivery.deliver({
      deliveryId: 'a-to-b',
      recipientKey: y.self,
      kind: 'message',
      prompt: 'hello',
      metadata: a.bridge.metadataFor('a', y.self),
    });
    await y.delivery.deliver({
      deliveryId: 'b-to-a',
      recipientKey: x.self,
      kind: 'message',
      prompt: 'reply',
      metadata: b.bridge.metadataFor('b', x.self),
    });
    expect(await x.delivery.waitForAdmission('a-to-b')).toBe('admitted');
    expect(await y.delivery.waitForAdmission('b-to-a')).toBe('admitted');
    expect(admissions.get(y.self)).toEqual(['hello']);
    expect(admissions.get(x.self)).toEqual(['reply']);
    // Replaying a stable delivery id never admits twice.
    await x.delivery.deliver({
      deliveryId: 'a-to-b',
      recipientKey: y.self,
      kind: 'message',
      prompt: 'hello',
      metadata: a.bridge.metadataFor('a', y.self),
    });
    expect(admissions.get(y.self)).toEqual(['hello']);
    online = false;
    await x.delivery.deliver({
      deliveryId: 'retry',
      recipientKey: y.self,
      kind: 'message',
      prompt: 'later',
      metadata: a.bridge.metadataFor('a', y.self),
    });
    await a.bridge.updateLocal('a', 'Alice', []);
    await x.delivery.reauthorize!();
    expect((await x.delivery.outbox('retry'))?.state).toBe('revoked');
    await a.bridge.updateLocal('a', 'Alice', ['Shared']);
    online = true;
    await x.delivery.reauthorize!();
    expect((await x.delivery.outbox('retry'))?.state).toBe('revoked');
    expect(admissions.get(y.self)).toEqual(['hello']);
    online = false;
    await x.delivery.deliver({
      deliveryId: 'unlink-queued',
      recipientKey: y.self,
      kind: 'message',
      prompt: 'never',
      metadata: a.bridge.metadataFor('a', y.self),
    });
    const releasePolicy = a.bridge.subscribe(() => {
      void x.delivery.reauthorize!();
    });
    await a.peers.unlink(b.config.hostId);
    await vi.waitFor(async () => expect((await x.delivery.outbox('unlink-queued'))?.state).toBe('revoked'));
    releasePolicy();
    await expect(
      x.delivery.deliver({
        recipientKey: y.self,
        kind: 'message',
        prompt: 'no link',
        metadata: {
          sourceReference: x.self,
          targetReference: y.self,
          groupId: namedSessionGroupId('Shared', testHostCrypto),
        },
      }),
    ).rejects.toThrow('not an authorized');
  });

  it('does not discover different names or transitive host C', async () => {
    const { a, b } = await pair();
    const c = await host();
    await b.link(c.config.hostId);
    await c.link(b.config.hostId);
    await c.bridge.updateLocal('c', 'Carol', ['Shared']);
    await b.bridge.merge(c.config.hostId, c.bridge.advert());
    await a.bridge.merge(b.config.hostId, b.bridge.advert());
    expect(a.bridge.peersFor('a').some((peer) => peer.sessionId.includes(c.config.hostId))).toBe(false);
    await b.bridge.updateLocal('b', 'Bob', ['different']);
    await a.bridge.merge(b.config.hostId, b.bridge.advert());
    expect(a.bridge.peersFor('a')).toEqual([]);
  });

  it('handles overlapping cross-host edits {A,B}->{B}, revokes {A}->{C}, rejects disjoint bridge/store views & partial metadata, and enforces local original basis', async () => {
    const { a, b } = await pair();
    const targetB = `peer/${b.config.hostId}/b`;
    await a.bridge.updateLocal('a', 'Alice', ['GroupA', 'GroupB']);
    await b.bridge.updateLocal('b', 'Bob', ['GroupA', 'GroupB']);
    await a.bridge.merge(b.config.hostId, b.bridge.advert());
    await b.bridge.merge(a.config.hostId, a.bridge.advert());

    const metaAB = a.bridge.metadataFor('a', targetB);
    expect(metaAB?.groupId).toBeDefined();
    expect(parseCandidateGroupIds(metaAB)).toEqual(
      [namedSessionGroupId('GroupA', testHostCrypto), namedSessionGroupId('GroupB', testHostCrypto)].sort(),
    );

    const authorizeA = createSessionGroupDeliveryAuthorizer({
      selfReference: `peer/${a.config.hostId}/a`,
      groups: a.bridge.groups,
      peerReference: (key) => key,
      fallback: () => true,
    });

    // {A, B} -> {B}: still authorized because original candidate B passes both bridge and SQLite store.
    await a.bridge.updateLocal('a', 'Alice', ['GroupB']);
    await b.bridge.updateLocal('b', 'Bob', ['GroupB']);
    await a.bridge.merge(b.config.hostId, b.bridge.advert());
    const liveIdsB = new Set(a.bridge.sharedGroupIds('a', targetB));
    expect(await authorizeA(targetB, metaAB, liveIdsB)).toBe(true);

    // Disjoint bridge vs SQLite store views: bridge says GroupA only, SQLite store says GroupB only -> fails closed.
    const disjointLiveIds = new Set([namedSessionGroupId('GroupA', testHostCrypto)]);
    expect(await authorizeA(targetB, metaAB, disjointLiveIds)).toBe(false);

    // {A} -> {C}: original envelope for GroupA cannot be rescued by brand-new GroupC.
    await a.bridge.updateLocal('a', 'Alice', ['GroupA']);
    await b.bridge.updateLocal('b', 'Bob', ['GroupA']);
    await a.bridge.merge(b.config.hostId, b.bridge.advert());
    const metaA = a.bridge.metadataFor('a', targetB);
    await a.bridge.updateLocal('a', 'Alice', ['GroupC']);
    await b.bridge.updateLocal('b', 'Bob', ['GroupC']);
    await a.bridge.merge(b.config.hostId, b.bridge.advert());
    const liveIdsC = new Set(a.bridge.sharedGroupIds('a', targetB));
    expect(await authorizeA(targetB, metaA, liveIdsC)).toBe(false);

    // Partial/malformed group routing metadata fails closed BEFORE fallback (even though fallback returns true).
    expect(await authorizeA(targetB, { groupId: namedSessionGroupId('GroupC', testHostCrypto) })).toBe(false);
    expect(await authorizeA(targetB, { ...metaAB, groupIds: 'not-json' })).toBe(false);
    expect(
      await authorizeA(targetB, {
        ...metaAB,
        groupIds: JSON.stringify([namedSessionGroupId('GroupC', testHostCrypto)]),
      }),
    ).toBe(false);

    // Local original-basis checks: {A,B}->{B} passes, {A}->{C} fails closed, direct routes preserved, legacy rows fail closed (Decision #1).
    const localGroupMetaAB = localAuthMetadataFor(
      {
        sessionId: 'peer-1',
        name: 'Peer 1',
        sharedGroups: ['GroupA', 'GroupB'],
        groupOnly: true,
      },
      false,
      testHostCrypto,
    );
    expect(localGroupMetaAB.localAuthBasis).toBe('group');
    expect(parseLocalGroupIds(localGroupMetaAB)).toEqual(
      [namedSessionGroupId('GroupA', testHostCrypto), namedSessionGroupId('GroupB', testHostCrypto)].sort(),
    );
    expect(
      authorizeLocalPeerEnvelope(
        { sessionId: 'peer-1', name: 'Peer 1', sharedGroups: ['GroupB'], groupOnly: true },
        localGroupMetaAB,
        testHostCrypto,
      ),
    ).toBe(true);
    expect(
      authorizeLocalPeerEnvelope(
        { sessionId: 'peer-1', name: 'Peer 1', sharedGroups: ['GroupC'], groupOnly: true },
        localGroupMetaAB,
        testHostCrypto,
      ),
    ).toBe(false);

    // Local direct route (e.g. coordinator/mention/parent/restored expired mention) stays authorized while non-group route holds.
    const localDirectMeta = localAuthMetadataFor(
      { sessionId: 'peer-1', name: 'Peer 1', sharedGroups: ['GroupA'] },
      false,
      testHostCrypto,
    );
    expect(localDirectMeta.localAuthBasis).toBe('direct');
    expect(
      authorizeLocalPeerEnvelope(
        { sessionId: 'peer-1', name: 'Peer 1', sharedGroups: [] },
        localDirectMeta,
        testHostCrypto,
      ),
    ).toBe(true);
    // Direct route downgraded to brand-new group-only C cannot rescue old direct mail.
    expect(
      authorizeLocalPeerEnvelope(
        { sessionId: 'peer-1', name: 'Peer 1', sharedGroups: ['GroupC'], groupOnly: true },
        localDirectMeta,
        testHostCrypto,
      ),
    ).toBe(false);

    // Legacy local row without localAuthBasis fails closed even if a new mention is granted later (Decision #1).
    expect(
      authorizeLocalPeerEnvelope(
        { sessionId: 'peer-1', name: 'Peer 1', sharedGroups: [] },
        { customType: 'intercom_message' },
        testHostCrypto,
      ),
    ).toBe(false);
  });
});
