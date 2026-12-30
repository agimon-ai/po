import { sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fromSqliteDatabase, sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import type { FederationProviderConsent } from '@agimon-ai/po-core';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { ExecutionReceipt } from '@agimon-ai/po-core/sharedModels';
import { createFederationHomeAccess, type HubFederationPlatform, type HubTrustState } from '@agimon-ai/po-federation';
import { createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createDefaultHubFederation } from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { verifyEnvelope, type FederationJwk } from '@agimon-ai/po-web-security/deviceProof';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { expect, vi } from 'vitest';
import type { TestHarness } from 'wrangler';

import type { NodeChildPolicy } from '../../../po-cli/src/builders/server/childMirror';
import { nodeExecutionDispatcher } from '../../../po-cli/src/builders/server/executionDestination';
import { placementDatabase } from '../../src/composition/placementDatabase';
import { nodeShellWorkflow } from './nodeShellWorkflow';

interface Options {
  networkId: string;
  hostId: string;
  issuer: string;
  ownerSubject: string;
  workspaceId: string;
  hostKey: (id: string) => string | undefined;
  hostEnrollmentGeneration: (id: string) => number | undefined;
  server: TestHarness;
  privateKey: string | Buffer;
  ownerDeviceKey: string;
  deviceKeyId: string;
}

// Only model inference is deterministic. The restricted child Harness, history and quota are real.
export function childRuntime() {
  const model: Model<Api> = {
    id: 'child',
    api: 'test-api',
    provider: 'test',
    name: 'child',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 256,
  };
  const streamSimple = vi.fn<Models['streamSimple']>(() => {
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      model: model.id,
      provider: model.provider,
      timestamp: Date.now(),
      content: [{ type: 'text', text: 'answer' }],
      stopReason: 'stop',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end();
    return stream;
  });
  const models = {
    getModels: () => [model],
    getModel: () => model,
    getAvailable: async () => [model],
    getAuth: vi.fn(),
    streamSimple,
  } as unknown as Models;
  return { model, models, starts: () => streamSimple.mock.calls.length };
}

export function meshIssuerFetch(server: TestHarness, issuer: string): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== issuer || !url.pathname.startsWith('/api/auth/')) throw new Error('Unexpected issuer request');
    // Wrangler rewrites the HTTP origin to localhost. Check the caller's origin before using the native client origin.
    const headers = new Headers(init?.headers);
    if (headers.has('origin')) {
      if (headers.get('origin') !== issuer) throw new Error('Unexpected issuer origin');
      headers.set('origin', 'po://');
    }
    const response = await server.fetch(url.href, {
      method: init?.method,
      headers: Object.fromEntries(headers),
      body: init?.body as string,
      redirect: 'manual',
    });
    return new Response(await response.text(), { status: response.status });
  };
}

export async function meshExecutionNode(options: Options) {
  const {
    networkId,
    hostId,
    issuer,
    ownerSubject,
    workspaceId,
    hostKey,
    hostEnrollmentGeneration,
    deviceKeyId,
    ownerDeviceKey,
  } = options;
  const publicKey = hostKey(hostId);
  const enrollmentGeneration = hostEnrollmentGeneration(hostId);
  if (!publicKey || !enrollmentGeneration) throw new Error('Missing enrolled execution host');
  const owner = { issuer, subject: ownerSubject };
  const dir = await mkdtemp(join(tmpdir(), 'mesh-execution-'));
  const platform = createNodePlatform();
  const databaseFile = join(dir, 'authority.sqlite');
  const authority = await platform.sqlite.open(databaseFile, BACKGROUND_CONTEXT);
  const access = await createFederationHomeAccess(authority);
  const runtime = childRuntime();
  const revoked = new AbortController();
  let childGrant: FederationProviderConsent['grants'][number]['payload'] | undefined;
  const childParent: NodeChildPolicy = {
    privateRoot: join(dir, 'isolated'),
    startsPerHour: 3,
    async approved(id) {
      const g = childGrant;
      if (!g || id !== 'delegated' || revoked.signal.aborted) return;
      const caller = {
        principal: owner,
        org: networkId,
        device: { keyId: deviceKeyId },
        via: { callingHostId: g.callingHostId, grantId: g.grantId },
      };
      const parent = { networkId, hostId: g.callingHostId, workspaceId, sessionId: 'parent' };
      return {
        binding: { caller, parent, destination: { networkId, hostId }, delegationId: id, parentGeneration: 3 },
        policyRevision: 'approved-1',
        runtime,
        revoked: revoked.signal,
        authorize: async () => childGrant === g && !revoked.signal.aborted && Date.now() < g.expiresAt,
        exportAnswer: (answer) => 'shared: ' + answer,
      };
    },
  };
  const trust: HubTrustState = {
    owner,
    ownerNetworkId: networkId,
    hostId,
    publicKey,
    enrollmentGeneration,
    issuers: [
      {
        issuer,
        jwks: (await (await options.server.fetch('/api/auth/jwks')).json()) as { keys: FederationJwk[] },
        fetchedAt: Date.now(),
      },
    ],
    usedProofs: [],
    pins: [{ person: owner, deviceKeyId, publicKey: ownerDeviceKey, revocationEpoch: 0, source: 'qr' }],
  };
  const unexpected = async () => {
    throw new Error('Independent session not enabled');
  };
  async function mount() {
    const db = fromSqliteDatabase(await platform.sqlite.open(join(dir, 'placement.sqlite'), BACKGROUND_CONTEXT));
    const sessionId = 'node-coordinator';
    const workflow = await nodeShellWorkflow(dir, workspaceId, sessionId);
    const stop = new AbortController();
    const execution = nodeExecutionDispatcher({
      childParent,
      database: () => placementDatabase(db),
      owner: () => owner,
      signal: stop.signal,
      capacity: () => true,
      enabled: (crossPerson) => !crossPerson,
      discoveryEnabled: () => true,
      enrollmentGeneration: (host) => hostEnrollmentGeneration(host.hostId),
      recorded: () => false,
      prompt: unexpected,
      mount: (id) =>
        id === workspaceId
          ? {
              sessionId,
              current: () => !stop.signal.aborted,
              start: unexpected,
              admissions: workflow.admissions,
              approvals: {
                submit: async () => ({ id: crypto.randomUUID() }),
                registerExecutor: () => () => {},
                checkHookGrants: async () => [true],
                commitHookGrants: async () => true,
              },
            }
          : undefined,
    });
    let prepare: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['prepareNetwork'];
    const hub = createDefaultHubFederation({
      crypto: nodeWebSecurityCrypto,
      hostCrypto: platform.hostCrypto,
      sqlite: platform.sqlite,
      databaseFile,
      now: Date.now,
      cloudLaunchEnabled: () => true,
      store: { read: () => trust, save: () => true },
      publicKey: () => publicKey!,
      attest: (tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), { key: options.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
          'base64url',
        ),
      resolve: async () => undefined,
      workspaceExists: (id) => id === workspaceId,
      execution,
      fetch: meshIssuerFetch(options.server, issuer),
      network: async (ports) => {
        prepare = (input) => ports.prepareNetwork!(input);
        return { hostKey, hostEnrollmentGeneration, request: async () => undefined, close: async () => {} };
      },
    });
    await hub.verify(new Request('https://node.example/'));
    return {
      workflow,
      async childSettled() {
        return !!(await db.get(
          'SELECT 1 FROM ' +
            sanitizePluginDbPrefix('@agimon-ai/po-network') +
            "_controls WHERE scope LIKE 'child-starts:%' AND applied=1",
        ));
      },
      async fetch(request: Request) {
        const deliver = await prepare!(request);
        return deliver ? deliver(request.signal) : new Response(null, { status: 403 });
      },
      async close() {
        stop.abort();
        await execution.close();
        await hub.close();
        await workflow.close();
        await db.close();
      },
    };
  }
  let node = await mount();
  const probe = await node.workflow.probe('proof.workflow.yml', 'echo proof >> "$HOME/shell.log"');
  let drop = false;
  let lost: ExecutionReceipt | undefined;
  return {
    probe,
    childStarts: runtime.starts,
    childSettled: () => node.childSettled(),
    shellLog: () => readFileSync(join(dir, 'shell.log'), 'utf8'),
    async allow(consent: FederationProviderConsent) {
      const caller = consent.grants[0]?.payload.callingHostId;
      if (!caller || !['host-a', 'po-cloud'].includes(caller)) throw new Error('Unexpected source');
      for (const grant of consent.grants) {
        const g = grant.payload;
        if (
          !verifyEnvelope(ownerDeviceKey, 'po/grant/v1', grant, Date.now(), nodeWebSecurityCrypto) ||
          g.issuer !== issuer ||
          g.subject !== ownerSubject ||
          g.deviceKeyId !== deviceKeyId ||
          g.networkId !== networkId ||
          g.workspaceId !== workspaceId ||
          g.targetHostId !== hostId ||
          g.callingHostId !== caller ||
          g.constraints.package !== '@agimon-ai/po-network' ||
          (caller === 'host-a' && (g.constraints.sessionId !== 'parent' || g.constraints.parentGeneration !== 3))
        )
          throw new Error('Unexpected execution grant');
      }
      await access.share(workspaceId, owner, ['run']);
      await access.consent(
        workspaceId,
        owner,
        caller,
        consent.grants.flatMap((g) => g.payload.operations),
      );
      if (caller === 'host-a')
        childGrant = consent.grants.find((g) => g.payload.operations.includes('execution.admit'))?.payload;
    },
    async revoke(caller: string) {
      await access.consent(workspaceId, owner, caller, []);
      if (caller === 'host-a') revoked.abort();
    },
    dropNext() {
      drop = true;
      lost = undefined;
    },
    lost: () => lost,
    async fetch(request: Request) {
      const response = await node.fetch(request);
      if (drop && response.ok && request.url.endsWith('/admit')) {
        const receipt = (await response.clone().json()) as ExecutionReceipt;
        if (receipt.state === 'registered') {
          lost = receipt;
          drop = false;
          return new Response(null, { status: 503 });
        }
      }
      return response;
    },
    async restart() {
      if (lost?.state === 'registered' && lost.ref.kind === 'workflow') {
        const { runId } = lost.ref.run;
        await vi.waitFor(
          async () =>
            expect(await node.workflow.runs.readState(runId)).toMatchObject({ stage: 'completed', outcome: 'success' }),
          5000,
        );
      }
      await node.close();
      node = await mount();
    },
    async close() {
      await node.close();
      await authority.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
