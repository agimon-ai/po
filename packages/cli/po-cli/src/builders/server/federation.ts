import {
  federationEnrollmentGeneration,
  type FederationCapabilities,
  type FederationGrant,
  type FederationRoster,
} from '@agimon-ai/po-core';
import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { FederatedDirectory } from '@agimon-ai/po-core/hubChannel';
import { PO_API_CALLER_HEADERS, PO_API_CALLER_FEDERATION_HEADER } from '@agimon-ai/po-core/packageApi';
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { scopedNamespace, PO_DB_CONTRACT, PO_DB_READINESS_CONTRACT } from '@agimon-ai/po-db';
import { FEDERATION_DB_PREFIX, type FederationModel } from '@agimon-ai/po-federation';
import {
  createFederationTransport,
  decodeRelayRpc,
  NETWORK_ELECTION_TIMING,
  voterChangeFields,
  validateConsentGrants,
  verifyRosterEnrollment,
  type RosterEnrollment,
  type Vote,
} from '@agimon-ai/po-mesh';
import type { PeerHashCrypto } from '@agimon-ai/po-network';
import type { RemoteRuntimeOptions } from '@agimon-ai/po-remote';
import { remoteChatRoute } from '@agimon-ai/po-session/access';
import { isVaultAccountOperation, isVaultMemberOperation, type VaultMemberOperation } from '@agimon-ai/po-vault';
import type { SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import { federationEnvelopeFields } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  fetchFirstOrigin,
  hostOrigins,
  verifyDeviceSignature,
  verifyEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';

import { cliHost } from '../../bin/hostBootstrap';
import { NonVotingNotice } from '../../dataTypes/networkErrors';
import { createNodeNetwork } from './network';
import { ownerDirectorySessions } from './networkDirectory';
import type { connectNetworkRelay } from './networkRelay';

const FEDERATION_OWNER = '@agimon-ai/po-federation';

/** Publish a generation once, even if multiple hosts initialize concurrently. */
export async function openFederationAuthority(scope: Pick<PoServerScopeService, 'resolve'>) {
  const db = scope.resolve(PO_DB_CONTRACT);
  const readiness = scope.resolve(PO_DB_READINESS_CONTRACT);
  if (!db || !readiness) throw new Error('Federation database is not ready.');
  await readiness.ready(FEDERATION_DB_PREFIX, FEDERATION_OWNER);
  if (scope.resolve(PO_DB_CONTRACT) !== db) throw new Error('Federation authority is unavailable.');
  const namespace = scopedNamespace(db.namespace(FEDERATION_DB_PREFIX, { ownerPackage: FEDERATION_OWNER }), db);
  const bound = namespace.query<FederationModel>('federation');
  const row = { singleton: 1, generation: crypto.randomUUID() };
  await bound.db.insert(bound.tables.authority).values(row).onConflictDoNothing();
  const markers = await bound.db.select().from(bound.tables.authority);
  if (!markers[0]?.generation || scope.resolve(PO_DB_CONTRACT) !== db)
    throw new Error('Federation authority is unavailable.');
  return namespace;
}

/** The cloud's own roster host id when its roster entry names no endpoint on the issuer's origin. */
const CLOUD_HOST_ID = 'po-cloud';

/** Capabilities supplied by the CLI, policy and durable stores remain in core. */
/** A host without a committed voter set still syncs; only real roster failures read as refused. */
export function rosterPollNotice(error: unknown): string {
  return error instanceof NonVotingNotice
    ? 'This computer has no voting role in its network yet. It keeps syncing without a vote.'
    : 'Network roster sync refused.';
}

export function cliFederationPlatform(options: {
  mixedRosterTrust?: boolean;
  crossPersonChat?: boolean;
  sealedRelayRpc?: boolean;
  sqlite: PoSqliteService;
  hostCrypto?: PeerHashCrypto;
  fetch: typeof fetch;
  hub: Pick<HeadlessHub, 'workspaces' | 'session'> &
    Partial<Pick<HeadlessHub, 'apiOperation' | 'sessionService' | 'snapshot'>>;
  directoryEnabled?(): boolean;
  crossPersonExecutionEnabled?: () => boolean;
  directoryRecords?(): Parameters<typeof ownerDirectorySessions>[2];
  bindDirectory?(directory: FederatedDirectory): void;
  sessionOperation?(sessionId: string, basePath: string, method: string, path: string): string | undefined;
  emitPaused?: (event: {
    type: 'po/federation/work-paused';
    workId: string;
    grantId: string;
    reason: 'grant-expired' | 'refresh-refused';
  }) => void;
  publicKey(): string | undefined;
  attest(
    tag:
      | 'po/identity-mint/v1'
      | 'po/hub-enrollment/v1'
      | 'po/host-request/v1'
      | 'po/vote/v1'
      | 'po/capabilities/v1'
      | 'po/roster-promise/v1'
      | 'po/roster-vote/v1',
    fields: readonly string[],
  ): string | undefined;
  now?: () => number;
  capabilityRevision?: () => string | number;
  capabilities?: () => Promise<Pick<FederationCapabilities, 'packages' | 'templates'>>;
  onNotice?(message: string): void;
  publicOrigin?(): string | undefined;
  forwardNetwork?(request: Request): Promise<Response>;
  relaySocket?: Parameters<typeof connectNetworkRelay>[0]['socket'];
}): NonNullable<RemoteRuntimeOptions['federationPlatform']> & { crossPersonExecutionEnabled?(): boolean } {
  const now = options.now ?? Date.now;
  return {
    crypto: cliHost.webSecurityCrypto,
    sqlite: options.sqlite,
    crossPersonExecutionEnabled: options.crossPersonExecutionEnabled,
    emitPaused: options.emitPaused,
    async admitFire(request) {
      const sessions = options.hub.sessionService;
      if (!sessions?.prompt) throw new Error('Session prompt unavailable');
      let sessionId = request.sessionId;
      if (sessionId && options.hub.session(sessionId)?.workspaceId !== request.workspaceId)
        throw new Error('Session is not in the destination workspace');
      if (!sessionId) {
        if (!request.cwd) throw new Error('cwd is required for a new session');
        sessionId = (
          await sessions.create({
            workspaceId: request.workspaceId,
            cwd: request.cwd,
            name: request.title,
            sessionProvenance: 'calendar',
            interaction: 'unattended',
          })
        ).sessionId;
      }
      await sessions.prompt(sessionId, request.prompt);
      return sessionId;
    },
    async refreshGrant(grant) {
      const g = grant.payload;
      const issuedAt = Date.now();
      const proof = {
        deviceId: g.deviceKeyId,
        org: g.networkId,
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: crypto.randomUUID(),
        grant,
      };
      // Public identityProofFields wire contract, no dependency on the identity server implementation.
      const signature = options.attest('po/identity-mint/v1', [
        g.issuer,
        g.subject,
        'delegate',
        proof.deviceId,
        proof.org,
        String(proof.issuedAt),
        String(proof.expiresAt),
        proof.nonce,
        '',
        '',
        JSON.stringify(grant),
      ]);
      if (!signature) return undefined;
      const response = await options.fetch(`${g.issuer}/api/auth/delegated-token`, {
        method: 'POST',
        redirect: 'manual',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', origin: g.issuer },
        body: JSON.stringify({ ...proof, signature }),
      });
      if (!response.ok) return undefined;
      const value = (await response.json()) as string | { token?: string };
      const token = typeof value === 'string' ? value : value.token;
      if (typeof token !== 'string') return undefined;
      const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as {
        exp?: number;
      };
      return typeof claims.exp === 'number' ? { token, expiresAt: claims.exp * 1000 } : undefined;
    },
    workspaceExists: (workspaceId) => options.hub.workspaces().some((workspace) => workspace.id === workspaceId),
    validateProviderGrants: (grants, packageName, allowlist) =>
      validateConsentGrants(grants, { packageName, allowlist }),
    fetch: options.fetch,
    publicKey: () => options.publicKey(),
    attest: (tag, fields) => options.attest(tag, fields),
    async network(ports) {
      const state = ports.state();
      const issuer = state.owner?.issuer;
      const networkId = state.ownerNetworkId;
      const issuerPublicKey = state.issuers?.find((pin) => pin.issuer === issuer)?.rosterPublicKey;
      if (!issuer || !networkId || !issuerPublicKey)
        return {
          hostKey: () => undefined,
          request: async (): Promise<Response> => Response.json({ error: 'network_unpinned' }, { status: 401 }),
          close: async () => undefined,
        };
      function sign<T extends { issuedAt: number; expiresAt: number }>(payload: T) {
        const signature = options.attest('po/host-request/v1', federationEnvelopeFields(payload));
        if (!signature) throw new Error('Host signer unavailable');
        return { tag: 'po/host-request/v1' as const, payload, signature };
      }
      async function prepareDelivery(request: Request) {
        if (new URL(request.url).pathname.startsWith('/api/network/')) return ports.prepareNetwork?.(request);
        const caller = await ports.verify(request.clone());
        if (!caller) return undefined;
        const headers = new Headers(request.headers);
        for (const header of PO_API_CALLER_HEADERS) headers.delete(header);
        headers.delete('x-po-token');
        headers.delete('x-po-identity-token');
        headers.delete('x-po-federation-envelope');
        headers.delete('x-po-federation-grant');
        headers.set(PO_API_CALLER_FEDERATION_HEADER, JSON.stringify(caller));
        return async (signal: AbortSignal) => options.forwardNetwork?.(new Request(request, { headers, signal }));
      }
      const verifiedRequests = new Map<string, (signal: AbortSignal) => Promise<Response | undefined>>();
      const enrollments = new WeakMap<FederationRoster, ReturnType<typeof verifyRosterEnrollment>>();
      const network: Awaited<ReturnType<typeof createNodeNetwork>> = await createNodeNetwork({
        sqlite: options.sqlite,
        onNotice: options.onNotice ? (message) => options.onNotice?.(message) : undefined,
        discoverDirectory: options.sealedRelayRpc
          ? async (id, request, signal) => ports.discoverDirectory?.(id, request, signal)
          : undefined,
        directorySessions: () => {
          if (options.directoryEnabled?.() !== true) return [];
          const current = ports.state();
          const { snapshot, workspaces } = options.hub;
          if (
            !snapshot ||
            !options.directoryRecords ||
            !options.hostCrypto ||
            !current.owner ||
            current.ownerNetworkId !== networkId ||
            current.owner.issuer !== issuer ||
            current.owner.subject !== state.owner?.subject
          )
            return [];
          return ownerDirectorySessions(
            { snapshot, workspaces },
            current.owner,
            options.directoryRecords(),
            options.hostCrypto,
          );
        },
        unlink: ports.unlink,
        fetch: options.fetch,
        ...(ports.tailcat === undefined ? {} : { tailcat: ports.tailcat }),
        signHost: (fields) => {
          const signature = options.attest('po/host-request/v1', fields);
          if (!signature) throw new Error('Host signer unavailable');
          return signature;
        },
        capabilities: options.capabilities,
        capabilityRevision: options.capabilityRevision,
        signCapabilities: (payload) => {
          const signature = options.attest('po/capabilities/v1', federationEnvelopeFields(payload));
          if (!signature) throw new Error('Host signer unavailable');
          return { tag: 'po/capabilities/v1', payload, signature };
        },
        databaseFile: ports.databaseFile,
        hostId: ports.hostId,
        networkId,
        trust: {
          issuerPublicKey,
          cloud: { hostId: CLOUD_HOST_ID, issuer, origin: issuer },
          memberDevice: options.mixedRosterTrust
            ? (host, person, keyId, snapshot) => enrollments.get(snapshot)?.(host, person, keyId, snapshot)
            : undefined,
          pinnedDevice: (_hostId, person, keyId) =>
            ports
              .state()
              .pins.find(
                (pin) =>
                  pin.person.issuer === person.issuer &&
                  pin.person.subject === person.subject &&
                  pin.deviceKeyId === keyId,
              )?.publicKey,
        },
        now,
        timing: NETWORK_ELECTION_TIMING,
        signVote: (fields) => {
          const signature = options.attest('po/vote/v1', fields.map(String));
          if (!signature) throw new Error('Host signer unavailable');
          return signature;
        },
        verify: (request) => ports.verify(request),
        signConfiguration: async (tag, fields) => {
          const signature = options.attest(tag, fields);
          if (!signature) throw new Error('Host signer unavailable');
          return signature;
        },
        verifyOwner: async (change, authorization) => {
          const current = ports.state();
          const owner = current.owner;
          const rosterOwner = network.snapshot().members.find((member) => member.role === 'owner')?.principal;
          return (
            !!owner &&
            !!rosterOwner &&
            change.network === networkId &&
            owner.issuer === rosterOwner.issuer &&
            owner.subject === rosterOwner.subject &&
            current.pins.some(
              (pin) =>
                pin.person.issuer === owner.issuer &&
                pin.person.subject === owner.subject &&
                verifyDeviceSignature(
                  pin.publicKey,
                  'po/roster/v1',
                  voterChangeFields(change).map(String),
                  authorization,
                  cliHost.webSecurityCrypto,
                ),
            )
          );
        },
        verifyOwnerRequest: async (request) => {
          const verified = await ports.verify(request);
          if (
            !verified ||
            typeof verified !== 'object' ||
            !('principal' in verified) ||
            !('device' in verified) ||
            !('org' in verified)
          )
            return false;
          if ('via' in verified && verified.via) return false;
          const principal = verified.principal;
          const device = verified.device;
          if (
            !principal ||
            typeof principal !== 'object' ||
            !('issuer' in principal) ||
            !('subject' in principal) ||
            !device ||
            typeof device !== 'object' ||
            !('keyId' in device)
          )
            return false;
          const current = ports.state();
          const owner = current.owner;
          const rosterOwner = network.snapshot().members.find((member) => member.role === 'owner')?.principal;
          return (
            !!owner &&
            !!rosterOwner &&
            verified.org === networkId &&
            principal.issuer === owner.issuer &&
            principal.subject === owner.subject &&
            rosterOwner.issuer === owner.issuer &&
            rosterOwner.subject === owner.subject &&
            current.pins.some(
              (pin) =>
                pin.person.issuer === owner.issuer &&
                pin.person.subject === owner.subject &&
                pin.deviceKeyId === device.keyId,
            )
          );
        },
        peer: {
          sign,
          // A fresh, proof-bound host credential is checked against the live roster below.
          authorize: (token, hostId, id) => network.authorizeHost(token, hostId, id),
          verifyRequest: async (plaintext, hostId) => {
            try {
              const message = decodeRelayRpc(plaintext);
              if (message && !options.sealedRelayRpc) return false;
              if (message?.kind === 'response') {
                const key = network.hostKey(hostId);
                const reply = message.response.payload;
                return (
                  !!key &&
                  reply.hostId === hostId &&
                  reply.networkId === networkId &&
                  verifyEnvelope(key, 'po/host-request/v1', message.response, now(), cliHost.webSecurityCrypto)
                );
              }
              const value: unknown = message?.request ?? JSON.parse(new TextDecoder().decode(plaintext));
              if (
                !value ||
                typeof value !== 'object' ||
                // A malformed or future RPC must never be reinterpreted as a legacy one-way request.
                (!message && ('v' in value || 'kind' in value || 'requestId' in value)) ||
                !('url' in value) ||
                typeof value.url !== 'string' ||
                !('method' in value) ||
                typeof value.method !== 'string' ||
                !('headers' in value) ||
                !Array.isArray(value.headers)
              )
                return false;
              const body = 'body' in value && typeof value.body === 'string' ? value.body : undefined;
              const request = new Request(value.url, { method: value.method, headers: value.headers, body });
              const deliver = await prepareDelivery(request);
              if (!deliver) return false;
              if (verifiedRequests.size >= 128) verifiedRequests.delete(verifiedRequests.keys().next().value!);
              verifiedRequests.set(
                federationDigest(new TextDecoder().decode(plaintext), cliHost.webSecurityCrypto),
                deliver,
              );
              return true;
            } catch {
              return false;
            }
          },
        },
        fetchRoster: async () => {
          const path = `/api/networks/${encodeURIComponent(networkId)}/roster`;
          const issuedAt = now();
          const proof = sign({
            networkId,
            hostId: ports.hostId,
            destination: issuer,
            method: 'GET',
            path,
            nonce: crypto.randomUUID(),
            issuedAt,
            expiresAt: issuedAt + 60_000,
          });
          const response = await options.fetch(`${issuer}${path}`, {
            headers: {
              'x-po-roster-proof': JSON.stringify(proof),
              ...(options.mixedRosterTrust ? { 'x-po-roster-enrollment': '1' } : {}),
            },
            redirect: 'manual',
          });
          if (!response.ok) {
            if ([401, 409, 410].includes(response.status)) {
              const receiptPath = '/api/networks/hub-removal-receipt';
              const receiptAt = now();
              const historicalProof = sign({
                hostId: ports.hostId,
                enrollmentGeneration: state.enrollmentGeneration ?? 1,
                destination: issuer,
                method: 'GET',
                path: receiptPath,
                nonce: crypto.randomUUID(),
                issuedAt: receiptAt,
                expiresAt: receiptAt + 60_000,
              });
              const receipt = await options.fetch(`${issuer}${receiptPath}`, {
                headers: { 'x-po-roster-proof': JSON.stringify(historicalProof) },
                redirect: 'manual',
              });
              if (receipt.ok) {
                const value = await receipt.json();
                if (await ports.acceptRemovalReceipt?.(value)) {
                  if (
                    value &&
                    typeof value === 'object' &&
                    'payload' in value &&
                    value.payload &&
                    typeof value.payload === 'object' &&
                    'voterChange' in value.payload &&
                    value.payload.voterChange === 'pending-quorum'
                  )
                    await network.recordPendingVoterChange();
                }
              }
            }
            throw new Error('Issuer roster unavailable');
          }
          type Snapshot = SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>;
          const reply = (await response.json()) as
            | Snapshot
            | {
                roster: Snapshot;
                enrollment: SignedFederationEnvelope<RosterEnrollment, 'po/roster/v1'>;
              };
          if (!('roster' in reply)) return reply;
          const { roster, enrollment } = reply;
          enrollments.set(
            roster.payload,
            verifyRosterEnrollment(
              enrollment,
              issuerPublicKey,
              {
                issuer,
                networkId,
                epoch: roster.payload.epoch,
                nonce: proof.payload.nonce,
              },
              now(),
              cliHost.webSecurityCrypto,
            ),
          );
          return roster;
        },
        relay: {
          sign,
          socket: options.relaySocket,
          publicOrigin: () => options.publicOrigin?.(),
          signReply: sign,
          deliver: async (plaintext, signal) => {
            const digest = federationDigest(new TextDecoder().decode(plaintext), cliHost.webSecurityCrypto);
            const request = verifiedRequests.get(digest);
            verifiedRequests.delete(digest);
            if (!request) throw new Error('Verified request unavailable');
            return request(signal);
          },
        },
        campaign: () =>
          !!options.publicOrigin?.() ||
          !network
            .snapshot()
            .hosts.some((host) => host.hostId !== ports.hostId && hostOrigins(host.endpoints).length > 0),
        requestVote: async (hostId, proposal) => {
          const host = network.snapshot().hosts.find((entry) => entry.hostId === hostId);
          const origins = hostOrigins(host?.endpoints ?? [], ports.tailcat?.origin(hostId));
          if (!origins.length) return null;
          const path = `/api/networks/${encodeURIComponent(networkId)}/network/coordinator.vote`;
          const body = JSON.stringify(proposal);
          const issuedAt = Date.now();
          const proof = sign({
            networkId,
            hostId: ports.hostId,
            destination: hostId,
            method: 'POST',
            path,
            bodyHash: federationDigest(body, cliHost.webSecurityCrypto),
            nonce: crypto.randomUUID(),
            issuedAt,
            expiresAt: issuedAt + 60_000,
          });
          const response = await fetchFirstOrigin(origins, (origin) =>
            options.fetch(new URL(path, origin), {
              method: 'POST',
              body,
              redirect: 'manual',
              headers: { 'x-po-host-proof': JSON.stringify(proof) },
            }),
          );
          return response.ok ? ((await response.json()) as Vote) : null;
        },
        mutations: new Map(),
      });
      network.startPolling(30_000, (error) => options.onNotice?.(rosterPollNotice(error)));
      void network.sync().catch((error: unknown) => options.onNotice?.(rosterPollNotice(error)));
      // Never infer an account destination from an ordinary host's advertised endpoints.
      /**
       * One signed host request to the account's cloud host for vault operations.
       * Settings reads use hubFederation's C2/C5 delegated request path instead.
       */
      async function accountCall(
        operation: string,
        input: unknown,
        grant?: SignedFederationEnvelope<FederationGrant, 'po/grant/v1'>,
      ): Promise<unknown> {
        const current = ports.state();
        const memberOp = isVaultMemberOperation(operation);
        if (
          (!isVaultAccountOperation(operation) && !memberOp) ||
          (grant !== undefined && !memberOp) ||
          current.owner?.issuer !== issuer ||
          current.ownerNetworkId !== networkId
        )
          return undefined;
        const path = `/api/networks/${encodeURIComponent(networkId!)}/network/${operation}`;
        const payload =
          grant !== undefined
            ? {
                ...(input && typeof input === 'object' && !Array.isArray(input)
                  ? (input as Record<string, unknown>)
                  : {}),
                grant,
              }
            : (input ?? {});
        const body = JSON.stringify(payload);
        const issuedAt = now();
        const proof = sign({
          networkId,
          hostId: ports.hostId,
          destination: CLOUD_HOST_ID,
          method: 'POST',
          path,
          bodyHash: federationDigest(body, cliHost.webSecurityCrypto),
          nonce: crypto.randomUUID(),
          issuedAt,
          expiresAt: issuedAt + 60_000,
        });
        const response = await options.fetch(`${issuer}${path}`, {
          method: 'POST',
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json', 'x-po-host-proof': JSON.stringify(proof) },
        });
        return response.ok ? response.json() : undefined;
      }
      function accountCallWithGrant(
        operation: VaultMemberOperation,
        input: unknown,
        grant: SignedFederationEnvelope<FederationGrant, 'po/grant/v1'>,
      ): Promise<unknown> {
        return accountCall(operation, input, grant);
      }
      const endpoints = (hostId: string) =>
        network.hostKey(hostId)
          ? hostOrigins(
              network.snapshot().hosts.find((host) => host.hostId === hostId)?.endpoints ?? [],
              ports.tailcat?.origin(hostId),
            )
          : [];
      const transport = createFederationTransport({
        hostId: ports.hostId,
        networkId,
        route(id) {
          if (!network.hostKey(id)) return undefined;
          if (endpoints(id).length) return 'direct';
          return options.sealedRelayRpc ? 'relay' : undefined;
        },
        relay: network.requestRelay,
        async local(input, signal) {
          const request = new Request(input.url, { ...input, signal });
          const deliver = await prepareDelivery(request);
          if (!deliver) return new Response('Federation proof required', { status: 401 });
          return (await deliver(signal)) ?? new Response('Hub unavailable', { status: 503 });
        },
        direct(id, input, signal) {
          const target = new URL(input.url);
          return fetchFirstOrigin(endpoints(id), (origin) => {
            const url = new URL(origin);
            url.pathname = target.pathname;
            url.search = target.search;
            return options.fetch(url, { ...input, signal, credentials: 'omit', redirect: 'manual' });
          });
        },
      });
      options.bindDirectory?.(network.sessionDirectory);
      return {
        ...network,
        transport,
        peer: network.network,
        accountCall,
        accountCallWithGrant,
        // Only a verified roster member may use the legacy generation default.
        hostEnrollmentGeneration: (hostId: string) => {
          const host = network.roster()?.hosts.find((entry) => entry.hostId === hostId);
          return host && federationEnrollmentGeneration(host.enrollmentGeneration);
        },
        endpoints,
      };
    },
    async resolve(request) {
      const chat = remoteChatRoute(request.method, new URL(request.url));
      if (chat) {
        if (!options.crossPersonChat && (chat.operation === 'join' || chat.operation === 'post')) return undefined;
        const { workspaceId, sessionId, operation } = chat;
        if (
          !options.hub.workspaces().some((entry) => entry.id === workspaceId && entry.available !== false) ||
          options.hub.session(sessionId)?.workspaceId !== workspaceId
        )
          return undefined;
        return { workspaceId, sessionId, operation: 'chat.' + operation };
      }
      const match = /^\/api\/workspaces\/([^/]+)(?:\/sessions\/([^/]+))?\/plugins\/([a-z][a-z0-9-]*)(?:\/(.*))?$/.exec(
        new URL(request.url).pathname,
      );
      if (!match) return undefined;
      const workspaceId = decodeURIComponent(match[1]);
      const sessionId = match[2] ? decodeURIComponent(match[2]) : undefined;
      if (
        !options.hub.workspaces().some((workspace) => workspace.id === workspaceId) ||
        (sessionId && options.hub.session(sessionId)?.workspaceId !== workspaceId)
      )
        return undefined;
      const path = `/${match[4] ?? ''}`;
      const operation = sessionId
        ? options.sessionOperation?.(sessionId, match[3], request.method, path)
        : options.hub.apiOperation?.({ scope: 'workspace', workspaceId }, match[3], request.method, path);
      if (!operation) return undefined;
      return {
        workspaceId,
        ...(sessionId ? { sessionId } : {}),
        operation,
      };
    },
  };
}
