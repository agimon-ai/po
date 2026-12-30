import { createHash, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromSqliteDatabase } from '@agimon-ai/po-contract/db';
import type { FederationProviderConsent } from '@agimon-ai/po-core';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import { createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createCapabilityManifest } from '@agimon-ai/po-mesh';
import type { FederationOrgClaims } from '@agimon-ai/po-web-security';
import { signEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { expect, vi } from 'vitest';
import type { TestHarness } from 'wrangler';

import { cloudExecutionSource } from '../../src/composition/cloudExecutionSource';
import { EXECUTION_PACKAGE } from '../../src/composition/cloudExecutionTransport';
import type { PoWorkerEnv } from '../../src/composition/poSessionObject';
import type { nodeShellWorkflow } from './nodeShellWorkflow';

interface MeshWorkflow {
  server: TestHarness;
  issuer: string;
  owner: { org: string; workspaceId: string; subject: string; cookie: string; token: string; privateKey: KeyObject };
  providerKey: KeyObject;
  signed: (path: string, method: string, body: unknown) => Promise<Response>;
  node: {
    probe: Awaited<ReturnType<Awaited<ReturnType<typeof nodeShellWorkflow>>['probe']>>;
    allow(consent: FederationProviderConsent): Promise<void>;
    dropNext(): void;
    lost(): ExecutionReceipt | undefined;
    restart(): Promise<void>;
    shellLog(): string;
    revoke(host: 'po-cloud'): Promise<void>;
  };
}

const reads = ['execution.probe', 'execution.read', 'execution.observe'];
const writes = ['execution.admit', 'execution.control'];

async function publish({ server, owner, providerKey }: MeshWorkflow) {
  const now = Date.now();
  const host = { networkId: owner.org, hostId: 'host-b' };
  const manifest = createCapabilityManifest({
    ...host,
    now,
    templates: [],
    packages: [
      {
        name: EXECUTION_PACKAGE,
        version: '1',
        contractFingerprint: 'a'.repeat(64),
        operations: [{ scope: 'workspace', names: [...reads, ...writes] }],
      },
    ],
  });
  const body = JSON.stringify(signEnvelope(providerKey, 'po/capabilities/v1', manifest, nodeWebSecurityCrypto));
  const path = '/api/networks/' + owner.org + '/network/directory.publish';
  const proof = signEnvelope(
    providerKey,
    'po/host-request/v1',
    {
      ...host,
      destination: 'po-cloud',
      method: 'POST',
      path,
      bodyHash: createHash('sha256').update(body).digest('base64url'),
      nonce: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  const response = await server.fetch(path, {
    method: 'POST',
    headers: { 'x-po-host-proof': JSON.stringify(proof) },
    body,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toBe(true);
  return host;
}

/** Real enrolled gateway, issuer and consent routes. Only session-local storage and phone decisions are fixtures. */
export async function meshExecutionSource(options: MeshWorkflow) {
  const { server, issuer, owner, signed, node } = options;
  const { org, workspaceId, subject, cookie } = owner;
  const principal = { issuer, subject };
  const target = await publish(options);
  const created = await server.fetch(issuer + '/api/coordinators', {
    method: 'POST',
    headers: { cookie, 'x-po-org': org, 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const { sessionId } = (await created.json()) as { sessionId: string };
  const { revocation_epoch, orgIncarnation, orgRoleRevision, orgRevocationEpoch } = JSON.parse(
    Buffer.from(owner.token.split('.')[1]!, 'base64url').toString(),
  ) as FederationOrgClaims & { revocation_epoch: number };
  const source = { org, workspaceId, sessionId, parentGeneration: orgIncarnation };
  const env = await server.getWorker<PoWorkerEnv>().getEnv();
  const network = env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(org));
  const session = env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName([org, workspaceId, sessionId].join('/')));
  expect(await network.executionCandidates(source)).toEqual([]);
  const issuedAt = Date.now();
  const grants = [reads, writes].map((operations) =>
    signEnvelope(
      owner.privateKey,
      'po/grant/v1',
      {
        ...principal,
        orgIncarnation,
        orgRoleRevision,
        orgRevocationEpoch,
        revocationEpoch: revocation_epoch,
        deviceKeyId: 'phone-' + subject,
        grantId: crypto.randomUUID(),
        networkId: org,
        workspaceId,
        callingHostId: 'po-cloud',
        targetHostId: target.hostId,
        callingEnrollmentGeneration: 1,
        targetEnrollmentGeneration: 1,
        operations,
        constraints: { package: EXECUTION_PACKAGE, sessionId, parentGeneration: orgIncarnation },
        notBefore: issuedAt,
        issuedAt,
        expiresAt: issuedAt + 86_400_000,
        redelegable: false as const,
      },
      nodeWebSecurityCrypto,
    ),
  );
  const accepted = await signed('/api/network/workspaces/' + workspaceId + '/consents', 'POST', {
    packageName: EXECUTION_PACKAGE,
    providerHostId: target.hostId,
    grants,
  });
  expect(accepted.status, await accepted.clone().text()).toBe(201);
  const { consent } = (await accepted.json()) as { consent: FederationProviderConsent };
  expect(consent.grants).toEqual(grants);
  await node.allow(consent);
  const approvals = {
    submit: vi.fn(async () => ({ id: crypto.randomUUID() })),
    registerExecutor: () => () => {},
    checkHookGrants: async () => [true],
    commitHookGrants: vi.fn(async () => true),
  };
  const dir = mkdtempSync(join(tmpdir(), 'mesh-source-'));
  const open = async () =>
    fromSqliteDatabase(await createNodePlatform().sqlite.open(join(dir, 'placement.sqlite'), BACKGROUND_CONTEXT));
  let database = await open();
  const mount = () =>
    cloudExecutionSource({
      ...source,
      database,
      principal,
      callingHost: { networkId: org, hostId: 'po-cloud' },
      enabled: true,
      current: () => true,
      approvals: () => approvals,
      discoveryAllowed: async () => !!(await session.privateDirectoryFence(org, workspaceId, sessionId, principal)),
      candidates: () => network.executionCandidates(source),
      dispatch: (host, operation, input, grantId, readiness) =>
        network.executionDispatch(source, host, operation, input, grantId, readiness),
    });
  try {
    expect(
      await session.privateDirectoryFence(org, workspaceId, sessionId, principal),
      'private coordinator',
    ).toBeTruthy();
    // The read and write grants must both resolve to the enrolled provider.
    expect(await network.executionCandidates(source)).toMatchObject([{ host: target }, { host: target }]);
    const execution = await mount();
    const request = { ...node.probe, placement: { mode: 'host' as const, target } };
    expect(await execution.readiness(request)).toEqual([
      {
        target: { ...target, workspaceId },
        generation: 1,
        state: 'ready',
        capabilities: [],
        observedAt: expect.any(Number),
        expiresAt: expect.any(Number),
      },
    ]);
    expect(await execution.probe(request)).toEqual([target]);
    const attemptId = 'mesh-shell-launch';
    const input = { ...request, attemptId };
    node.dropNext();
    expect(await execution.admit(input)).toEqual({ state: 'pending', attemptId });
    const original = node.lost();
    expect(original).toMatchObject({
      state: 'registered',
      attemptId,
      ref: { kind: 'workflow', target: { ...target, workspaceId } },
    });
    await database.close();
    await node.restart();
    database = await open();
    const resumed = await mount();
    expect(await resumed.read(attemptId)).toEqual(original);
    expect(await resumed.admit(input)).toEqual(original);
    expect(approvals.commitHookGrants).toHaveBeenCalledOnce();
    expect(node.shellLog()).toBe('proof\n');
    const page = await resumed.observe({ attemptId, limit: 1 });
    expect(page.snapshot).toContain('completed');
    expect(page.events).toHaveLength(1);
    await node.revoke('po-cloud');
    expect(await resumed.readiness(request)).toEqual([]);
    await expect(resumed.observe({ attemptId, cursor: page.cursor })).rejects.toThrow();
  } finally {
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
