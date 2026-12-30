import { createPublicKey, sign, type KeyObject } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createDirectHarnessRuntime, createHeadlessChildSessionService } from '@agimon-ai/po-core/server';
import { createPoDb, scopedNamespace } from '@agimon-ai/po-db';
import { FEDERATION_DB_PREFIX, type HubFederationPlatform, type HubTrustState } from '@agimon-ai/po-federation';
import federationModels from '@agimon-ai/po-federation/extensions/models.sqlite';
import { createHistoryOwnership, createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import type { RelayApplicationRequest } from '@agimon-ai/po-mesh';
import { createExecutionSource } from '@agimon-ai/po-network';
import { createDefaultHubFederation } from '@agimon-ai/po-remote';
import { attestationBytes, type FederationOrgClaims } from '@agimon-ai/po-web-security';
import { signEnvelope, type FederationJwk } from '@agimon-ai/po-web-security/deviceProof';
import { expect, vi } from 'vitest';
import type { TestHarness } from 'wrangler';

import { nodeExecutionSource } from '../../../po-cli/src/builders/server/executionSource';
import { placementDatabase } from '../../src/composition/placementDatabase';
import { childRuntime, meshIssuerFetch, type meshExecutionNode } from './meshExecutionNode';

interface ChildOptions {
  server: TestHarness;
  issuer: string;
  owner: { org: string; workspaceId: string; subject: string; token: string; privateKey: KeyObject };
  snapshot: { hosts: { payload: { hostId: string; publicKey: string; enrollmentGeneration?: number } }[] };
  sourceKey: KeyObject;
  request: (request: RelayApplicationRequest) => Promise<Response>;
  node: Awaited<ReturnType<typeof meshExecutionNode>>;
  wire: string[];
}

/** Host A owns the parent and its SQLite journal. Only sealed relay requests reach B. */
export async function assertMeshChild({
  server,
  issuer,
  owner,
  snapshot,
  sourceKey,
  request,
  node,
  wire,
}: ChildOptions) {
  const { org: networkId, workspaceId, subject } = owner;
  const principal = { issuer, subject };
  const parent = { networkId, workspaceId, hostId: 'host-a', sessionId: 'parent' };
  const destination = { networkId, hostId: 'host-b' };
  const hosts = snapshot.hosts.map(({ payload }) => ({
    ...payload,
    enrollmentGeneration: payload.enrollmentGeneration ?? 1,
  }));
  const member = (id: string) => hosts.find((h) => h.hostId === id);
  const self = member(parent.hostId);
  const peer = member(destination.hostId);
  if (!self || !peer) throw new Error('Missing enrolled child host');
  const { revocation_epoch, orgIncarnation, orgRoleRevision, orgRevocationEpoch } = JSON.parse(
    Buffer.from(owner.token.split('.')[1]!, 'base64url').toString(),
  ) as FederationOrgClaims & { revocation_epoch: number };
  const deviceKeyId = 'phone-' + subject;
  const parentGeneration = 3;
  const issuedAt = Date.now();
  const expiresAt = issuedAt + 300_000;
  const grant = signEnvelope(
    owner.privateKey,
    'po/grant/v1',
    {
      ...principal,
      deviceKeyId,
      orgIncarnation,
      orgRoleRevision,
      orgRevocationEpoch,
      revocationEpoch: revocation_epoch,
      networkId,
      workspaceId,
      grantId: 'child-grant',
      callingHostId: self.hostId,
      targetHostId: peer.hostId,
      callingEnrollmentGeneration: self.enrollmentGeneration,
      targetEnrollmentGeneration: peer.enrollmentGeneration,
      issuedAt,
      notBefore: issuedAt,
      expiresAt,
      redelegable: false as const,
      operations: ['execution.probe', 'execution.read', 'execution.observe', 'execution.admit', 'execution.control'],
      constraints: { package: '@agimon-ai/po-network', sessionId: parent.sessionId, parentGeneration },
    },
    nodeWebSecurityCrypto,
  );
  const trust: HubTrustState = {
    owner: principal,
    ownerNetworkId: networkId,
    hostId: self.hostId,
    publicKey: self.publicKey,
    enrollmentGeneration: self.enrollmentGeneration,
    usedProofs: [],
    issuers: [
      {
        issuer,
        jwks: (await (await server.fetch('/api/auth/jwks')).json()) as { keys: FederationJwk[] },
        fetchedAt: issuedAt,
      },
    ],
    pins: [
      {
        person: principal,
        deviceKeyId,
        revocationEpoch: revocation_epoch,
        source: 'qr',
        publicKey: createPublicKey(owner.privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
      },
    ],
  };
  const home = await mkdtemp(join(tmpdir(), 'mesh-parent-'));
  const platform = createNodePlatform({
    homeDirectory: home,
    sessionsRoot: join(home, 'sessions'),
    historyOwnership: createHistoryOwnership(),
  });
  const databaseFile = join(home, 'authority.sqlite');
  // The CLI socket implementation needs Node's URL and stream types, not Worker globals.
  const { cliFederationPlatform } = await import(
    new URL('../../../po-cli/src/builders/server/federation.ts', import.meta.url).href
  );
  const cli: HubFederationPlatform = cliFederationPlatform({
    sqlite: platform.sqlite,
    hub: { workspaces: () => [], session: () => undefined },
    fetch: meshIssuerFetch(server, issuer),
    publicKey: () => self.publicKey,
    attest: (tag: string, fields: readonly string[]) =>
      sign('sha256', attestationBytes(tag, fields), { key: sourceKey, dsaEncoding: 'ieee-p1363' }).toString(
        'base64url',
      ),
  });
  const statuses: number[] = [];
  const hub = createDefaultHubFederation({
    hostCrypto: platform.hostCrypto,
    ...cli,
    databaseFile,
    now: Date.now,
    store: { read: () => trust, save: () => true },
    resolve: async () => undefined,
    network: async () => ({
      hostKey: (id) => member(id)?.publicKey,
      hostEnrollmentGeneration: (id) => member(id)?.enrollmentGeneration,
      request: async () => undefined,
      close: async () => {},
      transport: {
        async request(target, rpc) {
          expect(target).toEqual(destination);
          const response = await request(rpc);
          statuses.push(response.status);
          return response;
        },
      },
    }),
  });
  const model = childRuntime();
  const runtime = await createDirectHarnessRuntime({
    platform,
    cwd: home,
    sessionId: parent.sessionId,
    model: model.model,
    models: model.models,
  });
  const open = async () => fromSqliteDatabase(await platform.sqlite.open(databaseFile, BACKGROUND_CONTEXT));
  let database = await open();
  let placement = await placementDatabase(database);
  const submit = vi.fn(async () => ({ id: crypto.randomUUID() }));
  const approvals = {
    submit,
    registerExecutor: () => () => {},
    checkHookGrants: async () => [true],
    commitHookGrants: async () => true,
  };
  const attemptId = 'child-one';
  const input = {
    attemptId,
    workspaceId,
    delegationId: 'delegated',
    placement: { mode: 'auto' } as const,
    prompt: 'mesh-private-child-canary',
  };
  const mount = async () => {
    const db = createPoDb({ connection: database });
    // A server admits these when it mounts the package. This helper opens the database without mounting it.
    db.admitModels('@agimon-ai/po-federation', federationModels);
    const policy = await nodeExecutionSource(parent, {
      database: scopedNamespace(db.namespace(FEDERATION_DB_PREFIX, { ownerPackage: '@agimon-ai/po-federation' }), db),
      placement,
      networkId,
      coordinator: () => false,
      current: (p) => p.issuer === issuer && p.subject === subject,
      enabled: (crossPerson) => !crossPerson,
      discoveryEnabled: () => true,
      membership: {
        self: () => ({ ...self, owner: principal }),
        roster: async () => ({ hosts: [self, peer].map((h) => ({ ...h, owner: principal })), expiresAt }),
      },
      approvals: () => approvals,
      delegation: {
        database: placement,
        parentGeneration,
        authority: parent.sessionId,
        authorize: async (_, value) =>
          typeof value === 'string'
            ? value === attemptId
            : value.kind === 'child' && value.delegationId === input.delegationId,
        candidates: async () => [destination],
        workId: async () => grant.payload.grantId,
      },
    });
    if (!policy) throw new Error('Missing child policy');
    expect(await policy.workId(destination, 'probe')).toBe(grant.payload.grantId);
    expect(await policy.workId(destination, 'admit', attemptId)).toBe(grant.payload.grantId);
    return createHeadlessChildSessionService({
      cwd: home,
      runtime,
      remoteChild: await createExecutionSource(parent, policy, (r) => hub.executionRequest(r)),
    });
  };
  let service: Awaited<ReturnType<typeof mount>> | undefined;
  try {
    await hub.client.saveGrant(grant.payload.grantId, grant);
    await node.allow({
      workspaceId,
      packageName: grant.payload.constraints.package,
      owner: principal,
      providerHostId: peer.hostId,
      createdAt: issuedAt,
      expiresAt,
      grants: [grant],
    });
    service = await mount();
    node.dropNext();
    expect(await service.remote!.start(input)).toEqual({ state: 'pending', attemptId });
    const lost = node.lost();
    expect(lost).toMatchObject({
      state: 'registered',
      attemptId,
      generation: parentGeneration,
      ref: { kind: 'child', target: { ...destination, workspaceId, sessionId: expect.stringMatching(/^remote-/) } },
    });
    expect(statuses).toContain(503);
    await vi.waitFor(async () => expect(await node.childSettled()).toBe(true), { timeout: 5000 });
    await service.close();
    await database.close();
    await node.restart();
    database = await open();
    placement = await placementDatabase(database);
    service = await mount();
    expect(await service.remote!.read(attemptId)).toEqual(lost);
    expect(await service.remote!.start(input)).toEqual(lost);
    expect(await service.remote!.start({ ...input, prompt: 'changed' })).toMatchObject({ reason: 'conflict' });
    expect(await service.remote!.observe({ attemptId })).toMatchObject({
      events: ['completed'],
      snapshot: JSON.stringify({ state: 'completed', answer: 'shared: answer' }),
    });
    expect(node.childStarts()).toBe(1);
    expect(model.starts()).toBe(0);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(submit.mock.calls)).not.toContain(input.prompt);
    await node.revoke('host-a');
    await expect(service.remote!.observe({ attemptId })).rejects.toThrow('Remote child unavailable');
    expect(statuses.at(-1)).toBe(403);
    expect(wire.join('')).not.toContain(input.prompt);
    expect(wire.join('')).not.toContain('shared: answer');
  } finally {
    await service?.close();
    await runtime.dispose();
    await database.close();
    await hub.close();
    await rm(home, { recursive: true, force: true });
  }
}
