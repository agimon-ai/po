/// <reference types="@cloudflare/workers-types" />
import { sign } from 'node:crypto';
import path from 'node:path';

import { artifactRoot, createArtifactText, hostArtifactRoot, moveArtifact } from '@agimon-ai/po-artifact/artifactFiles';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { connectRemoteMcpServers } from '@agimon-ai/po-mcp/remoteServers';
import { voteFields, type ConfigurationOperations, type ChangeCertificate, type Lease } from '@agimon-ai/po-mesh';
import { createVaultBroker, VAULT_ACCOUNT_VERSION } from '@agimon-ai/po-vault';
import { attestationBytes } from '@agimon-ai/po-web-security';

import { worker } from '../../src/bin/worker';
import { artifactPath } from '../../src/composition/artifactPath';
import { cloudBrowser, type RenderBrowser } from '../../src/composition/browser';
import { RoutedFileStore } from '../../src/composition/computerFileStore';
import { DoDeadlines } from '../../src/composition/doDeadlines';
import { DO_HOME, DoFileSystem, DoFileStore } from '../../src/composition/doFileSystem';
import { createEdgeModelDependencies, networkProviderAuth } from '../../src/composition/modelDependencies';
import { CloudNetworkStorage } from '../../src/composition/network';
import { orgShelfMutations } from '../../src/composition/orgShelf';
import { PoIdentityObject as IdentityObject } from '../../src/composition/poIdentityObject';
import { PoNetworkObject as NetworkObject } from '../../src/composition/poNetworkObject';
import { PoSessionObject as SessionObject, type PoWorkerEnv } from '../../src/composition/poSessionObject';
import { artifactRoutes, sessionArtifactPrefix } from '../../src/composition/r2FileStore';
import { cloudRemoteMcpServers } from '../../src/composition/remoteMcp';
import { SessionObjectMutations } from '../../src/composition/sessionObjectMutations';
import { cloudVault } from '../../src/composition/vault';

const consoleMessages: string[] = [];
// Observe live generations, not the generated importer table or proposed package list.
const openScope = PoServerScope.open.bind(PoServerScope);
PoServerScope.open = async (...args) => {
  const scope = await openScope(...args);
  const install = scope.install.bind(scope);
  scope.install = async (...input) => {
    const result = await install(...input);
    consoleMessages.push(
      JSON.stringify({
        event: 'test.mount',
        level: scope.level,
        packages: scope.loadedPackages().map(({ packageName }) => packageName),
      }),
    );
    return result;
  };
  return scope;
};
for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    consoleMessages.push(args.map(String).join(' '));
    original(...args);
  };
}

/** Test-only alarm trigger; the alarm handler itself is the production implementation. */
export class PoIdentityObject extends IdentityObject {
  override async registerCloudRosterHost(
    subject: string,
    networkId: string,
    host: { hostId: string; publicKey: string; endpoints?: string[] },
  ) {
    await this.ctx.storage.put('rosterReads', ((await this.ctx.storage.get<number>('rosterReads')) ?? 0) + 1);
    return super.registerCloudRosterHost(subject, networkId, host);
  }
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/api/auth/test-roster-reads')
      return Response.json((await this.ctx.storage.get<number>('rosterReads')) ?? 0);
    if (new URL(request.url).pathname === '/api/auth/test-drain-outbox') {
      await new DoDeadlines(this.ctx.storage).set('outbox', Date.now());
      await this.alarm();
      return Response.json({ overdue: await this.overduePurges(Number(new URL(request.url).searchParams.get('now'))) });
    }
    if (new URL(request.url).pathname === '/api/auth/test-arm-outbox') {
      await new DoDeadlines(this.ctx.storage).set('outbox', Date.now() + 100);
      return Response.json({ armed: true });
    }
    return super.fetch(request);
  }
}
export class PoNetworkObject extends NetworkObject {
  readonly instance = crypto.randomUUID();
  #electionTime = 0;
  #rosterTime = 0;
  protected override rosterNow(): number {
    return this.#rosterTime || Date.now();
  }
  #peerFixture?: { anchor: unknown; history: ChangeCertificate[]; privateKey: string; historyAvailable: boolean };
  protected override async peerRequest(
    network: string,
    hostId: string,
    operation: keyof ConfigurationOperations | 'coordinator.vote' | 'coordinator.lease',
    input: unknown,
  ): Promise<unknown> {
    if (this.#peerFixture && hostId === 'host-a') {
      if (operation === 'configuration.genesis') return this.#peerFixture.anchor;
      if (operation === 'configuration.history')
        return this.#peerFixture.historyAvailable
          ? this.#peerFixture.history.filter(
              (certificate) => certificate.change.epoch > (input as { afterEpoch: number }).afterEpoch,
            )
          : undefined;
      if (operation === 'coordinator.vote') {
        const vote = { ...(input as import('@agimon-ai/po-mesh').Proposal), voter: hostId };
        return {
          ...vote,
          signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(vote).map(String)), {
            key: this.#peerFixture.privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        };
      }
      if (operation === 'coordinator.lease') return true;
    }
    return super.peerRequest(network, hostId, operation, input);
  }
  protected override electionNow(): number {
    return this.#electionTime || Date.now();
  }
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/test/network-probe') {
      const input = (await request.json()) as {
        org: string;
        rosterTime?: number;
        lease?: Lease;
        fail?: boolean;
        expireChallenge?: boolean;
        clearLease?: boolean;
        electionTime?: number;
        tick?: boolean;
        genesis?: unknown;
        issuerPublicKey?: string;
        peerFixture?: { anchor: unknown; history: ChangeCertificate[]; privateKey: string; historyAvailable: boolean };
      };
      if (input.rosterTime !== undefined) this.#rosterTime = input.rosterTime;
      if (input.peerFixture) this.#peerFixture = input.peerFixture;
      if (input.electionTime !== undefined) {
        this.#electionTime = input.electionTime;
        if (input.tick !== false) await this.alarm();
      }
      const storage = new CloudNetworkStorage(this.ctx.storage);
      const adopted =
        input.genesis !== undefined &&
        storage.adoptGenesis(input.org, input.genesis, input.issuerPublicKey ?? '', Date.now());
      if (input.expireChallenge)
        for (const socket of this.ctx.getWebSockets()) {
          const attachment = socket.deserializeAttachment() as { admitted: boolean; expiresAt: number };
          if (!attachment.admitted) socket.serializeAttachment({ ...attachment, expiresAt: Date.now() - 1000 });
        }
      if (input.clearLease) this.ctx.storage.sql.exec('DELETE FROM cloud_network_state WHERE name=?', 'gateway-lease');
      let accepted = false;
      if (input.lease) {
        const rollback = new Error('Injected rollback');
        try {
          accepted = await storage.mutate(input.org, input.lease, Date.now(), () => {
            storage.write('effect', input.lease!.term);
            if (input.fail) throw rollback;
          });
        } catch (error) {
          if (error !== rollback) throw error;
          return Response.json({
            rolledBack: true,
            effect: storage.read('effect'),
            election: storage.election(input.org),
            instance: this.instance,
          });
        }
      }
      return Response.json({
        accepted,
        adopted,
        anchor: storage.read('configuration-anchor'),
        votingReady: !!storage.read('election') && !storage.read('bootstrap-pending'),
        lease: storage.read('gateway-lease'),
        alarmAt: await this.ctx.storage.getAlarm(),
        effect: storage.read('effect'),
        election: storage.read('election') ? storage.election(input.org) : null,
        instance: this.instance,
      });
    }
    return super.fetch(request);
  }
}
export { PoWorkspaceObject } from '../../src/composition/poWorkspaceObject';
export class PoSessionObject extends SessionObject {
  #release?: (action: 'stop' | 'fail') => void;
  #entered = false;
  activationFixture(action: string) {
    if (action === 'arm') {
      const activate = this.serveSession;
      const gate = new Promise<'stop' | 'fail'>((resolve) => {
        this.#release = resolve;
      });
      this.serveSession = async (host, options) => {
        this.serveSession = activate;
        this.#entered = true;
        if ((await gate) === 'fail') throw new Error('activation fixture failed');
        await host.runtime.abort();
        return activate(host, options);
      };
    }
    if (action === 'stop' || action === 'fail') this.#release!(action);
    const sql = this.ctx.storage.sql;
    return {
      entered: this.#entered,
      submissions:
        action === 'inspect'
          ? sql.exec("SELECT id,status,json_extract(record, '$.reason') AS reason FROM submissions").toArray()
          : [],
    };
  }
  crashAfterAdmission() {
    this.ctx.abort('admission crash fixture');
  }
  // A separate DO owns each source journal. The shared shelf uses the network's actual mutation queue.
  async raceShelf(id: string, step: 'write' | 'move' | 'create' | 'read') {
    const org = 'shelf-race';
    const owner = 'orgs/' + org;
    const { storage } = this.ctx;
    const bucket = this.env.PO_ARTIFACTS!;
    const network = this.env.PO_NETWORKS.get(this.env.PO_NETWORKS.idFromName(org));
    const mutations = new SessionObjectMutations(storage, bucket, sessionArtifactPrefix(owner, id), async () => {});
    if (!mutations.ready()) await mutations.recover();
    const routes = artifactRoutes(
      bucket,
      owner,
      id,
      id,
      undefined,
      storage,
      mutations,
      orgShelfMutations(network, org),
    );
    const fs = new DoFileSystem(new RoutedFileStore(new DoFileStore(storage, id), routes), '/');
    const root = hostArtifactRoot(artifactPath, {}, DO_HOME);
    const source = path.posix.join(artifactRoot(artifactPath, id, {}, DO_HOME), 'same.md');
    if (step === 'write') {
      const written = await fs.writeFile(source, id, BACKGROUND_CONTEXT);
      if (!written.ok) throw written.error;
      return;
    }
    if (step === 'read') {
      const left = await fs.exists(source, BACKGROUND_CONTEXT);
      const shelf = await fs.readTextFile(path.posix.join(root, 'same.md'), BACKGROUND_CONTEXT);
      const board = await fs.readTextFile(path.posix.join(root, 'boards/race.canvas.json'), BACKGROUND_CONTEXT);
      const directory = await fs.listDir(path.posix.join(root, 'boards'), BACKGROUND_CONTEXT);
      return {
        source: left.ok && left.value,
        shelf: shelf.ok ? shelf.value : shelf.error.message,
        board: board.ok ? board.value : board.error.message,
        boardFiles: directory.ok ? directory.value.map(({ name }) => name) : [],
      };
    }
    try {
      if (step === 'move')
        await moveArtifact(artifactPath, artifactRoot(artifactPath, id, {}, DO_HOME), root, 'same.md', undefined, fs);
      else await createArtifactText(artifactPath, root, 'boards/race.canvas.json', id, fs);
      return step === 'move' ? 'moved' : 'created';
    } catch (error) {
      return (error as { status?: number }).status ?? String(error);
    }
  }

  #shortSocketLifetime = false;

  shortenSocketLifetimeForTest(): void {
    this.#shortSocketLifetime = true;
  }
  override async coordinatorPrompt(org: string, workspaceId: string, sessionId: string, brief: string): Promise<void> {
    if (brief === 'cloud-prompt-failure-proof') throw new Error('Injected initial prompt failure');
    return super.coordinatorPrompt(org, workspaceId, sessionId, brief);
  }
  protected override socketLifetimeMs(): number {
    return this.#shortSocketLifetime ? 2_000 : super.socketLifetimeMs();
  }
}
export { PoOwnerObject } from '../../src/composition/poOwnerObject';

/** Test-only TLS termination, because the local harness dispatches HTTP even for HTTPS inputs. */
export const cloudTestWorker: ExportedHandler<PoWorkerEnv> = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/test/short-socket-lifetime') {
      const { org, workspaceId, sessionId } = (await request.json()) as {
        org: string;
        workspaceId: string;
        sessionId: string;
      };
      const sessions = env.PO_SESSIONS as unknown as DurableObjectNamespace<PoSessionObject>;
      await sessions.get(sessions.idFromName(`${org}/${workspaceId}/${sessionId}`)).shortenSocketLifetimeForTest();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/test/crash-session') {
      const sessions = env.PO_SESSIONS as unknown as DurableObjectNamespace<PoSessionObject>;
      const session = sessions.get(sessions.idFromName(await request.text()));
      const action = url.searchParams.get('action');
      if (action) return Response.json(await session.activationFixture(action));
      try {
        await session.crashAfterAdmission();
      } catch (error) {
        if (String(error).includes('admission crash fixture')) return new Response(null, { status: 204 });
        throw error;
      }
      return new Response(null, { status: 500 });
    }
    if (url.pathname === '/test/console') return Response.json(consoleMessages);
    // A Calendar wake boots with no starter header; its refusal is read here, since one thrown across RPC to the
    // test process arrives as a harness error instead.
    // Two session objects' file systems over one bucket, each moving its own `same.md` onto one shelf name at once.
    if (url.pathname === '/test/shelf-race') {
      const sessions = env.PO_SESSIONS as unknown as DurableObjectNamespace<PoSessionObject>;
      const race = (step: Parameters<PoSessionObject['raceShelf']>[1]) =>
        Promise.all(['race-a', 'race-b'].map((id) => sessions.get(sessions.idFromName(id)).raceShelf(id, step)));
      await race('write');
      const moves = await race('move');
      const creates = await race('create');
      const reads = await race('read');
      return Response.json({
        moves,
        creates,
        sources: reads.map((row) => row && typeof row === 'object' && row.source),
        ...(reads[0] && typeof reads[0] === 'object' ? reads[0] : {}),
      });
    }
    // The call a session's calendar namespace makes, made here so the test process holds no stub to the org's object.
    if (url.pathname === '/test/calendar-call') {
      const input = (await request.json()) as {
        caller: { org: string };
        request: Parameters<NetworkObject['calendarCall']>[1];
      };
      const network = env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(input.caller.org));
      return Response.json(await network.calendarCall(input.caller as never, input.request));
    }
    if (url.pathname === '/test/calendar-wake') {
      const caller = (await request.json()) as { org: string; workspaceId: string; sessionId: string };
      const session = env.PO_SESSIONS.get(
        env.PO_SESSIONS.idFromName(`${caller.org}/${caller.workspaceId}/${caller.sessionId}`),
      );
      try {
        await session.calendarWake(caller);
        return Response.json({ woke: true });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (url.pathname === '/test/coordinator') {
      const input = (await request.json()) as {
        org: string;
        workspaceId: string;
        sessionId: string;
        action: string;
        to?: string;
        message?: string;
        request?: { name: string; brief: string; workspaceId?: string };
      };
      const network = env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(input.org));
      try {
        if (input.action === 'assistant') {
          const { org, workspaceId, sessionId } = input;
          const session = env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName([org, workspaceId, sessionId].join('/')));
          return session.fetch(
            'https://test.invalid/api/workspaces/' + workspaceId + '/sessions/' + sessionId + '/bot',
            {
              headers: { 'x-po-session-id': sessionId, 'x-po-cloud-org': org, 'x-po-cloud-workspace': workspaceId },
            },
          );
        }
        if (input.action === 'prepare') {
          const prepared = await env.PO_SESSIONS.get(
            env.PO_SESSIONS.idFromName(`${input.org}/${input.workspaceId}/${input.sessionId}`),
          ).prepareCoordinatorRole(input.org, input.workspaceId, input.sessionId, input.message!);
          return Response.json({ prepared });
        }
        if (input.action === 'reserveRemote')
          return Response.json(
            await network.coordinatorReserveRemoteStart(input.org, input.workspaceId, input.sessionId, {
              ...input.request!,
              attemptId: input.message!,
            }),
          );
        if (input.action === 'start')
          return Response.json(
            await network.coordinatorStartSession(input.org, input.workspaceId, input.sessionId, input.request!),
          );
        const result =
          input.action === 'members'
            ? await network.coordinatorPeers(input.org, input.workspaceId, input.sessionId)
            : input.action === 'read'
              ? await network.coordinatorReadPeer(input.org, input.workspaceId, input.sessionId, input.to!)
              : await network.coordinatorSendPeer(
                  input.org,
                  input.workspaceId,
                  input.sessionId,
                  input.to!,
                  input.message!,
                );
        return Response.json(result ?? { sent: true });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 403 });
      }
    }
    if (url.pathname === '/test/network-probe') {
      const input = (await request.clone().json()) as { org: string };
      return env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(input.org)).fetch(request);
    }
    if (url.pathname === '/test/mcp-check') {
      const input = (await request.json()) as {
        org: string;
        workspaceId: string;
        sessionId: string;
        flag?: string;
        connect?: boolean;
      };
      const tenant = { org: input.org, workspaceId: input.workspaceId };
      const service = cloudRemoteMcpServers({ ...env, PO_CLOUD_MCP: input.flag }, tenant, input.sessionId);
      if (!service) return Response.json({ bound: false });
      if (input.connect) {
        // A faked URL MCP server behind the production policy and the session's org vault: it records the
        // authorization header each request carried and answers just enough JSON-RPC to list one tool.
        const authorization: string[] = [];
        const fake = async (target: RequestInfo | URL, init?: RequestInit) => {
          const call = new Request(target, init);
          authorization.push(call.headers.get('authorization') ?? '');
          const body = (await call.json()) as { id?: number; method: string; params?: { protocolVersion?: string } };
          if (body.id === undefined) return new Response(null, { status: 202 });
          const result =
            body.method === 'initialize'
              ? {
                  protocolVersion: body.params?.protocolVersion,
                  capabilities: { tools: {} },
                  serverInfo: { name: 'fake', version: '1.0.0' },
                }
              : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] };
          return Response.json({ jsonrpc: '2.0', id: body.id, result });
        };
        const scoped = createVaultBroker(cloudVault(env, tenant, input.sessionId)!).session(
          async () => ({ profile: { id: 'default' }, generation: 1 }),
          () => request.signal.throwIfAborted(),
        );
        const connection = await connectRemoteMcpServers(
          { ...service, fetch: fake as typeof fetch },
          request.signal,
          undefined,
          () => scoped.mcp,
        );
        const tools = connection.sessionTools.snapshot().map((tool) => tool.piName);
        await connection.close();
        return Response.json({ failures: connection.failures, tools, authorization });
      }
      try {
        return Response.json({
          bound: true,
          blockedHosts: service.blockedHosts,
          servers: await service.load(request.signal),
        });
      } catch (error) {
        return Response.json({ bound: true, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (url.pathname === '/test/vault-check') {
      const input = (await request.json()) as {
        org: string;
        workspaceId: string;
        sessionId: string;
        op: 'get' | 'put' | 'delete' | 'raw';
        namespace: string;
        key: string;
        value?: import('@agimon-ai/po-vault').VaultValue;
        expectRevision?: number | null;
      };
      const tenant = { org: input.org, workspaceId: input.workspaceId };
      // The raw org-object answer, so a test can see why the session-side vault said `unavailable`.
      if (input.op === 'raw') {
        try {
          return Response.json(
            await (
              env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(input.org)) as unknown as Pick<
                NetworkObject,
                'sessionVault'
              >
            ).sessionVault(input.org, input.workspaceId, input.sessionId, 'vault.get', {
              version: VAULT_ACCOUNT_VERSION,
              namespace: input.namespace,
              key: input.key,
            }),
          );
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : String(error) });
        }
      }
      const vault = cloudVault(env, tenant, input.sessionId);
      if (!vault) return Response.json({ bound: false });
      const options = input.expectRevision === undefined ? undefined : { expectRevision: input.expectRevision };
      try {
        if (input.op === 'get') return Response.json({ record: (await vault.get(input.namespace, input.key)) ?? null });
        if (input.op === 'put')
          return Response.json({ record: await vault.put(input.namespace, input.key, input.value ?? null, options) });
        await vault.delete(
          input.namespace,
          input.key,
          typeof input.expectRevision === 'number' ? { expectRevision: input.expectRevision } : undefined,
        );
        return Response.json({ deleted: true });
      } catch (error) {
        return Response.json({ code: (error as { code?: string }).code, message: (error as Error).message });
      }
    }
    if (url.pathname === '/test/browser-check') {
      const input = (await request.json()) as { org: string; workspaceId: string; sessionId: string; flag?: string };
      // A faked Browser Rendering session: one blank page. Policy and quota are the production code.
      let launches = 0;
      const fake: RenderBrowser = {
        connected: true,
        newPage: async () => ({
          setRequestInterception: async () => {},
          on: () => {},
          setViewport: async () => {},
          setJavaScriptEnabled: async () => {},
          emulateMediaFeatures: async () => {},
          setContent: async () => {},
          goto: async () => ({ status: () => 200 }),
          url: () => 'https://example.com/',
          title: async () => 'Example',
          content: async () => '<p>Example</p>',
          evaluate: async () => 'Example text',
          screenshot: async () => 'iVBORw0KGgo=',
          close: async () => {},
        }),
      };
      const browser = cloudBrowser(
        { ...env, PO_CLOUD_WEB: input.flag, BROWSER: {} as Fetcher },
        { org: input.org, workspaceId: input.workspaceId },
        input.sessionId,
        async () => {
          launches += 1;
          return fake;
        },
      );
      if (!browser) return Response.json({ bound: false });
      const attempt = async (target: string) => {
        try {
          return { text: (await browser.fetchPage(target)).text };
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      };
      return Response.json({
        bound: true,
        page: await attempt('https://example.com/'),
        ownZone: await attempt('https://cloud.test/api/workspaces'),
        launches,
      });
    }
    if (url.pathname === '/test/browser-slot') {
      const input = (await request.json()) as { org: string; workspaceId: string; sessionId: string; open: boolean };
      const network = env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(input.org));
      try {
        return Response.json(
          await network.sessionUsageOpen(input.org, input.workspaceId, input.sessionId, 'browser', input.open),
        );
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (url.pathname === '/test/key-check') {
      const input = (await request.json()) as { org: string; workspaceId: string; sessionId: string; expected: string };
      // The session's view: the default model from the org owner, then the per-request auth for its provider.
      const owner = networkProviderAuth(env, input, input.sessionId);
      const dependencies = await createEdgeModelDependencies(env, owner)();
      const resolved = await dependencies.resolveModel({});
      const { auth } = await owner.resolveAuth(resolved.model.provider);
      return Response.json({ matches: auth?.auth.apiKey === input.expected, provider: resolved.model.provider });
    }
    url.protocol = 'https:';
    const forwarded = new Request(url, request);
    // The harness also rewrites literal origins inside headers. Carry the exact signed bytes
    // through a test-only base64 header, then restore the production header at TLS termination.
    const envelope = forwarded.headers.get('x-test-envelope');
    if (envelope) forwarded.headers.set('x-po-envelope', atob(envelope));
    forwarded.headers.delete('x-test-envelope');
    const name = forwarded.headers.get('x-test-crash-before-ack');
    forwarded.headers.delete('x-test-crash-before-ack');
    const response = await worker.fetch!(forwarded as Parameters<NonNullable<typeof worker.fetch>>[0], env, ctx);
    if (!name || response.status !== 200) return response;
    // Consume the committed acknowledgement here, never at the client.
    const { receiptId } = (await response.json()) as { receiptId: string };
    const sessions = env.PO_SESSIONS as unknown as DurableObjectNamespace<PoSessionObject>;
    const session = sessions.get(sessions.idFromName(name));
    const { entered, submissions } = await session.activationFixture('inspect');
    if (!entered || submissions.length !== 1 || submissions[0]?.id !== Number(receiptId)) {
      throw new Error('Expected one committed submission during activation');
    }
    try {
      await session.crashAfterAdmission();
    } catch (error) {
      if (String(error).includes('admission crash fixture')) return new Response(null, { status: 502 });
      throw error;
    }
    throw new Error('Expected session crash');
  },
};
export { cloudTestWorker as default };
