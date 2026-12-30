import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import {
  identityProofFields,
  type FederationCapabilities,
  type FederationProviderConsent,
  type IdentityProof,
} from '@agimon-ai/po-core';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import { createFederationHomeAccess, type HubFederationPlatform, type HubTrustState } from '@agimon-ai/po-federation';
import { createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import {
  createCapabilityManifest,
  decodeRelayRpc,
  forwardRelayTraffic,
  initialRosterState,
  type NetworkHostProof,
  type RelayReply,
  verifyCapabilityManifest,
  verifyHostProof,
} from '@agimon-ai/po-mesh';
import { createRosterPeerLink } from '@agimon-ai/po-mesh/rosterPeerLink';
import { createDefaultHubFederation } from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import {
  federationKeyThumbprint,
  signEnvelope,
  verifyDeviceSignature,
  type FederationJwk,
} from '@agimon-ai/po-web-security/deviceProof';
import { expect, it, onTestFinished, vi } from 'vitest';

import { nodeExecutionDispatcher } from '../../po-cli/src/builders/server/executionDestination';
import { cloudExecutionSource } from '../src/composition/cloudExecutionSource';
import { cloudExecutionTransport, EXECUTION_PACKAGE } from '../src/composition/cloudExecutionTransport';
import { CloudNetworkStorage } from '../src/composition/network';
import { createCloudFederationTransport, createCloudRelay } from '../src/composition/networkRelay';
import { placementDatabase } from '../src/composition/placementDatabase';
import { fileFixture } from './support/fileFixture';
import { nodeShellWorkflow } from './support/nodeShellWorkflow';

const networkId = 'mesh',
  workspaceId = 'workspace';
const cloud = { networkId, hostId: 'po-cloud' };
const node = { networkId, hostId: 'node' };
const owner = { issuer: 'https://issuer.example', subject: 'owner' };
const source = { org: networkId, workspaceId, sessionId: 'cloud-coordinator', parentGeneration: 3 };
const membership = { orgIncarnation: 3, orgRoleRevision: 1, orgRevocationEpoch: 0 };
const operations = ['execution.probe', 'execution.read', 'execution.observe', 'execution.admit', 'execution.control'];
const probe = {
  kind: 'session',
  workspaceId,
  placement: { mode: 'host', target: node },
  name: 'Independent',
  brief: 'private-brief-canary',
} as const;
const admission = { ...probe, attemptId: 'independent-start' };

function keys() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    ...pair,
    spki: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: (bytes: Uint8Array) =>
      sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
}
function approvals() {
  return {
    submit: vi.fn(async () => ({ id: crypto.randomUUID() })),
    registerExecutor: () => () => {},
    checkHookGrants: async () => [true],
    commitHookGrants: vi.fn(async () => true),
  };
}

// Both hosts use their own durable journals. The issuer fixture validates the mint
// proof and signs a real delegated JWT. Node independently verifies C4, C5 and ACLs.
async function fixture() {
  // Load the Node socket client at runtime so it uses Node URL and stream types,
  // not the incompatible Workers globals from this package's TypeScript project.
  const { connectNetworkRelay } = await import(
    new URL('../../po-cli/src/builders/server/networkRelay.ts', import.meta.url).href
  );
  const platform = createNodePlatform();
  const dir = mkdtempSync(join(tmpdir(), 'cloud-node-execution-'));
  const open = (name: string) => platform.sqlite.open(join(dir, name), BACKGROUND_CONTEXT);
  const authority = await open('node-authority');
  const access = await createFederationHomeAccess(authority);
  let destinationDb = fromSqliteDatabase(await open('node-placement'));
  let sourceDb = fromSqliteDatabase(await open('cloud-placement'));
  const state = fileFixture();
  const storage = new CloudNetworkStorage(state.storage as ConstructorParameters<typeof CloudNetworkStorage>[0]);
  const phone = keys(),
    peer = keys(),
    issuer = keys();
  const publicKey = storage.publicKey();
  const jwks = { keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'key' } as FederationJwk] };
  const issuedAt = Date.now(),
    expiresAt = issuedAt + 600_000;
  const roster = initialRosterState(networkId);
  roster.hostTrust = { 'po-cloud': 'issuer-cloud', node: 'issuer-member' };
  roster.hosts = [cloud, node].map((host) => ({
    ...host,
    owner,
    publicKey: host === cloud ? publicKey : peer.spki,
    enrollmentGeneration: host === cloud ? 1 : 2,
    voter: false,
    endpoints: [],
    deviceKeyId: 'device',
    issuedAt,
    expiresAt,
  }));
  storage.write('roster', roster);
  const manifests = new Map<string, FederationCapabilities>();
  for (const host of [cloud, node]) {
    const payload = createCapabilityManifest({
      ...host,
      now: issuedAt,
      packages: [
        {
          name: EXECUTION_PACKAGE,
          version: '1',
          contractFingerprint: 'a'.repeat(64),
          operations: [{ scope: 'workspace', names: operations }],
        },
      ],
      templates: [],
    });
    const signed =
      host === cloud
        ? storage.signManifest(payload)
        : signEnvelope(peer.privateKey, 'po/capabilities/v1', payload, nodeWebSecurityCrypto);
    const verified = await verifyCapabilityManifest(signed, roster, Date.now());
    if (!verified) throw new Error('Test manifest rejected');
    manifests.set(host.hostId, verified);
  }
  const consent: FederationProviderConsent = {
    workspaceId,
    packageName: EXECUTION_PACKAGE,
    owner,
    providerHostId: node.hostId,
    createdAt: issuedAt,
    expiresAt,
    grants: [operations.slice(0, 3), operations.slice(3)].map((names, i) =>
      signEnvelope(
        phone.privateKey,
        'po/grant/v1',
        {
          ...owner,
          ...membership,
          grantId: i ? 'write' : 'read',
          deviceKeyId: 'device',
          networkId,
          workspaceId,
          callingHostId: cloud.hostId,
          targetHostId: node.hostId,
          callingEnrollmentGeneration: 1,
          targetEnrollmentGeneration: 2,
          issuedAt,
          expiresAt,
          notBefore: issuedAt,
          redelegable: false as const,
          operations: names,
          constraints: {
            package: EXECUTION_PACKAGE,
            sessionId: source.sessionId,
            parentGeneration: source.parentGeneration,
          },
        },
        nodeWebSecurityCrypto,
      ),
    ),
  };
  const consents: FederationProviderConsent[] = [];
  const sourceApproval = approvals(),
    destinationApproval = approvals();
  const sessions = new Set<string>();
  const start = vi.fn(async (id: string, _name: string, assertCommit: () => void) => {
    assertCommit();
    sessions.add(id);
  });
  const prompt = vi.fn(async () => {});
  const policy = vi.fn((crossPerson: boolean) => !crossPerson);
  let workflow: Awaited<ReturnType<typeof nodeShellWorkflow>> | undefined;
  const mountWorkflow = async () => (workflow = await nodeShellWorkflow(dir, workspaceId, 'node-coordinator'));
  const dispatcher = nodeExecutionDispatcher({
    owner: () => owner,
    database: () => placementDatabase(destinationDb),
    enabled: policy,
    capacity: () => true,
    recorded: (id) => sessions.has(id),
    prompt,
    signal: new AbortController().signal,
    mount: (id) =>
      id === workspaceId
        ? {
            sessionId: 'node-coordinator',
            current: () => true,
            approvals: destinationApproval,
            admissions: workflow?.admissions,
            start,
          }
        : undefined,
  });
  const trust: HubTrustState = {
    owner,
    ownerNetworkId: networkId,
    hostId: node.hostId,
    publicKey: peer.spki,
    enrollmentGeneration: 2,
    issuers: [{ issuer: owner.issuer, jwks, fetchedAt: issuedAt, rosterPublicKey: issuer.spki }],
    usedProofs: [],
    pins: [{ person: owner, deviceKeyId: 'device', publicKey: phone.spki, revocationEpoch: 0, source: 'qr' }],
  };
  let prepare: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['prepareNetwork'];
  const hostKey = (id: string) => roster.hosts.find((h) => h.hostId === id)?.publicKey;
  const hub = createDefaultHubFederation({
    crypto: nodeWebSecurityCrypto,
    hostCrypto: platform.hostCrypto,
    sqlite: platform.sqlite,
    databaseFile: join(dir, 'node-authority'),
    cloudLaunchEnabled: () => true,
    now: Date.now,
    store: { read: () => trust, save: () => true },
    publicKey: () => peer.spki,
    attest: (tag, fields) => peer.sign(attestationBytes(tag, fields)),
    resolve: async () => undefined,
    workspaceExists: (id) => id === workspaceId,
    execution: dispatcher,
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === owner.issuer && url.pathname === '/api/auth/revocations') return Response.json([]);
      if (url.origin === owner.issuer && url.pathname === '/api/auth/jwks') return Response.json(jwks);
      if (url.origin === owner.issuer && url.pathname === '/api/auth/device-key')
        return Response.json({
          ...owner,
          keyId: 'device',
          publicKey: phone.spki,
          revoked: false,
          trust: 'approved',
          organizationId: null,
          revocationEpoch: 0,
        });
      throw new Error('Unexpected network access');
    },
    network: async (ports) => {
      prepare = ports.prepareNetwork;
      return {
        hostKey,
        hostEnrollmentGeneration: (id) => roster.hosts.find((h) => h.hostId === id)?.enrollmentGeneration,
        request: async () => undefined,
        close: async () => {},
      };
    },
  });
  let connection: ReturnType<typeof connect> | undefined;
  onTestFinished(async () => {
    connection?.close();
    await workflow?.close();
    await hub.close();
    await authority.close();
    await destinationDb.close();
    await sourceDb.close();
    state.database.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await hub.verify(new Request('https://node.example/'));
  const frames: string[] = [];
  const requests: Request[] = [];
  const local = {
    ...cloud,
    storage,
    dispatch: async () => {
      throw new Error('Unexpected local dispatch');
    },
  };
  let lost: ExecutionReceipt | undefined;
  let dropReceipt = false;
  // Only the socket is in-memory. Close it after Node commits, before the
  // signed receipt reaches Cloud. Reconnection negotiates fresh channel keys.
  function connect() {
    const socket = new EventEmitter();
    const challenge = randomBytes(32).toString('hex');
    const down = (value: unknown) => {
      const text = JSON.stringify(value);
      frames.push(text);
      socket.emit('message', Buffer.from(text));
    };
    const endpoint = createCloudRelay({
      ...local,
      peerId: node.hostId,
      current: () => relay.admitted(),
      send(frame) {
        if (
          !forwardRelayTraffic(frame, networkId, cloud.hostId, (id, wire) => {
            if (id !== node.hostId) return false;
            down(wire);
            return true;
          })
        )
          throw new Error('Invalid Cloud frame');
      },
    });
    const links = createRosterPeerLink({
      crypto: nodeWebSecurityCrypto,
      hostId: node.hostId,
      roster: () => roster,
      now: Date.now,
      authorize: async (_, id, org) => id === cloud.hostId && org === networkId,
      sign: (p) => signEnvelope(peer.privateKey, 'po/host-request/v1', p, nodeWebSecurityCrypto),
      verifyRequest: async (bytes, id) => id === cloud.hostId && decodeRelayRpc(bytes)?.kind === 'request',
    });
    let committed = false;
    const relay: { close(): void; admitted(): boolean } = connectNetworkRelay({
      ...node,
      gatewayHostId: cloud.hostId,
      url: 'wss://cloud.example/api/networks/mesh/relay',
      now: Date.now,
      epoch: () => roster.epoch,
      current: () => true,
      hostKey,
      channels: new Map(),
      peer: links,
      crypto: nodeWebSecurityCrypto,
      sleep: (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }),
      sign: (p: NetworkHostProof) => signEnvelope(peer.privateKey, 'po/host-request/v1', p, nodeWebSecurityCrypto),
      signReply: (p: RelayReply) => signEnvelope(peer.privateKey, 'po/host-request/v1', p, nodeWebSecurityCrypto),
      socket: () =>
        Object.assign(socket, {
          readyState: 1 as const,
          close() {
            endpoint.close();
          },
          send(data: unknown) {
            const text = String(data);
            frames.push(text);
            const value = JSON.parse(text);
            if (
              verifyHostProof(
                peer.spki,
                value,
                {
                  ...node,
                  destination: cloud.hostId,
                  method: 'RELAY',
                  path: '/api/networks/mesh/relay',
                  nonce: challenge,
                },
                Date.now(),
                nodeWebSecurityCrypto,
              )
            ) {
              down({ admitted: true, hostId: node.hostId });
              return;
            }
            if (
              !forwardRelayTraffic(value, networkId, node.hostId, (id, frame) => {
                if (id !== cloud.hostId) return false;
                if (committed && dropReceipt) {
                  dropReceipt = false;
                  relay.close();
                  return true;
                }
                void endpoint.receive(frame);
                return true;
              })
            )
              throw new Error('Invalid frame');
          },
        }),
      deliver: async (bytes: Uint8Array, signal: AbortSignal) => {
        const message = decodeRelayRpc(bytes);
        if (message?.kind !== 'request') throw new Error('Missing request');
        const { url, ...init } = message.request;
        const request = new Request(url, init);
        requests.push(new Request(url, init));
        const deliver = await prepare!(request);
        if (!deliver) return new Response(null, { status: 403 });
        const reply = await deliver(signal);
        if (url.endsWith('/admit')) {
          const receipt = (await reply.clone().json()) as ExecutionReceipt;
          if (receipt.state === 'registered') {
            committed = true;
            if (dropReceipt) lost = receipt;
          }
        }
        return reply;
      },
    });
    down({ challenge, expiresAt: Date.now() + 20000 });
    return {
      endpoint,
      relay,
      close() {
        relay.close();
        links.close();
        endpoint.close();
      },
    };
  }
  async function reconnect() {
    connection?.close();
    connection = connect();
    await vi.waitFor(() => expect(connection?.relay.admitted()).toBe(true));
  }
  await reconnect();
  const transport = createCloudFederationTransport({
    ...local,
    relay: (id) => (id === node.hostId ? connection?.endpoint : undefined),
  });
  const outbound = cloudExecutionTransport(source, {
    issuer: owner.issuer,
    hostId: cloud.hostId,
    starter: () => ({ ...owner, org: networkId, incarnation: 3 }),
    refresh: async () => ({ consents, manifests }),
    roster: () => roster,
    authority: async () => ({
      ...membership,
      trust: 'approved',
      deviceRevoked: false,
      devicePublicKey: phone.spki,
      revocationEpoch: 0,
    }),
    sign: (bytes) => storage.signBytes(bytes),
    transport,
    mint: async (req) => {
      const proof = (await req.json()) as IdentityProof;
      if (
        !verifyDeviceSignature(
          publicKey,
          'po/identity-mint/v1',
          identityProofFields(owner.issuer, owner.subject, 'delegate', proof),
          proof.signature,
          nodeWebSecurityCrypto,
        )
      )
        return new Response(null, { status: 403 });
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const iat = Math.floor(Date.now() / 1000);
      const token =
        encode({ alg: 'ES256', kid: 'key' }) +
        '.' +
        encode({
          ...membership,
          iss: owner.issuer,
          sub: owner.subject,
          org: networkId,
          aud: networkId,
          org_role: 'owner',
          act: { hostId: cloud.hostId, enrollmentGeneration: 1 },
          grant: proof.grant!.payload.grantId,
          cnf: { jkt: federationKeyThumbprint(publicKey, nodeWebSecurityCrypto) },
          iat,
          exp: iat + 300,
          jti: crypto.randomUUID(),
          revocation_epoch: 0,
        });
      return Response.json(token + '.' + issuer.sign(Buffer.from(token)));
    },
  });
  const mount = () =>
    cloudExecutionSource({
      ...source,
      principal: owner,
      callingHost: cloud,
      database: sourceDb,
      enabled: true,
      current: () => true,
      approvals: () => sourceApproval,
      candidates: outbound.candidates,
      dispatch: outbound.dispatch,
    });
  const execution = await mount();
  async function allowCloud() {
    expect(await outbound.accepts(consent)).toBe(true);
    consents.push(consent);
  }
  const share = () => access.share(workspaceId, owner, ['run']);
  const allowNode = (ops = operations) => access.consent(workspaceId, owner, cloud.hostId, ops);
  return {
    mountWorkflow,
    shellLog: () => readFileSync(join(dir, 'shell.log'), 'utf8'),
    lost: () => lost,
    async restart() {
      connection?.close();
      await workflow?.close();
      await destinationDb.close();
      await sourceDb.close();
      destinationDb = fromSqliteDatabase(await open('node-placement'));
      sourceDb = fromSqliteDatabase(await open('cloud-placement'));
      const runtime = await mountWorkflow();
      await reconnect();
      return { runtime, execution: await mount() };
    },
    allowCloud,
    share,
    allowNode,
    execution,
    mount,
    start,
    prompt,
    policy,
    sourceApproval,
    destinationApproval,
    reconnect,
    requests,
    frames,
    hub,
    disconnectAfterCommit() {
      dropReceipt = true;
    },
  };
}

it('recovers the original independent Node session after losing the sealed admission reply', async () => {
  const f = await fixture();
  await f.allowCloud();
  await f.share();
  await f.allowNode();
  f.disconnectAfterCommit();
  expect(await f.execution.admit(admission)).toEqual({ state: 'pending', attemptId: admission.attemptId });
  expect(f.start).toHaveBeenCalledOnce();
  const id = f.start.mock.calls[0]![0];
  await f.reconnect();
  const resumed = await f.mount();
  // Reconciliation must not treat a committed start as permission to read it.
  await f.allowNode(['execution.probe', 'execution.admit']);
  expect(await resumed.read(admission.attemptId)).toBeUndefined();
  await f.allowNode();
  const receipt = await resumed.read(admission.attemptId);
  expect(receipt).toEqual({
    generation: expect.any(Number),
    state: 'registered',
    attemptId: admission.attemptId,
    ref: { kind: 'session', target: { ...node, workspaceId, sessionId: id } },
  });
  expect(await resumed.admit(admission)).toEqual(receipt);
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.prompt).toHaveBeenCalledWith(id, '/goal -- ' + probe.brief);
  expect(f.prompt).toHaveBeenCalledOnce();
  for (const a of [f.sourceApproval, f.destinationApproval]) expect(a.commitHookGrants).toHaveBeenCalledOnce();
  const wire = f.frames.join('');
  expect(wire).not.toContain(probe.brief);
  expect(wire).not.toContain(f.requests[1]!.headers.get('x-po-identity-token')!);
  expect(wire).not.toContain('po/grant/v1');
  expect(f.requests.map((r) => new URL(r.url).pathname.split('/').at(-1))).toEqual(['probe', 'admit', 'read', 'read']);
  expect(await f.requests[0]!.text()).not.toContain(probe.brief);
  expect((await f.hub.requestNetwork(f.requests[1]!))?.status).toBe(403);
  expect(f.policy).toHaveBeenCalledWith(false);
});

it('requires both consent boundaries, run permission and live Node policy, including after approval', async () => {
  const f = await fixture();
  expect(await f.execution.probe(probe)).toEqual([]);
  expect(f.requests).toHaveLength(0);
  await f.allowCloud();
  await f.allowNode();
  expect(await f.execution.probe(probe)).toEqual([]);
  await f.allowNode([]);
  await f.share();
  expect(await f.execution.probe(probe)).toEqual([]);
  await f.allowNode();
  f.policy.mockReturnValue(false);
  expect(await f.execution.probe(probe)).toEqual([]);
  f.policy.mockReturnValue(true);
  expect(await f.execution.probe(probe)).toEqual([node]);
  f.destinationApproval.commitHookGrants.mockImplementationOnce(async () => {
    await f.allowNode([]);
    return true;
  });
  expect(await f.execution.admit(admission)).toMatchObject({ state: 'rejected', reason: 'denied' });
  expect(f.destinationApproval.commitHookGrants).toHaveBeenCalledOnce();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.prompt).not.toHaveBeenCalled();
});

it('recovers a lost Node shell workflow receipt, resumes observation and fences live controls', async () => {
  const f = await fixture();
  await f.allowCloud();
  await f.share();
  await f.allowNode();
  const runtime = await f.mountWorkflow();
  const placement = probe.placement;
  const attemptId = 'shell-launch';
  const request = { ...(await runtime.probe('proof.workflow.yml', 'echo proof >> "$HOME/shell.log"')), placement };
  expect(await f.execution.probe({ ...request, revision: 'stale' })).toEqual([]);
  expect(await f.execution.probe(request)).toEqual([node]);
  const input = { ...request, attemptId };
  f.disconnectAfterCommit();
  expect(await f.execution.admit(input)).toEqual({ state: 'pending', attemptId });
  const original = f.lost();
  expect(original).toMatchObject({
    state: 'registered',
    attemptId,
    generation: 1,
    ref: { kind: 'workflow', target: { ...node, workspaceId, sessionId: 'node-coordinator' } },
  });
  if (original?.state !== 'registered' || original.ref.kind !== 'workflow') throw new Error('Missing registration');
  const { runId } = original.ref.run;
  await vi.waitFor(
    async () => expect(await runtime.runs.readState(runId)).toMatchObject({ stage: 'completed', outcome: 'success' }),
    5000,
  );
  const { runtime: next, execution } = await f.restart();
  expect(await execution.read(attemptId)).toEqual(original);
  expect(await execution.admit(input)).toEqual(original);
  expect(f.destinationApproval.commitHookGrants).toHaveBeenCalledOnce();
  expect(f.shellLog()).toBe('proof\n');
  const page = await execution.observe({ attemptId, limit: 1 });
  expect(page.snapshot).toContain('completed');
  expect(page.events).toHaveLength(1);
  await f.reconnect();
  const more = await execution.observe({ attemptId, cursor: page.cursor });
  expect(more.snapshot).toBeUndefined();
  expect(more.events.length).toBeGreaterThan(0);
  expect(more.events).not.toContain(page.events[0]);
  const live = await execution.admit({
    ...(await next.probe('live.workflow.yml', 'sleep 8')),
    placement,
    attemptId: 'live',
  });
  if (live.state !== 'registered' || live.ref.kind !== 'workflow') throw new Error('Missing live run');
  const command = { attemptId: 'live', controlId: 'stop', generation: live.generation, action: 'cancel' } as const;
  const before = await execution.observe({ attemptId: 'live' });
  expect(before.snapshot).toContain('running');
  await expect(execution.control({ ...command, generation: live.generation + 1 })).rejects.toThrow();
  await f.allowNode([]);
  await expect(execution.control(command)).rejects.toThrow();
  await expect(execution.observe({ attemptId: 'live' })).rejects.toThrow();
  expect((await next.runs.readState(live.ref.run.runId))?.stage).toBe('running');
  await f.allowNode();
  await execution.control(command);
  await vi.waitFor(
    async () =>
      expect((await execution.observe({ attemptId: 'live', cursor: before.cursor })).snapshot).toContain('error'),
    5000,
  );
  // Replay the durable control receipt, not the stop action on a finished run.
  const restarted = await f.restart();
  await restarted.execution.control(command);
  await expect(restarted.execution.control({ ...command, action: 'pause' })).rejects.toThrow();
  expect(f.shellLog()).toBe('proof\n');
});
