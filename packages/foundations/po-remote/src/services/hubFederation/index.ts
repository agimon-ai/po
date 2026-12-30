import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { GLOBAL_SETTINGS_READ_OPERATION } from '@agimon-ai/po-core';
import { federationEnrollmentGeneration } from '@agimon-ai/po-core';
import type {
  FederationEnvelope,
  FederationProviderConsent,
  PoFederationClient,
  FederationFireRequest,
  FederationFireOutcome,
  FederationFireReceipt,
  FederationHubUnlinkReason,
} from '@agimon-ai/po-core';
import type { CallerAccess, HostTeam } from '@agimon-ai/po-core/packageApi';
import {
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';
import {
  createFederationFeedStore,
  federationNamespace,
  createHubFederationBoundary,
  createFederationGrantStore,
  createFederationHomeAccess,
  createFederationAdmissions,
  federationPartialResults,
} from '@agimon-ai/po-federation';
import type { FederationTailcatPeers, HubFederationPlatform } from '@agimon-ai/po-federation';
import type { HubTrustState } from '@agimon-ai/po-federation';
import { remoteChatNeed } from '@agimon-ai/po-session/access';
import { FEDERATION_FRESHNESS, federationEnvelopeFields, validOrgClaims } from '@agimon-ai/po-web-security';
import {
  createFederationIssuerHttp,
  federationDigest,
  fetchFirstOrigin,
  hostOrigins,
  verifyEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';
import type { FederationCaller, FederationConsentGrant } from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Exit, Scope } from 'effect';

import { HubFederationError } from '../../dataTypes/HubFederationError';
import { createHubDeviceTrust, createHubQrEnrollment } from '../hubDeviceTrust';
import { authorityQueries } from './authority';
import { directoryGrant, directoryInput, directoryOperation, directoryPackage, directoryRoute } from './directory';
import {
  verifiedExecutionDeadline,
  executionGrant,
  executionRoute,
  type ExecutionRequest,
  type ExecutionRollout,
} from './execution';

/** Owned-host Calendar pair grants: Calendar-only, host-to-host, no workspace. Mirrors the Calendar package's names. */
const PAIR_PACKAGE = '@agimon-ai/po-calendar';
const PAIR_OPERATIONS = ['list', 'get', 'update', 'action'] as const;
const PAIR_ROUTE = /^\/api\/network\/calendar-host-pair\/(consents|list|get|update|action)(?:\/([^/]+)\/([^/]+))?$/;
const pairOperation = (name: string) => `calendar.host-pair.${name}`;
const pairWorkId = (targetHostId: string) => `host-pair/${targetHostId}`;
/** Exact shape only: both constraints, only pair operations, never a workspace or a re-delegation. */
const exactPairGrant = (grant: import('@agimon-ai/po-core').FederationGrant) =>
  grant.workspaceId === '' &&
  grant.redelegable === false &&
  Object.keys(grant.constraints).length === 2 &&
  grant.constraints.package === PAIR_PACKAGE &&
  grant.constraints.scope === 'host-pair' &&
  Array.isArray(grant.operations) &&
  grant.operations.length > 0 &&
  grant.operations.every((name) => PAIR_OPERATIONS.some((op) => name === pairOperation(op)));

/**
 * Host-scoped operations the owner may call directly, traced from every route that reaches `authorize` with an
 * empty workspace: the network router's user-proof operations and the settings consent route. Anything else is denied.
 */
const OWNER_HOST_OPERATIONS: readonly string[] = Object.freeze([
  'voters',
  'roster.read',
  'roster.apply',
  'coordinator.vote',
  'coordinator.lease',
  'coordinator.mutate',
  'settings-consent',
  'host-pair-consent',
]);

/** Default own-hub boundary, enabled only by a durable claim and pinned issuer. */
export function createDefaultHubFederation(
  ports: HubFederationPlatform &
    ExecutionRollout & {
      cloudLaunchEnabled?(): boolean;
      hostCrypto: PoHostCryptoService;
      store: {
        read(): HubTrustState;
        save(state: HubTrustState): boolean | Promise<boolean>;
      };
      databaseFile: string;
      now(): number;
      runEffect?: <A, E>(work: Effect.Effect<A, E>) => Promise<A>;
      /** Revoke account-bound reconnect registrations, never local files or sessions. */
      removedEnrollment?(owner: import('@agimon-ai/po-core').FederationPrincipal, generation: number): Promise<void>;
      /** Tailcat links to same-owner peers, owned by the remote runtime. */
      tailcat?: FederationTailcatPeers;
    },
) {
  let opened: Promise<Awaited<ReturnType<typeof open>>> | undefined;
  let retiring: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  /**
   * The team of this host's owner, as the sign-in server running here lists it: undefined when the host is
   * unclaimed or its owner signed in somewhere else, `loading` while the team cannot be named.
   */
  const ownerTeam = (): HostTeam | 'loading' | undefined => {
    const state = ports.store.read();
    return state.owner && state.ownerNetworkId ? ports.team?.(state.owner) : undefined;
  };
  /** Set while this host admits a team: its owner's team has more than one person. Otherwise it is a personal host. */
  const hostTeam = (): HostTeam | 'loading' | undefined => {
    const team = ownerTeam();
    return team === 'loading' || (team !== undefined && team.size > 1) ? team : undefined;
  };
  let activeHostRequests: Omit<import('@agimon-ai/po-core/modelGateway').HostRequests, 'machineName'> | undefined;
  async function open() {
    const generation = ports.runEffect ? Scope.makeUnsafe() : undefined;
    const runEffect = ports.runEffect;
    const publicKey = ports.publicKey();
    if (!publicKey) throw new Error('The pinned host key is unavailable');
    const state = ports.store.read();
    // The pre-claim host identity is its existing physically pinned QR key.
    const hostId = state.hostId ?? publicKey;
    if (state.publicKey && state.publicKey !== publicKey) throw new Error('Host key changed');
    const openDatabase = () => ports.sqlite.open(ports.databaseFile, BACKGROUND_CONTEXT);
    const source = ports.openAuthority
      ? await ports.openAuthority(ports.databaseFile)
      : generation && runEffect
        ? await runEffect(
            Effect.acquireRelease(
              Effect.tryPromise({
                try: openDatabase,
                catch: (cause) => new HubFederationError({ cause }),
              }),
              (value) => Effect.promise(() => value.close()),
            ).pipe(Scope.provide(generation)),
          )
        : await openDatabase();
    const close = async () => {
      if (generation && runEffect) await runEffect(Scope.close(generation, Exit.void));
      else {
        try {
          await network?.close();
        } finally {
          if (!ports.openAuthority && 'close' in source) await source.close();
        }
      }
    };
    let network: Awaited<ReturnType<NonNullable<HubFederationPlatform['network']>>> | undefined;
    try {
      const database = await federationNamespace(source);
      const storedFeed = await createFederationFeedStore(database);
      const feed = {
        ...storedFeed,
        async saveFeed(issuer: string, state: import('@agimon-ai/po-web-security/deviceProof').FederationFeedState) {
          await storedFeed.saveFeed(issuer, state);
          const owner = ports.store.read().owner;
          if (
            owner?.issuer === issuer &&
            state.records.some((row) => row.subject === owner.subject && row.deviceId === null && row.epoch === null)
          )
            await unlink('account-deleted');
        },
      };
      const queries = authorityQueries(database);
      const clearAuthority = () => database.transaction((tx) => authorityQueries(tx).clear());
      const pairGrant = async (calling: string, target: string) => {
        const [row] = await queries.pair(calling, target);
        return row ? (JSON.parse(row.grant_json) as FederationEnvelope<'po/grant/v1'>) : undefined;
      };
      const consents = async (workspaceId: string): Promise<FederationProviderConsent[]> =>
        (await queries.consents(workspaceId)).map((row) => JSON.parse(row.record_json) as FederationProviderConsent);
      const sign = <T extends import('@agimon-ai/po-web-security').FederationValidity>(
        tag: 'po/hub-enrollment/v1' | 'po/host-request/v1',
        payload: T,
      ) => {
        const signature = ports.attest(tag, federationEnvelopeFields(payload));
        if (!signature) throw new Error('Host signing unavailable');
        return { tag, payload, signature };
      };
      const deviceKeyProof = async (origin: string, keyId: string) => {
        const now = ports.now();
        return {
          ...sign('po/host-request/v1', {
            issuer: origin,
            hostId,
            keyId,
            issuedAt: now,
            expiresAt: now + 60_000,
            nonce: crypto.randomUUID(),
          }),
          tag: 'po/host-request/v1' as const,
        };
      };
      const issuer = async (origin: string) => ports.store.read().issuers?.find((pin) => pin.issuer === origin);
      const http = createFederationIssuerHttp({
        ...feed,
        fetch: ports.fetch,
        now: () => ports.now(),
        issuer,
        deviceKeyProof,
      });
      const trust = createHubDeviceTrust({
        hostCrypto: ports.hostCrypto,
        crypto: ports.crypto,
        hostId,
        publicKey,
        now: () => ports.now(),
        store: ports.store,
        // This bootstrap fetch is invoked only AFTER a locally pinned-device claim signature passes.
        fetchIssuer: async (origin) =>
          createFederationIssuerHttp({
            ...feed,
            fetch: ports.fetch,
            now: () => ports.now(),
            issuer: async (candidate) => (candidate === origin ? { issuer: origin, jwks: { keys: [] } } : undefined),
          }).fetchJwks(origin),
        accountDevice: async (person, keyId) => {
          if (!(await issuer(person.issuer))) {
            const local = ports.store
              .read()
              .pins.find(
                (pin) =>
                  pin.deviceKeyId === keyId &&
                  pin.person.issuer === person.issuer &&
                  pin.person.subject === person.subject,
              );
            return local
              ? {
                  publicKey: local.publicKey,
                  revoked: false,
                  revocationEpoch: local.revocationEpoch,
                  trust: 'hub' as const,
                }
              : undefined;
          }
          const authority = await http.checkAuthority(person, keyId, await http.lookupDevice(person, keyId));
          const currentFeed = await feed.feed(person.issuer);
          const recoveredAt = currentFeed.records.reduce(
            (latest, row) =>
              row.subject === person.subject && row.epoch === authority.revocationEpoch
                ? Math.max(latest, row.createdAt)
                : latest,
            0,
          );
          return authority.trust
            ? {
                publicKey: authority.devicePublicKey,
                revoked: authority.deviceRevoked,
                revocationEpoch: authority.revocationEpoch,
                trust: authority.trust,
                recoveredAt,
              }
            : undefined;
        },
      });
      const access = await createFederationHomeAccess(database);
      const paused = new Map<string, 'grant-expired' | 'refresh-refused'>();
      const grants = await createFederationGrantStore(database, {
        now: () => ports.now(),
        current: (grant) =>
          !network?.hostEnrollmentGeneration ||
          (network.hostEnrollmentGeneration(grant.payload.callingHostId) ===
            federationEnrollmentGeneration(grant.payload.callingEnrollmentGeneration) &&
            network.hostEnrollmentGeneration(grant.payload.targetHostId) ===
              federationEnrollmentGeneration(grant.payload.targetEnrollmentGeneration)),

        refresh: async (grant) =>
          ports.store.read().issuers?.some((pin) => pin.issuer === grant.payload.issuer)
            ? ports.refreshGrant?.(grant)
            : undefined,
        emit: (event) => {
          paused.set(event.workId, event.reason);
          ports.emitPaused?.(event);
        },
      });
      const admissions = await createFederationAdmissions(database, {
        hostId,
        now: () => ports.now(),
        admit: async (request) => {
          if (!ports.admitFire) throw new Error('Session admission unavailable');
          return ports.admitFire(request);
        },
      });
      async function unlink(_reason: FederationHubUnlinkReason) {
        const current = ports.store.read();
        if (_reason === 'host-removed') {
          if (!current.owner) return;
          await ports.removedEnrollment?.(current.owner, federationEnrollmentGeneration(current.enrollmentGeneration));
          await network?.unlink?.();
          await clearAuthority();
        }
        if (
          !(await ports.store.save({
            ...current,
            unlinkedOwner: current.owner ?? current.unlinkedOwner,
            owner: undefined,
            ownerNetworkId: undefined,
            issuers: [],
            ...(_reason === 'host-removed' && current.owner
              ? {
                  enrollmentGeneration: federationEnrollmentGeneration(current.enrollmentGeneration),
                  pins: current.pins.filter(
                    (pin) =>
                      pin.person.issuer !== current.owner!.issuer || pin.person.subject !== current.owner!.subject,
                  ),
                  removedEnrollments: [
                    ...(current.removedEnrollments ?? []).filter(
                      (row) => row.issuer !== current.owner!.issuer || row.subject !== current.owner!.subject,
                    ),
                    {
                      ...current.owner,
                      generation: federationEnrollmentGeneration(current.enrollmentGeneration),
                    },
                  ],
                }
              : {}),
          }))
        )
          throw new Error('Hub unlink could not persist');
        if (_reason !== 'host-removed') await network?.unlink?.();
        await clearAuthority();
        paused.clear();
      }
      async function acceptRemovalReceipt(input: unknown): Promise<boolean> {
        const receipt = input as FederationEnvelope<'po/hub-removal-receipt/v1'>;
        const current = ports.store.read();
        const payload = receipt?.payload;
        const removal = payload?.removal;
        const p = removal?.payload;
        const issuerKey = current.issuers?.find((pin) => pin.issuer === current.owner?.issuer)?.rosterPublicKey;
        const device = current.pins.find(
          (pin) =>
            pin.deviceKeyId === p?.deviceKeyId &&
            pin.person.issuer === current.owner?.issuer &&
            pin.person.subject === current.owner?.subject,
        );
        if (
          !current.owner ||
          !payload ||
          !p ||
          !issuerKey ||
          !device ||
          p.issuer !== current.owner.issuer ||
          p.subject !== current.owner.subject ||
          p.hostId !== hostId ||
          p.hostPublicKey !== publicKey ||
          !federationEnrollmentGeneration(p.enrollmentGeneration) ||
          federationEnrollmentGeneration(p.enrollmentGeneration) !==
            federationEnrollmentGeneration(current.enrollmentGeneration) ||
          !Number.isSafeInteger(payload.removedAt) ||
          payload.removedAt !== payload.issuedAt ||
          payload.removedAt > ports.now() + FEDERATION_FRESHNESS.clockSkew ||
          !['pending-quorum', 'not-required'].includes(payload.voterChange) ||
          !Array.isArray(p.changes) ||
          !verifyEnvelope(
            issuerKey,
            'po/hub-removal-receipt/v1',
            receipt,
            Math.min(ports.now(), payload.expiresAt - FEDERATION_FRESHNESS.clockSkew - 1),
            ports.crypto,
          ) ||
          !verifyEnvelope(device.publicKey, 'po/hub-removal/v1', removal, payload.removedAt, ports.crypto)
        )
          return false;
        await unlink('host-removed');
        return true;
      }
      async function permitsDirectory(
        caller: FederationCaller,
        workspace: string,
        grant: FederationConsentGrant,
        body: unknown,
      ) {
        const state = ports.store.read();
        const pin = trust.pinnedDevice(caller.principal, caller.device.keyId);
        if (
          !caller.via ||
          !network?.directoryResponse ||
          !network.hostEnrollmentGeneration ||
          !pin ||
          closing ||
          retiring ||
          !state.owner ||
          state.owner.issuer !== caller.principal.issuer ||
          state.owner.subject !== caller.principal.subject ||
          state.ownerNetworkId !== grant.networkId ||
          grant.targetHostId !== hostId ||
          grant.deviceKeyId !== caller.device.keyId ||
          pin.revocationEpoch !== (grant.revocationEpoch ?? 0) ||
          ports.now() >= grant.expiresAt ||
          ports.now() < grant.notBefore ||
          network.hostEnrollmentGeneration(grant.callingHostId) !==
            federationEnrollmentGeneration(grant.callingEnrollmentGeneration) ||
          network.hostEnrollmentGeneration(hostId) !==
            federationEnrollmentGeneration(grant.targetEnrollmentGeneration) ||
          !directoryInput(grant, body) ||
          !(await ports.workspaceExists?.(workspace)) ||
          !(await trust.canControl(caller.principal, caller.device.keyId))
        )
          return false;
        return access.permits(caller, workspace, 'view', directoryOperation, { ...grant, constraints: {} });
      }
      function executionPeers(grant: FederationConsentGrant, provider: string) {
        const roster = network?.roster?.();
        if (!roster || !(roster.expiresAt > ports.now())) return false;
        const matches = (id: string, subject: string, generation: number | undefined) => {
          const [member, duplicate] = roster.hosts.filter((row) => row.hostId === id);
          return (
            !!member &&
            !duplicate &&
            member.owner.issuer === grant.issuer &&
            member.owner.subject === subject &&
            !!generation &&
            member.enrollmentGeneration === generation &&
            network?.hostEnrollmentGeneration?.(id) === generation
          );
        };
        return (
          matches(grant.callingHostId, grant.subject, grant.callingEnrollmentGeneration) &&
          matches(grant.targetHostId, provider, grant.targetEnrollmentGeneration)
        );
      }
      async function permitsExecution(
        caller: FederationCaller,
        workspace: string,
        operation: string,
        grant: FederationConsentGrant,
        body: unknown,
      ) {
        const state = ports.store.read();
        const provider = state.owner?.subject !== caller.principal.subject ? state.owner?.subject : undefined;
        const pin = trust.pinnedDevice(caller.principal, caller.device.keyId);
        if (
          !ports.execution ||
          !network?.hostEnrollmentGeneration ||
          !caller.via ||
          !pin ||
          closing ||
          retiring ||
          !state.owner ||
          state.owner.issuer !== caller.principal.issuer ||
          !state.owner.subject ||
          caller.org !== grant.networkId ||
          state.ownerNetworkId !== grant.networkId ||
          grant.targetHostId !== hostId ||
          grant.deviceKeyId !== caller.device.keyId ||
          pin.revocationEpoch !== (grant.revocationEpoch ?? 0) ||
          ports.now() >= grant.expiresAt ||
          ports.now() < grant.notBefore ||
          network.hostEnrollmentGeneration(grant.callingHostId) !==
            federationEnrollmentGeneration(grant.callingEnrollmentGeneration) ||
          network.hostEnrollmentGeneration(hostId) !==
            federationEnrollmentGeneration(grant.targetEnrollmentGeneration) ||
          !executionGrant(grant, body, operation, ports.crypto, provider) ||
          !(await ports.workspaceExists?.(workspace))
        )
          return false;
        const cloudAdmission =
          operation === 'execution.admit' &&
          (grant.callingHostId === 'po-cloud' ||
            network
              .roster?.()
              ?.hosts.some(
                (host) => host.hostId === grant.callingHostId && 'issuerCloud' in host && host.issuerCloud === true,
              ));
        if (cloudAdmission && (provider !== undefined || ports.cloudLaunchEnabled?.() !== true)) return false;
        if (provider === undefined) {
          if (!(await trust.canControl(caller.principal, caller.device.keyId))) return false;
          if (!(await access.permits(caller, workspace, 'run', operation, { ...grant, constraints: {} }))) return false;
          return !cloudAdmission || ports.cloudLaunchEnabled?.() === true;
        }
        // A member never becomes a host controller. Both endpoints must still belong to
        // the people named by this exact device grant, including after human approval.
        const current = () => {
          const team = hostTeam();
          const live = ports.store.read();
          const owner = live.owner;
          const device = trust.pinnedDevice(caller.principal, caller.device.keyId);
          return (
            !!ports.crossPersonExecutionEnabled &&
            (operation === 'execution.read' || ports.crossPersonExecutionEnabled() === true) &&
            !closing &&
            !retiring &&
            !!team &&
            team !== 'loading' &&
            owner?.subject === provider &&
            owner.issuer === team.issuer &&
            caller.principal.issuer === team.issuer &&
            team.org === caller.org &&
            team.role(caller.principal.subject) !== undefined &&
            team.role(provider) !== undefined &&
            live.ownerNetworkId === caller.org &&
            device?.source === 'qr' &&
            !!device.pairingId &&
            device.publicKey === pin.publicKey &&
            device.revocationEpoch === pin.revocationEpoch &&
            ports.now() < grant.expiresAt &&
            executionPeers(grant, provider)
          );
        };
        if (
          !current() ||
          !validOrgClaims(caller) ||
          !validOrgClaims(grant) ||
          caller.orgIncarnation !== grant.orgIncarnation ||
          caller.orgRoleRevision !== grant.orgRoleRevision ||
          caller.orgRevocationEpoch !== grant.orgRevocationEpoch
        )
          return false;
        const authority = await http.checkAuthority(
          caller.principal,
          caller.device.keyId,
          await http.lookupDevice(caller.principal, caller.device.keyId),
        );
        return (
          !authority.deviceRevoked &&
          authority.revocationEpoch === pin.revocationEpoch &&
          authority.devicePublicKey === pin.publicKey &&
          (authority.organizationId == null || authority.organizationId === caller.org) &&
          (authority.trust === 'approved' || authority.trust === 'hub') &&
          (await access.permits(caller, workspace, 'run', operation, { ...grant, constraints: {} })) &&
          current()
        );
      }
      const boundary = await createHubFederationBoundary({
        crypto: ports.crypto,
        accountDeleted: () => unlink('account-deleted'),
        database,
        trust,
        hostId,
        now: () => ports.now(),
        fetch: ports.fetch,
        deviceKeyProof,
        hostKey: async (hostId, _networkId) => network?.hostKey(hostId),
        hostEnrollmentGeneration: async (id) =>
          network?.hostEnrollmentGeneration
            ? network.hostEnrollmentGeneration(id)
            : id === hostId
              ? federationEnrollmentGeneration(ports.store.read().enrollmentGeneration)
              : 1,
        resolve: async (request) => {
          const current = ports.store.read();
          const path = new URL(request.url).pathname;
          const operationPath = path.replace(/^\/api\/networks\/[^/]+\/network\//, '/api/network/');
          const consent = /^\/api\/network\/workspaces\/([^/]+)\/consents(?:\/[^/]+\/[^/]+)?$/.exec(path);
          const fire =
            path === '/api/network/fire' && request.method === 'POST'
              ? ((await request
                  .clone()
                  .json()
                  .catch(() => undefined)) as FederationFireRequest | undefined)
              : undefined;
          const forward =
            /^\/api\/network\/workspaces\/([^/]+)\/calendar\/(list|get|create|update|action|history)$/.exec(path);
          const pair = PAIR_ROUTE.exec(path);
          const directory = directoryRoute.exec(path);
          const execution = executionRoute.exec(path);
          const scope =
            directory && request.method === 'POST' && !new URL(request.url).search
              ? { workspaceId: directory[1], operation: directoryOperation }
              : execution && request.method === 'POST'
                ? { workspaceId: execution[1], operation: 'execution.' + execution[2] }
                : pair
                  ? {
                      workspaceId: '',
                      operation: pair[1] === 'consents' ? 'host-pair-consent' : pairOperation(pair[1]),
                    }
                  : fire
                    ? { workspaceId: fire.workspaceId, operation: 'fire' }
                    : forward
                      ? {
                          workspaceId: decodeURIComponent(forward[1]),
                          operation: `calendar.workspace.${forward[2]}`,
                        }
                      : consent
                        ? {
                            workspaceId: decodeURIComponent(consent[1]),
                            operation: 'provider-consent',
                          }
                        : /^\/api\/network\/[^/]+$/.test(operationPath)
                          ? {
                              workspaceId: '',
                              operation: operationPath.slice('/api/network/'.length),
                            }
                          : await ports.resolve(request);
          if (
            !scope ||
            !current.owner ||
            !current.ownerNetworkId ||
            !current.issuers?.some((pin) => pin.issuer === current.owner!.issuer)
          )
            return undefined;
          // ponytail: until phase 5, the claim's owner personal org is the only accepted network.
          return {
            ...scope,
            networkId: current.ownerNetworkId,
            org: current.ownerNetworkId,
          };
        },
        authorize: async (caller, input, grant) => {
          if (input.operation === directoryOperation) {
            if (
              input.method !== 'POST' ||
              input.canonicalTarget !== '/api/network/workspaces/' + input.workspaceId + '/directory/discover'
            )
              return false;
            if (!grant || !('body' in input) || typeof input.body !== 'string') return false;
            try {
              return await permitsDirectory(caller, input.workspaceId, grant, JSON.parse(input.body));
            } catch {
              return false;
            }
          }
          if (input.operation.startsWith('execution.')) {
            // Never route a delegated execution grant through an arbitrary package operation.
            const route = executionRoute.exec(input.canonicalTarget);
            if (
              input.method !== 'POST' ||
              !route ||
              route[1] !== input.workspaceId ||
              'execution.' + route[2] !== input.operation
            )
              return false;
            if (!grant || !('body' in input) || typeof input.body !== 'string') return false;
            try {
              return await permitsExecution(caller, input.workspaceId, input.operation, grant, JSON.parse(input.body));
            } catch {
              return false;
            }
          }
          // A location and team membership alone never admit a participant to a workspace.
          if (input.operation.startsWith('chat.')) {
            const need = remoteChatNeed(input.operation.slice(5));
            if (!need) return false;
            const team = hostTeam();
            return (
              (caller.via !== undefined) === (grant !== undefined) &&
              !!team &&
              team !== 'loading' &&
              caller.principal.issuer === team.issuer &&
              caller.org === team.org &&
              team.role(caller.principal.subject) !== undefined &&
              !!input.workspaceId &&
              !!input.sessionId &&
              (await access.permits(
                caller,
                input.workspaceId,
                need === 'interact' ? 'edit' : 'view',
                input.operation,
                grant,
              ))
            );
          }
          const owner = ports.store.read().owner;
          if (owner?.issuer !== caller.principal.issuer || owner.subject !== caller.principal.subject) {
            // A teammate reaches this host's packages and nothing between hosts. What they may do with a
            // session is decided where the request lands, from the member stamp it then carries.
            const team = hostTeam();
            return (
              !!team &&
              team !== 'loading' &&
              !caller.via &&
              !grant &&
              caller.principal.issuer === team.issuer &&
              caller.org === team.org &&
              team.role(caller.principal.subject) !== undefined &&
              input.workspaceId !== '' &&
              input.operation !== 'fire' &&
              input.operation !== 'provider-consent' &&
              !input.operation.startsWith('calendar.')
            );
          }
          if (input.operation === 'fire') {
            // Digest-only requests cannot prove the calendar grant's event binding.
            if (!('body' in input) || typeof input.body !== 'string') return false;
            try {
              const fire = JSON.parse(input.body) as FederationFireRequest;
              return (
                !!caller.via &&
                !!grant &&
                grant.operations.includes('fire') &&
                fire.destinationHostId === hostId &&
                fire.workspaceId === input.workspaceId &&
                fire.record?.hostId === caller.via.callingHostId &&
                grant.constraints.package === '@agimon-ai/po-calendar' &&
                grant.constraints.eventId === fire.record.recordId &&
                Object.keys(grant.constraints).length === 2
              );
            } catch {
              return false;
            }
          }
          if (input.operation.startsWith('calendar.host-pair.')) {
            // Same owner, a signed host request, the exact pair grant, and the very grant this host still holds.
            if (!caller.via || !grant || !exactPairGrant(grant) || !grant.operations.includes(input.operation))
              return false;
            const held = await pairGrant(caller.via.callingHostId, hostId);
            return (
              held?.payload.grantId === grant.grantId &&
              held.payload.callingHostId === grant.callingHostId &&
              held.payload.targetHostId === grant.targetHostId
            );
          }
          if (caller.via && input.operation.startsWith('calendar.'))
            return (
              !!grant &&
              grant.constraints.package === '@agimon-ai/po-calendar' &&
              Object.keys(grant.constraints).length === 1
            );
          // Owner-only from here: never a delegated caller or a grant. Workspace operations are the mounted package
          // routes `ports.resolve` names, the calendar forward and provider consent; host operations are allowlisted.
          if (caller.via || grant) return false;
          return input.workspaceId !== '' || OWNER_HOST_OPERATIONS.includes(input.operation);
        },
      });
      const networkPorts: Parameters<NonNullable<HubFederationPlatform['network']>>[0] = {
        hostId,
        databaseFile: `${ports.databaseFile}.network`,
        state: () => ports.store.read(),
        unlink,
        acceptRemovalReceipt,
        removedHosts: async (hosts) => {
          for (const { hostId: removedHost } of hosts) {
            await grants.purgeHost(removedHost);
            await database.transaction(async (tx) => {
              const cleanup = authorityQueries(tx);
              await cleanup.removeHost(removedHost);
              const rows = await cleanup.selectProviders();
              for (const row of rows) {
                const record = JSON.parse(row.record_json) as FederationProviderConsent;
                if (
                  record.grants.some(
                    ({ payload }) => payload.callingHostId === removedHost || payload.targetHostId === removedHost,
                  )
                ) {
                  await cleanup.removeProvider(row.workspace, row.host, row.package);
                }
              }
            });
          }
        },
        verify: (request) => boundary.verify(request),
        async discoverDirectory(destination, body, signal) {
          const { workspaceId } = body.input;
          const path = '/api/network/workspaces/' + workspaceId + '/directory/discover';
          if (
            !directoryRoute.test(path) ||
            workspaceId === '.' ||
            workspaceId === '..' ||
            !network?.transport ||
            destination === hostId
          )
            return;
          const current = async () => {
            if (signal.aborted || closing || retiring || !network?.hostEnrollmentGeneration) return;
            const grant = (await consents(workspaceId)).find(
              (c) => c.providerHostId === destination && c.packageName === directoryPackage && c.grants.length === 1,
            )?.grants[0];
            const state = ports.store.read();
            if (!grant || !state.owner) return;
            const g = grant.payload;
            const pin = trust.pinnedDevice(state.owner, g.deviceKeyId);
            if (
              !pin ||
              !directoryInput(g, body) ||
              g.issuer !== state.owner.issuer ||
              g.subject !== state.owner.subject ||
              g.networkId !== state.ownerNetworkId ||
              g.callingHostId !== hostId ||
              g.targetHostId !== destination ||
              g.workspaceId !== workspaceId ||
              !verifyEnvelope(pin.publicKey, 'po/grant/v1', grant, ports.now(), ports.crypto) ||
              g.notBefore > ports.now() ||
              pin.revocationEpoch !== (g.revocationEpoch ?? 0) ||
              network.hostEnrollmentGeneration(hostId) !==
                federationEnrollmentGeneration(g.callingEnrollmentGeneration) ||
              network.hostEnrollmentGeneration(destination) !==
                federationEnrollmentGeneration(g.targetEnrollmentGeneration) ||
              !(await trust.canControl(state.owner, g.deviceKeyId))
            )
              return;
            return grant;
          };
          const grant = await current();
          if (!grant) return;
          const workId = 'directory/' + federationDigest(grant.signature, ports.crypto);
          if ((await grants.read(workId))?.grant.signature !== grant.signature) await grants.save(workId, grant);
          const response = await delegatedRequest(
            workId,
            grant,
            destination,
            path,
            JSON.stringify(body),
            'POST',
            false,
            signal,
            async () => (await current())?.signature === grant.signature,
          );
          if (!response.ok) return;
          const value: unknown = await response.json();
          return (await current())?.signature === grant.signature ? value : undefined;
        },
        async prepareNetwork(input) {
          const caller = await boundary.verify(input.clone());
          if (!caller) return undefined;
          return async (signal) => {
            const request = new Request(input, { signal });
            const current = await service();
            if (current.network !== network || !network) throw new Error('Federation generation retired');
            return (
              (await current.requestDirectory(request, caller)) ??
              (await current.requestExecution(request, caller)) ??
              (await current.requestCalendar(request, caller)) ??
              (await current.requestHostPair(request, caller)) ??
              new Response('Network operation refused', { status: 403 })
            );
          };
        },
        ...(ports.tailcat === undefined ? {} : { tailcat: ports.tailcat }),
      };
      if (ports.network) {
        const acquire = () => ports.network!(networkPorts);
        network =
          generation && runEffect
            ? await runEffect(
                Effect.acquireRelease(
                  Effect.tryPromise({
                    try: acquire,
                    catch: (cause) => new HubFederationError({ cause }),
                  }),
                  (value) => Effect.promise(() => value.close()),
                ).pipe(Scope.provide(generation)),
              )
            : await acquire();
      }
      async function delegatedRequest(
        workId: string,
        grant: FederationEnvelope<'po/grant/v1'>,
        destination: string,
        path: string,
        body: string,
        method = 'POST',
        issuerOrigin = false,
        abort?: AbortSignal,
        beforeSend?: () => boolean | Promise<boolean>,
      ): Promise<Response> {
        const token = await grants.token(workId);
        if (!token) return Response.json({ error: paused.get(workId) ?? 'refresh-refused' }, { status: 403 });
        // The network's endpoints are already the peer's own: a live Tailcat forward first, then its https origins.
        const peerOrigins = network?.endpoints?.(destination) ?? [];
        const origins =
          !issuerOrigin && (peerOrigins.length || !grant.payload.operations.includes(GLOBAL_SETTINGS_READ_OPERATION))
            ? peerOrigins
            : hostOrigins([grant.payload.issuer]);
        const transport =
          !issuerOrigin && !grant.payload.operations.includes(GLOBAL_SETTINGS_READ_OPERATION)
            ? network?.transport
            : undefined;
        if (!transport && !origins.length) return Response.json({ status: 'unavailable' }, { status: 503 });
        const g = grant.payload;
        const issuedAt = ports.now();
        const proof = sign('po/host-request/v1', {
          issuer: g.issuer,
          subject: g.subject,
          deviceKeyId: g.deviceKeyId,
          tokenHash: federationDigest(token, ports.crypto),
          delegatedTokenHash: federationDigest(token, ports.crypto),
          callingHostId: hostId,
          grantId: g.grantId,
          actingPrincipal: { issuer: g.issuer, subject: g.subject },
          destinationHostId: destination,
          networkId: g.networkId,
          workspaceId: g.workspaceId,
          method,
          canonicalTarget: path,
          bodyDigest: federationDigest(body, ports.crypto),
          issuedAt,
          expiresAt: Math.min(
            issuedAt + FEDERATION_FRESHNESS.envelope,
            (await grants.read(workId))!.tokenExpiresAt!,
            g.expiresAt,
          ),
          nonce: crypto.randomUUID(),
        });
        const headers = {
          'content-type': 'application/json',
          'x-po-identity-token': token,
          'x-po-federation-envelope': JSON.stringify(proof),
          'x-po-federation-grant': JSON.stringify(grant),
        };
        const signal = abort ?? AbortSignal.timeout(10_000);
        if (beforeSend && !(await beforeSend())) throw new Error('Execution denied');
        if (transport) {
          return transport.request(
            { networkId: g.networkId, hostId: destination },
            {
              url: 'https://po.local' + path,
              method,
              headers: Object.entries(headers),
              ...(method === 'GET' ? {} : { body }),
            },
            signal,
          );
        }
        return fetchFirstOrigin(origins, (origin) =>
          ports.fetch(new URL(path, origin), {
            method,
            ...(method === 'GET' ? {} : { body }),
            redirect: 'manual',
            credentials: 'omit',
            signal,
            headers,
          }),
        );
      }
      async function calendarRequest(workId: string, kind: 'worker' | 'call', operation: string, input: unknown) {
        const work = await grants.read(workId);
        const g = work?.grant.payload;
        const state = ports.store.read();
        if (
          !work ||
          !g ||
          !state.owner ||
          g.issuer !== state.owner.issuer ||
          g.subject !== state.owner.subject ||
          g.networkId !== state.ownerNetworkId ||
          g.callingHostId !== hostId ||
          !g.operations.includes(`calendar.${kind}.${operation}`)
        )
          throw new Error('Calendar consent denied.');
        const path = `/api/calendar/${kind}/${encodeURIComponent(g.networkId)}/${encodeURIComponent(g.workspaceId)}`;
        const response = await delegatedRequest(
          workId,
          work.grant,
          g.targetHostId,
          path,
          JSON.stringify(input),
          'POST',
          true,
        );
        if (!response.ok) throw new Error(`Central Calendar refused (${response.status}).`);
        return response.json();
      }
      const client: PoFederationClient = {
        async calendarAuthorities() {
          const state = ports.store.read();
          const result: {
            workId: string;
            workspaceId: string;
            securityScope: string;
            setupDigest: string;
          }[] = [];
          for (const workId of await grants.under('calendar')) {
            const g = (await grants.read(workId))?.grant.payload;
            if (
              !g ||
              !state.owner ||
              g.issuer !== state.owner.issuer ||
              g.subject !== state.owner.subject ||
              g.networkId !== state.ownerNetworkId ||
              g.callingHostId !== hostId ||
              g.expiresAt <= ports.now() ||
              g.notBefore > ports.now() ||
              !g.operations.includes('calendar.worker.receive') ||
              typeof g.constraints.securityScope !== 'string' ||
              typeof g.constraints.setupDigest !== 'string'
            )
              continue;
            result.push({
              workId,
              workspaceId: g.workspaceId,
              securityScope: g.constraints.securityScope,
              setupDigest: g.constraints.setupDigest,
            });
          }
          return result;
        },
        calendarCall: async (request, workId) => {
          if ((await grants.read(workId))?.grant.payload.workspaceId !== request.workspaceId)
            throw new Error('Calendar workspace consent denied.');
          return calendarRequest(workId, 'call', request.method, request);
        },
        calendarWorker: (request, workId) => calendarRequest(workId, 'worker', request.operation, request),
        hostId: () => ports.store.read().hostId,
        owner: () => ports.store.read().owner,
        async saveGrant(workId, grant) {
          if (!ports.store.read().owner) throw new Error('Unclaimed hub');
          await grants.save(workId, grant);
          paused.delete(workId);
        },
        async fire(workId, request): Promise<FederationFireOutcome> {
          const work = await grants.read(workId);
          if (!work)
            return {
              ok: false,
              reason: 'denied',
              retryable: false,
              message: 'Missing grant',
            };
          if (
            work.grant.payload.targetHostId !== request.destinationHostId ||
            work.grant.payload.workspaceId !== request.workspaceId ||
            !work.grant.payload.operations.includes('fire')
          )
            return { ok: false, reason: 'denied', retryable: false };
          try {
            const response = await delegatedRequest(
              workId,
              work.grant,
              request.destinationHostId,
              '/api/network/fire',
              JSON.stringify(request),
            );
            if (response.ok) {
              const receipt = (await response.json()) as Partial<FederationFireReceipt> | null;
              if (
                !receipt ||
                typeof receipt.receiptId !== 'string' ||
                !receipt.receiptId ||
                typeof receipt.sessionId !== 'string' ||
                !receipt.sessionId ||
                typeof receipt.firstAdmission !== 'boolean' ||
                !Number.isSafeInteger(receipt.admittedAt)
              )
                return {
                  ok: false,
                  reason: 'error',
                  retryable: false,
                  message: 'Invalid admission receipt',
                };
              return { ok: true, receipt: receipt as FederationFireReceipt };
            }
            const reason =
              paused.get(workId) === 'grant-expired' || ports.now() >= work.grant.payload.expiresAt
                ? 'grant-expired'
                : response.status === 401 || response.status === 403
                  ? 'denied'
                  : response.status >= 500
                    ? 'unavailable'
                    : 'error';
            return { ok: false, reason, retryable: reason === 'unavailable' };
          } catch (error) {
            if (error instanceof Error && error.message === 'uncertain')
              return { ok: false, reason: 'error', retryable: false, message: 'uncertain' };
            return { ok: false, reason: 'unavailable', retryable: true };
          }
        },
      };
      return {
        ...boundary,
        client,
        consents,
        hostId,
        async executionRequest({
          workId,
          workspaceId,
          networkId,
          hostId: destination,
          operation,
          body,
        }: ExecutionRequest) {
          const work = await grants.read(workId);
          const g = work?.grant.payload;
          const state = ports.store.read();
          const path = '/api/network/workspaces/' + workspaceId + '/execution/' + operation;
          const provider = g?.constraints.providerSubject;
          const pin = state.owner && g && trust.pinnedDevice(state.owner, g.deviceKeyId);
          if (
            !executionRoute.test(path) ||
            workspaceId === '.' ||
            workspaceId === '..' ||
            !network?.transport ||
            !network.hostEnrollmentGeneration ||
            !work ||
            !g ||
            !state.owner ||
            state.ownerNetworkId !== networkId ||
            state.owner.issuer !== g.issuer ||
            state.owner.subject !== g.subject ||
            g.networkId !== networkId ||
            ports.now() < g.notBefore ||
            ports.now() >= g.expiresAt ||
            pin?.revocationEpoch !== (g.revocationEpoch ?? 0) ||
            !(await trust.canControl(state.owner, g.deviceKeyId)) ||
            g.workspaceId !== workspaceId ||
            g.callingHostId !== hostId ||
            g.targetHostId !== destination ||
            destination === hostId ||
            (provider !== undefined &&
              (typeof provider !== 'string' ||
                !ports.crossPersonExecutionEnabled ||
                (operation !== 'read' && ports.crossPersonExecutionEnabled() !== true) ||
                !executionPeers(g, provider) ||
                !verifyEnvelope(pin.publicKey, 'po/grant/v1', work.grant, ports.now(), ports.crypto))) ||
            !executionGrant(g, body, 'execution.' + operation, ports.crypto, provider)
          )
            throw new Error('Execution denied');
          // Token refresh can outlive the opt-in or the verified roster. Do not export the brief then.
          const current =
            provider === undefined
              ? undefined
              : async () => {
                  const saved = await grants.read(workId);
                  const live = ports.store.read();
                  return (
                    !closing &&
                    !!network?.transport &&
                    saved?.grant.signature === work.grant.signature &&
                    !saved.paused &&
                    !retiring &&
                    live.ownerNetworkId === networkId &&
                    live.owner?.issuer === g.issuer &&
                    live.owner.subject === g.subject &&
                    trust.pinnedDevice(live.owner, g.deviceKeyId)?.publicKey === pin.publicKey &&
                    ports.now() < g.expiresAt - FEDERATION_FRESHNESS.clockSkew &&
                    (operation === 'read' || ports.crossPersonExecutionEnabled?.() === true) &&
                    executionPeers(g, provider)
                  );
                };
          return delegatedRequest(
            workId,
            work.grant,
            destination,
            path,
            JSON.stringify(body),
            'POST',
            false,
            undefined,
            current,
          );
        },
        async requestDirectory(request: Request, verified?: FederationCaller): Promise<Response | undefined> {
          const url = new URL(request.url);
          const match = directoryRoute.exec(url.pathname);
          if (!match) return undefined;
          const denied = () => new Response(null, { status: 403 });
          if (request.method !== 'POST' || url.search || !network?.directoryResponse) return denied();
          const caller = verified ?? (await boundary.verify(request.clone()));
          if (!caller?.via || (await service()).network !== network) return denied();
          const grant = (
            JSON.parse(
              request.headers.get('x-po-federation-grant') ?? 'null',
            ) as FederationEnvelope<'po/grant/v1'> | null
          )?.payload;
          const body: unknown = await request.json();
          if (!grant || !(await permitsDirectory(caller, match[1], grant, body))) return denied();
          return network.directoryResponse(caller.via.callingHostId, directoryInput(grant, body));
        },
        async requestExecution(request: Request, verified?: FederationCaller) {
          const route = executionRoute.exec(new URL(request.url).pathname);
          if (!route) return undefined;
          const denied = () => new Response('Execution denied', { status: 403 });
          if (!ports.execution || request.method !== 'POST') return denied();
          const caller = verified ?? (await boundary.verify(request.clone()));
          if (!caller?.via) return denied();
          const grant = (
            JSON.parse(
              request.headers.get('x-po-federation-grant') ?? 'null',
            ) as FederationEnvelope<'po/grant/v1'> | null
          )?.payload;
          if (!grant) return denied();
          const body: unknown = await request.clone().json();
          const deadline =
            grant.constraints.providerSubject === undefined ? Infinity : verifiedExecutionDeadline(request, grant);
          const consent = async () =>
            ports.now() < deadline &&
            (await service()).network === network &&
            (await permitsExecution(caller, route[1], 'execution.' + route[2], grant, body)) &&
            ports.now() < deadline;
          if (!(await consent())) return denied();
          return ports.execution(request, caller, { networkId: grant.networkId, hostId }, route[1], consent);
        },
        async requestCalendar(
          request: Request,
          verified?: import('@agimon-ai/po-web-security/deviceProof').FederationCaller,
        ): Promise<Response | undefined> {
          const path = new URL(request.url).pathname;
          const match = /^\/api\/network\/workspaces\/([^/]+)\/calendar\/(list|get|create|update|action|history)$/.exec(
            path,
          );
          if (path !== '/api/network/fire' && !match) return undefined;
          if (request.method !== 'POST') return Response.json({ error: 'Method refused' }, { status: 405 });
          const caller = verified ?? (await boundary.verify(request.clone()));
          if (!caller) return Response.json({ error: 'Federation proof required' }, { status: 401 });
          try {
            if (path === '/api/network/fire') {
              const fire = (await request.json()) as FederationFireRequest;
              if (!caller.via || fire.destinationHostId !== hostId)
                return Response.json({ error: 'Wrong fire destination' }, { status: 403 });
              const { actionDigest, ...fields } = fire;
              const canonical = {
                record: fields.record,
                occurrenceId: fields.occurrenceId,
                destinationHostId: fields.destinationHostId,
                workspaceId: fields.workspaceId,
                sessionId: fields.sessionId,
                cwd: fields.cwd,
                title: fields.title,
                prompt: fields.prompt,
              };
              if (
                !fire.record?.recordId ||
                !fire.occurrenceId ||
                !fire.workspaceId ||
                typeof fire.title !== 'string' ||
                typeof fire.prompt !== 'string' ||
                actionDigest !== federationDigest(JSON.stringify(canonical), ports.crypto)
              )
                return Response.json({ error: 'Invalid fire request' }, { status: 400 });
              return Response.json(await admissions.fire(fire));
            }
            const workspaceId = decodeURIComponent(match![1]);
            if (!(await ports.workspaceExists?.(workspaceId)))
              return Response.json({ error: 'Workspace not found' }, { status: 404 });
            const operation = `calendar.workspace.${match![2]}`;
            const write = !['list', 'get', 'history'].includes(match![2]);
            const owner = ports.store.read().owner;
            if (owner?.issuer === caller.principal.issuer && owner.subject === caller.principal.subject)
              await queries.seedShare({
                workspace: workspaceId,
                issuer: owner.issuer,
                subject: owner.subject,
                permissions: JSON.stringify(['view', 'edit', 'run']),
              });
            if (!(await access.permits(caller, workspaceId, write ? 'edit' : 'view', operation)))
              return Response.json({ error: 'Workspace access denied' }, { status: 403 });
            const body = (await request.json()) as {
              input?: Record<string, unknown>;
              destinationHostId?: string;
            };
            if (write && !body.destinationHostId)
              return Response.json({ error: 'destinationHostId is required' }, { status: 400 });
            const providers = (await consents(workspaceId)).filter(
              (consent) =>
                consent.packageName === '@agimon-ai/po-calendar' &&
                consent.owner.issuer === caller.principal.issuer &&
                consent.owner.subject === caller.principal.subject,
            );
            return Response.json(
              await federationPartialResults({
                signal: write ? undefined : request.signal,
                hosts: providers.map((p) => p.providerHostId),
                write,
                destinationHostId: body.destinationHostId,
                now: () => ports.now(),
                request: async (destination) => {
                  const provider = providers.find((p) => p.providerHostId === destination);
                  const grant = provider?.grants.find((g) => g.payload.operations.includes(operation));
                  if (!grant || grant.payload.expiresAt <= ports.now())
                    return Response.json({ error: 'Provider consent denied' }, { status: 403 });
                  const workId = `provider/${workspaceId}/${destination}/${grant.payload.grantId}`;
                  if ((await grants.read(workId))?.grant.signature !== grant.signature)
                    await grants.save(workId, grant);
                  // The provider derives the operation from its mounted contract, never from input.
                  const input = body.input ?? {};
                  const op = match![2];
                  const base = `/api/workspaces/${encodeURIComponent(workspaceId)}/plugins/calendar/events`;
                  const id = typeof input.id === 'string' ? encodeURIComponent(input.id) : '';
                  if (!['list', 'create'].includes(op) && !id)
                    return Response.json({ error: 'id is required' }, { status: 400 });
                  let path = base;
                  let method = 'GET';
                  let payload = '';
                  if (op === 'list') {
                    const query = new URLSearchParams();
                    if (input.query && typeof input.query === 'object')
                      for (const [key, value] of Object.entries(input.query))
                        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
                          query.set(key, String(value));
                    if (query.size) path += `?${query.toString()}`;
                  } else if (op === 'create') {
                    method = 'POST';
                    payload = JSON.stringify({
                      ...(input.event as object),
                      destinationHostId: destination,
                    });
                  } else if (op === 'get') path += `/${id}`;
                  else if (op === 'history') {
                    path += `/${id}/history`;
                    if (typeof input.cursor === 'string') path += `?cursor=${encodeURIComponent(input.cursor)}`;
                  } else if (op === 'update') {
                    path += `/${id}`;
                    method = 'PATCH';
                    if (input.expectedRevision !== undefined && !Number.isSafeInteger(input.expectedRevision))
                      return Response.json({ error: 'expectedRevision must be an integer' }, { status: 400 });
                    payload = JSON.stringify({
                      ...(input.patch as object),
                      destinationHostId: destination,
                      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
                    });
                  } else {
                    if (!['pause', 'resume', 'run-now', 'cancel'].includes(String(input.action)))
                      return Response.json({ error: 'Invalid action' }, { status: 400 });
                    path += `/${id}/action`;
                    method = 'POST';
                    if (input.expectedRevision !== undefined && !Number.isSafeInteger(input.expectedRevision))
                      return Response.json({ error: 'expectedRevision must be an integer' }, { status: 400 });
                    payload = JSON.stringify({
                      action: input.action,
                      destinationHostId: destination,
                      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
                    });
                  }
                  const response = await delegatedRequest(workId, grant, destination, path, payload, method);
                  // History is one page, not a collection to flatten. Keep its continuation cursor.
                  return op === 'history' && response.ok ? Response.json([await response.json()]) : response;
                },
              }),
            );
          } catch (error) {
            return Response.json(
              {
                error: error instanceof Error ? error.message : 'Invalid calendar request',
              },
              { status: 400 },
            );
          }
        },
        /**
         * Two people may hand this host a grant to read their global settings: its owner, for their own network
         * and from a device pinned here, and anyone on the team it hosts, for that team and from the device they
         * paired with. `paired` is who the sealed channel says the device is.
         */
        async requestSettingsConsent(request: Request, paired?: CallerAccess): Promise<Response | undefined> {
          if (new URL(request.url).pathname !== '/api/network/settings-consent') return undefined;
          if (request.method !== 'POST') return new Response('Method refused', { status: 405 });
          const grant = (await request
            .clone()
            .json()
            .catch(() => undefined)) as FederationEnvelope<'po/grant/v1'> | undefined;
          const g = grant?.payload;
          if (!grant || !g) return new Response('Settings consent refused', { status: 403 });
          const verified = await boundary.verify(request.clone());
          const current = ports.store.read();
          const team = hostTeam();
          const mate = paired === 'refused' ? undefined : paired?.caller;
          let consent:
            | {
                person: { issuer: string; subject: string };
                keyId: string;
                networkId: string;
                owns: boolean;
              }
            | undefined;
          let device: { publicKey: string; revocationEpoch: number } | undefined;
          if (
            verified &&
            !verified.via &&
            current.owner &&
            // The owner may be on the team too: the grant says which of their settings it hands over.
            g.networkId === current.ownerNetworkId &&
            verified.principal.issuer === current.owner.issuer &&
            verified.principal.subject === current.owner.subject &&
            (await trust.canControl(verified.principal, verified.device.keyId))
          ) {
            consent = {
              person: verified.principal,
              keyId: verified.device.keyId,
              networkId: current.ownerNetworkId,
              owns: true,
            };
            device = trust.pinnedDevice(verified.principal, verified.device.keyId);
          } else if (
            mate &&
            !mate.via &&
            team &&
            team !== 'loading' &&
            mate.principal.issuer === team.issuer &&
            mate.org === team.org &&
            team.role(mate.principal.subject) !== undefined
          ) {
            consent = {
              person: mate.principal,
              keyId: mate.device.keyId,
              networkId: team.org,
              owns: false,
            };
            device = current.pins.find(
              (pin) =>
                pin.deviceKeyId === mate.device.keyId &&
                pin.person.issuer === mate.principal.issuer &&
                pin.person.subject === mate.principal.subject,
            );
          }
          if (!consent || !device)
            return new Response('The owner device or a teammate is required', {
              status: 403,
            });
          try {
            if (
              !verifyEnvelope(device.publicKey, 'po/grant/v1', grant, ports.now(), ports.crypto) ||
              g.issuer !== consent.person.issuer ||
              g.subject !== consent.person.subject ||
              g.deviceKeyId !== consent.keyId ||
              (g.revocationEpoch ?? 0) !== device.revocationEpoch ||
              g.networkId !== consent.networkId ||
              g.callingHostId !== hostId ||
              // A team's settings live on the sign-in server here, so that grant names this host both ways.
              (consent.owns ? !network?.hostKey(g.targetHostId) : g.targetHostId !== hostId) ||
              g.workspaceId !== 'account' ||
              g.redelegable !== false ||
              typeof g.grantId !== 'string' ||
              !g.grantId ||
              !Number.isSafeInteger(g.notBefore) ||
              !Array.isArray(g.operations) ||
              g.operations.length !== 1 ||
              g.operations[0] !== GLOBAL_SETTINGS_READ_OPERATION ||
              Object.keys(g.constraints).length ||
              g.notBefore > ports.now()
            )
              return new Response('Settings consent refused', { status: 403 });
            // Each grant is kept apart: the owner's under the operation, a team member's beneath it.
            await client.saveGrant(
              consent.owns ? GLOBAL_SETTINGS_READ_OPERATION : `${GLOBAL_SETTINGS_READ_OPERATION}/${g.subject}`,
              grant,
            );
            ports.settingsGranted?.();
            return Response.json({ saved: true });
          } catch {
            return new Response('Settings consent refused', { status: 403 });
          }
        },
        /**
         * Owned-host Calendar pair. Receives one signed host request on a fixed route and hands it to this host's
         * Calendar API, which checks the owner, roster and the grant again. `consents` is the pinned owner device
         * provisioning or revoking the per-pair grant here. Nothing else on this path accepts input.
         */
        async requestHostPair(
          request: Request,
          verified?: import('@agimon-ai/po-web-security/deviceProof').FederationCaller,
        ): Promise<Response | undefined> {
          const route = PAIR_ROUTE.exec(new URL(request.url).pathname);
          if (!route) return undefined;
          if (route[1] !== 'consents') {
            if (request.method !== 'POST') return Response.json({ error: 'Method refused' }, { status: 405 });
            const caller = verified ?? (await boundary.verify(request.clone()));
            if (!caller?.via) return Response.json({ error: 'Federation proof required' }, { status: 401 });
            if (!ports.forwardPlugin)
              return Response.json({ error: 'Calendar host pair unavailable' }, { status: 503 });
            return ports.forwardPlugin(
              new Request(`http://po.local/api/plugins/calendar/host-pair/${route[1]}`, {
                method: 'POST',
                body: await request.text(),
                headers: {
                  'content-type': 'application/json',
                  [PO_API_CALLER_FEDERATION_HEADER]: JSON.stringify(caller),
                  // A complete remote stamp from the verified caller only. Step-up is never claimed.
                  [PO_API_CALLER_LOCALITY_HEADER]: 'remote',
                  [PO_API_CALLER_DEVICE_ID_HEADER]: caller.device.keyId,
                  [PO_API_CALLER_STEP_UP_HEADER]: 'not-required',
                },
              }),
            );
          }
          const caller = await boundary.verify(request.clone());
          const current = ports.store.read();
          if (
            !caller ||
            caller.via ||
            !current.owner ||
            caller.principal.issuer !== current.owner.issuer ||
            caller.principal.subject !== current.owner.subject ||
            !(await trust.canControl(caller.principal, caller.device.keyId))
          )
            return Response.json({ error: 'Pinned owner device required' }, { status: 403 });
          if (request.method === 'GET' && !route[2]) {
            const rows = await queries.pairs();
            return Response.json({ grants: rows.map((row) => JSON.parse(row.grant_json)) });
          }
          if (request.method === 'DELETE' && route[2] && route[3]) {
            const [calling, target] = [decodeURIComponent(route[2]), decodeURIComponent(route[3])];
            await queries.removePair(calling, target);
            if (calling === hostId) await grants.remove(pairWorkId(target));
            return new Response(null, { status: 204 });
          }
          if (request.method !== 'POST' || route[2]) return Response.json({ error: 'Method refused' }, { status: 405 });
          try {
            const body = (await request.json()) as { grant?: FederationEnvelope<'po/grant/v1'> };
            const grant = body?.grant;
            const p = grant?.payload;
            const pin = trust.pinnedDevice(caller.principal, caller.device.keyId);
            const now = ports.now();
            const roster = network?.roster?.();
            const rostered = (id: string) => roster?.hosts.filter((host) => host.hostId === id) ?? [];
            const [from, to] = p ? [rostered(p.callingHostId), rostered(p.targetHostId)] : [[], []];
            if (
              !grant ||
              !p ||
              !pin ||
              !roster ||
              roster.expiresAt <= now ||
              !verifyEnvelope(pin.publicKey, 'po/grant/v1', grant, Math.max(now, p.notBefore), ports.crypto) ||
              p.issuedAt > now + FEDERATION_FRESHNESS.clockSkew ||
              p.issuer !== current.owner.issuer ||
              p.subject !== current.owner.subject ||
              p.deviceKeyId !== caller.device.keyId ||
              p.networkId !== current.ownerNetworkId ||
              typeof p.grantId !== 'string' ||
              !p.grantId ||
              !Number.isSafeInteger(p.notBefore) ||
              p.notBefore > now + FEDERATION_FRESHNESS.clockSkew ||
              p.expiresAt - p.issuedAt > FEDERATION_FRESHNESS.grant ||
              now >= p.expiresAt - FEDERATION_FRESHNESS.clockSkew ||
              (p.revocationEpoch ?? 0) !== pin.revocationEpoch ||
              !exactPairGrant(p) ||
              // This host is exactly one end of the pair.
              (p.callingHostId === hostId) === (p.targetHostId === hostId) ||
              p.callingHostId === p.targetHostId ||
              // Both ends sit in the verified roster under this owner, at the enrollments the grant names.
              from.length !== 1 ||
              to.length !== 1 ||
              [from[0], to[0]].some(
                (host) => host.owner.issuer !== current.owner!.issuer || host.owner.subject !== current.owner!.subject,
              ) ||
              federationEnrollmentGeneration(from[0].enrollmentGeneration) !==
                federationEnrollmentGeneration(p.callingEnrollmentGeneration) ||
              federationEnrollmentGeneration(to[0].enrollmentGeneration) !==
                federationEnrollmentGeneration(p.targetEnrollmentGeneration)
            )
              throw new Error('Invalid pair grant');
            await queries.savePair({
              calling: p.callingHostId,
              target: p.targetHostId,
              grant_json: JSON.stringify(grant),
            });
            return Response.json({ grantId: p.grantId }, { status: 201 });
          } catch {
            return Response.json({ error: 'Invalid pair grant' }, { status: 400 });
          }
        },
        /** The ports the Calendar package's pair binds. Each call reads the roster, device pin and grant again. */
        hostPair: {
          async grant(pair: { callingHostId: string; targetHostId: string }) {
            const held = await pairGrant(pair.callingHostId, pair.targetHostId);
            const owner = ports.store.read().owner;
            const pin = owner && held ? trust.pinnedDevice(owner, held.payload.deviceKeyId) : undefined;
            if (!held) return undefined;
            return {
              payload: held.payload,
              revoked: false,
              ownerDeviceConsent:
                !!owner &&
                !!pin &&
                held.payload.issuer === owner.issuer &&
                held.payload.subject === owner.subject &&
                (held.payload.revocationEpoch ?? 0) === pin.revocationEpoch &&
                verifyEnvelope(
                  pin.publicKey,
                  'po/grant/v1',
                  held,
                  Math.max(ports.now(), held.payload.notBefore),
                  ports.crypto,
                ),
            };
          },
          async send(request: {
            targetHostId: string;
            grantId: string;
            operation: string;
            body: Record<string, unknown>;
          }) {
            if (!(PAIR_OPERATIONS as readonly string[]).includes(request.operation))
              throw new Error('Unsupported Calendar host pair operation.');
            const held = await pairGrant(hostId, request.targetHostId);
            if (!held || held.payload.grantId !== request.grantId || !exactPairGrant(held.payload))
              throw new Error('No current Calendar host pair consent covers this.');
            const workId = pairWorkId(request.targetHostId);
            if ((await grants.read(workId))?.grant.signature !== held.signature) await grants.save(workId, held);
            // The path is fixed here and the endpoint comes from the roster, never from the caller.
            const response = await delegatedRequest(
              workId,
              held,
              request.targetHostId,
              `/api/network/calendar-host-pair/${request.operation}`,
              JSON.stringify(request.body),
            );
            const answer = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
            if (!response.ok)
              throw new Error(typeof answer?.error === 'string' ? answer.error : `Host refused (${response.status}).`);
            return answer;
          },
        },
        async requestConsent(request: Request): Promise<Response | undefined> {
          const match = /^\/api\/network\/workspaces\/([^/]+)\/consents(?:\/([^/]+)\/([^/]+))?$/.exec(
            new URL(request.url).pathname,
          );
          if (!match) return undefined;
          const caller = await boundary.verify(request.clone());
          const current = ports.store.read();
          if (
            !caller ||
            caller.via ||
            !current.owner ||
            caller.principal.issuer !== current.owner.issuer ||
            caller.principal.subject !== current.owner.subject ||
            !(await trust.canControl(caller.principal, caller.device.keyId))
          )
            return Response.json({ error: 'Pinned owner device required' }, { status: 403 });
          const workspaceId = decodeURIComponent(match[1]);
          if (!(await ports.workspaceExists?.(workspaceId)))
            return Response.json({ error: 'Workspace not found' }, { status: 404 });
          if (request.method === 'GET' && !match[2])
            return Response.json({
              consents: await consents(workspaceId),
              candidates: (await network?.candidates?.(workspaceId, current.owner, await consents(workspaceId))) ?? [],
            });
          if (request.method === 'DELETE' && match[2] && match[3]) {
            await queries.removeProvider(workspaceId, decodeURIComponent(match[2]), decodeURIComponent(match[3]));
            return new Response(null, { status: 204 });
          }
          if (request.method !== 'POST' || match[2]) return Response.json({ error: 'Method refused' }, { status: 405 });
          try {
            const value = await request.json();
            if (!value || typeof value !== 'object') throw new Error('Invalid consent body');
            const body = value as Record<string, unknown>;
            if (
              typeof body.providerHostId !== 'string' ||
              typeof body.packageName !== 'string' ||
              !Array.isArray(body.grants) ||
              (body.grants.length !== 2 &&
                !(
                  body.packageName === directoryPackage &&
                  body.grants.length === 1 &&
                  directoryGrant(body.grants[0].payload)
                ))
            )
              throw new Error('Two owner grants required');
            const manifest = await network?.manifest?.(body.providerHostId);
            const packageName = body.packageName;
            const pkg = manifest?.packages.find((pkg) => pkg.name === packageName);
            if (!pkg) throw new Error('A verified provider manifest is required');
            const grants = body.grants as FederationEnvelope<'po/grant/v1'>[];
            const pin = trust.pinnedDevice(caller.principal, caller.device.keyId);
            const now = ports.now();
            for (const grant of grants) {
              const p = grant.payload;
              if (
                !pin ||
                !verifyEnvelope(pin.publicKey, 'po/grant/v1', grant, Math.max(now, p.notBefore), ports.crypto) ||
                p.issuedAt > now + FEDERATION_FRESHNESS.clockSkew ||
                p.issuer !== current.owner.issuer ||
                p.subject !== current.owner.subject ||
                p.deviceKeyId !== caller.device.keyId ||
                p.workspaceId !== workspaceId ||
                p.networkId !== current.ownerNetworkId ||
                p.targetHostId !== body.providerHostId ||
                p.callingHostId !== hostId ||
                p.redelegable !== false ||
                !Number.isSafeInteger(p.notBefore) ||
                p.notBefore > now + FEDERATION_FRESHNESS.clockSkew ||
                p.expiresAt - p.issuedAt > FEDERATION_FRESHNESS.grant ||
                now >= p.expiresAt - FEDERATION_FRESHNESS.clockSkew ||
                (p.revocationEpoch ?? 0) !== pin.revocationEpoch
              )
                throw new Error('Invalid owner grant');
            }
            if (
              grants.length === 1 &&
              !pkg.operations.some((op) => op.scope === 'workspace' && op.names.includes(directoryOperation))
            )
              throw new Error('Unsupported directory operation');
            const validation =
              grants.length === 1
                ? { ok: true as const, expiresAt: grants[0].payload.expiresAt }
                : (ports.validateProviderGrants?.(
                    grants.map((grant) => grant.payload),
                    body.packageName,
                    pkg.operations.find((op) => op.scope === 'workspace')?.names ?? [],
                  ) ?? { ok: false as const, error: 'Provider consent unavailable' });
            if (!validation.ok) throw new Error(validation.error);
            const record: FederationProviderConsent = {
              workspaceId,
              providerHostId: body.providerHostId,
              packageName: body.packageName,
              owner: current.owner,
              grants,
              createdAt: now,
              expiresAt: validation.expiresAt,
            };
            await queries.saveProvider({
              workspace: workspaceId,
              host: record.providerHostId,
              package: record.packageName,
              record_json: JSON.stringify(record),
            });
            return Response.json(record, { status: 201 });
          } catch (error) {
            return Response.json(
              {
                error: error instanceof Error ? error.message : 'Invalid consent',
              },
              { status: 400 },
            );
          }
        },
        /**
         * One answer for each person whose settings grant this host holds: its owner, and on a team host each
         * teammate. `removed` ends that person's copy here; any other refusal keeps the last one.
         */
        async accountSettings(): Promise<unknown[]> {
          const state = ports.store.read();
          const team = hostTeam();
          const answers: unknown[] = [];
          for (const workId of await grants.under(GLOBAL_SETTINGS_READ_OPERATION)) {
            const work = await grants.read(workId);
            const g = work?.grant.payload;
            if (
              !work ||
              !g ||
              g.callingHostId !== hostId ||
              g.workspaceId !== 'account' ||
              !g.operations.includes(GLOBAL_SETTINGS_READ_OPERATION)
            )
              continue;
            const person = { issuer: g.issuer, subject: g.subject };
            const binding = { ...person, org: g.networkId };
            const refused = (code: 'removed' | 'unavailable') => answers.push({ ok: false, code, binding });
            try {
              if (workId !== GLOBAL_SETTINGS_READ_OPERATION) {
                // A team that cannot be named yet removes nobody.
                if (team === 'loading') {
                  refused('unavailable');
                  continue;
                }
                // The grant stands while its person is on the team, their device is paired here and it has not run out.
                // ponytail: a device revoked at the sign-in server but still paired here keeps its grant until that
                // runs out (30 days at most). Ask the issuer for the device's revocation epoch here if that matters.
                const stands =
                  workId === `${GLOBAL_SETTINGS_READ_OPERATION}/${g.subject}` &&
                  team?.issuer === g.issuer &&
                  team.org === g.networkId &&
                  team.role(g.subject) !== undefined &&
                  ports.now() < g.expiresAt &&
                  state.pins.some(
                    (pin) =>
                      pin.deviceKeyId === g.deviceKeyId &&
                      pin.person.issuer === g.issuer &&
                      pin.person.subject === g.subject,
                  );
                const here = stands ? await ports.memberSettings?.(person, g.networkId) : 'left';
                if (here === 'left') {
                  await grants.remove(workId);
                  refused('removed');
                } else if (here) answers.push({ ok: true, yaml: here.yaml, binding });
                else refused('unavailable');
                continue;
              }
              if (
                g.issuer !== state.owner?.issuer ||
                g.subject !== state.owner.subject ||
                g.networkId !== state.ownerNetworkId
              )
                continue;
              // The sign-in server rechecks the grant, the device and the membership before every token.
              if (!(await grants.token(workId))) {
                refused('unavailable');
                continue;
              }
              const here = await ports.memberSettings?.(person, g.networkId);
              if (here === 'left') refused('removed');
              else if (here) answers.push({ ok: true, yaml: here.yaml, binding });
              else {
                const response = await delegatedRequest(
                  workId,
                  work.grant,
                  g.targetHostId,
                  `/api/networks/${encodeURIComponent(g.networkId)}/network/${GLOBAL_SETTINGS_READ_OPERATION}`,
                  '{}',
                );
                const answer = response.ok
                  ? ((await response.json()) as {
                      binding?: Partial<typeof binding>;
                    } | null)
                  : undefined;
                // An answer about anyone else is no answer.
                if (
                  answer?.binding?.issuer === binding.issuer &&
                  answer.binding.subject === binding.subject &&
                  answer.binding.org === binding.org
                )
                  answers.push(answer);
                else refused('unavailable');
              }
            } catch {
              // One person's unreachable sign-in server must not cost the others their refresh.
              refused('unavailable');
            }
          }
          return answers;
        },
        network,
        close,
        unlink,
        acceptRemovalReceipt,
        trust,
        database,
        enrollAccount: createHubQrEnrollment({
          hostCrypto: ports.hostCrypto,
          crypto: ports.crypto,
          hostId,
          publicKey,
          trust,
          now: () => ports.now(),
          sign: (payload) => ({
            ...sign('po/hub-enrollment/v1', payload),
            tag: 'po/hub-enrollment/v1',
          }),
        }),
      };
    } catch (error) {
      await close();
      throw error;
    }
  }
  function service(): Promise<Awaited<ReturnType<typeof open>>> {
    if (closing) return Promise.reject(new Error('Federation is closed.'));
    if (retiring) return retiring.then(service);
    return (opened ??= open().then(
      (value) => {
        if (!closing && !retiring) activeHostRequests = value.network?.hostRequests;
        return value;
      },
      (error: unknown) => {
        opened = undefined;
        throw error;
      },
    ));
  }
  function retire() {
    activeHostRequests = undefined;
    return (retiring ??= (async () => {
      try {
        await (await opened)?.close();
      } finally {
        opened = undefined;
        retiring = undefined;
      }
    })());
  }
  return {
    team: hostTeam,
    /** What a paired device is on this host, from the account it enrolled with or the proof its request carried. */
    callerAccess(
      deviceId: string,
      verified?: import('@agimon-ai/po-web-security/deviceProof').FederationCaller,
    ): CallerAccess {
      const team = ownerTeam();
      if (!team) return undefined;
      // Until the team can be named nobody can be, so nobody is admitted.
      if (team === 'loading') return 'refused';
      const state = ports.store.read();
      const shared = team.size > 1;
      const pin = state.pins.find((held) => held.pairingId === deviceId || held.trustedDeviceId === deviceId);
      const person = verified?.principal ?? pin?.person;
      const keyId = verified?.device.keyId ?? pin?.deviceKeyId;
      // A device bound to nobody this sign-in server knows is the owner's own pairing: fine alone, refused on a team.
      if (!person || !keyId || person.issuer !== team.issuer) return shared ? 'refused' : undefined;
      if (person.subject !== state.owner?.subject) {
        // Someone else's account is a teammate or nobody. It never becomes the host's own device again, even
        // after the team is gone.
        if (team.role(person.subject) === undefined) return 'refused';
      } else if (!shared) return undefined;
      // Administering the host takes the owner's own device, enrolled at this computer's QR code.
      const owns =
        person.subject === state.owner?.subject &&
        pin?.source === 'qr' &&
        pin.person.issuer === person.issuer &&
        pin.person.subject === person.subject;
      return {
        access: owns ? 'owner' : 'member',
        // A proof that was verified is passed on whole, with the host it came through.
        caller: verified ?? {
          principal: { issuer: person.issuer, subject: person.subject },
          org: team.org,
          device: { keyId },
        },
      };
    },
    federationHost() {
      const hostPublicKey = ports.publicKey();
      if (!hostPublicKey) return undefined;
      const state = ports.store.read();
      // A re-QR after removal must claim the next generation; the phone cannot know it otherwise.
      const removed = Math.max(0, ...(state.removedEnrollments ?? []).map((row) => row.generation));
      return {
        hostId: state.hostId ?? hostPublicKey,
        hostPublicKey,
        enrollmentGeneration: state.owner ? federationEnrollmentGeneration(state.enrollmentGeneration) : removed + 1,
      };
    },
    async verify(request: Request) {
      const state = ports.store.read();
      if (!state.owner || !state.ownerNetworkId || !state.issuers?.some((pin) => pin.issuer === state.owner!.issuer))
        return undefined;
      return (await service()).verify(request);
    },
    async enrollAccount(
      pairingId: string,
      proof: FederationEnvelope<'po/hub-enrollment/v1'>,
      trustedDeviceId?: string,
    ) {
      return (await service()).enrollAccount(pairingId, proof, trustedDeviceId);
    },
    async bindAccountDevice(pairingId: string, trustedDeviceId: string) {
      return (await service()).trust.bindAccountDevice(pairingId, trustedDeviceId);
    },
    async acceptRemovalReceipt(input: unknown) {
      return (await service()).acceptRemovalReceipt(input);
    },
    async unlinkAccount(sealedDeviceId: string) {
      const opened = await service();
      if (!(await opened.trust.canUnlink(sealedDeviceId))) return false;
      await opened.unlink('owner-request');
      return true;
    },
    async claimAccount(claim: FederationEnvelope<'po/hub-claim/v1'>) {
      const accepted = await (await service()).trust.claim(claim);
      if (!accepted) return false;
      if (!claim.payload.networkId) return true;
      const issuer = claim.payload.issuer;
      // Discovery is reached only after the locally pinned device's claim succeeds.
      const response = await ports.fetch(`${issuer}/api/auth/roster-metadata`, {
        redirect: 'manual',
      });
      if (!response.ok) throw new Error('Roster issuer discovery unavailable');
      const metadata: unknown = await response.json();
      if (
        !metadata ||
        typeof metadata !== 'object' ||
        !('issuer' in metadata) ||
        metadata.issuer !== issuer ||
        !('rosterPublicKey' in metadata) ||
        typeof metadata.rosterPublicKey !== 'string' ||
        !/^[A-Za-z0-9_-]{1,512}$/.test(metadata.rosterPublicKey)
      )
        throw new Error('Invalid roster issuer discovery');
      const current = ports.store.read();
      if (
        !(await ports.store.save({
          ...current,
          issuers: current.issuers?.map((pin) =>
            pin.issuer === issuer ? { ...pin, rosterPublicKey: metadata.rosterPublicKey as string } : pin,
          ),
        }))
      )
        throw new Error('Roster issuer pin could not persist');
      // Recompose using the newly pinned issuer rather than a pre-claim network instance.
      await retire();
      return true;
    },
    async acceptNetworkRelay(socket: import('@agimon-ai/po-core/packageApi').PoApiSocket, url: URL): Promise<void> {
      const current = ports.store.read();
      if (!current.owner || !current.ownerNetworkId) {
        socket.close();
        return;
      }
      const network = (await service()).network;
      if (!network?.acceptRelay) {
        socket.close();
        return;
      }
      await network.acceptRelay(socket, url);
    },
    client: {
      hostId: () => ports.store.read().hostId,
      owner: () => ports.store.read().owner,
      saveGrant: async (workId, grant) => (await service()).client.saveGrant(workId, grant),
      fire: async (workId, request) => (await service()).client.fire(workId, request),
      calendarAuthorities: async () => (await service()).client.calendarAuthorities!(),
      calendarCall: async (request, workId) => (await service()).client.calendarCall!(request, workId),
      calendarWorker: async (request, workId) => (await service()).client.calendarWorker!(request, workId),
    } satisfies PoFederationClient,
    async hostRequests(): Promise<Omit<import('@agimon-ai/po-core/modelGateway').HostRequests, 'machineName'>> {
      const current = async () => {
        const state = ports.store.read();
        if (!state.owner || !state.ownerNetworkId) return undefined;
        return (await service()).network?.hostRequests;
      };
      await current();
      return {
        hosts: () => (ports.store.read().owner ? (activeHostRequests?.hosts() ?? []) : []),
        fetch: async (hostId, request) => (await current())?.fetch(hostId, request),
        verify: async (request, prefix) => (await current())?.verify(request, prefix),
      };
    },
    /**
     * Ports for the Calendar package's owned-host pair. Unclaimed or unlinked, there is no self, roster or grant,
     * so the pair finds nothing and refuses.
     */
    calendarHostPair: {
      now: () => ports.now(),
      self: () => {
        const state = ports.store.read();
        return state.owner && state.ownerNetworkId
          ? {
              hostId: state.hostId ?? ports.publicKey() ?? '',
              owner: state.owner,
              enrollmentGeneration: federationEnrollmentGeneration(state.enrollmentGeneration),
            }
          : undefined;
      },
      roster: async () => {
        const state = ports.store.read();
        return state.owner && state.ownerNetworkId ? (await service()).network?.roster?.() : undefined;
      },
      grant: async (pair: { callingHostId: string; targetHostId: string }) => {
        const state = ports.store.read();
        return state.owner && state.ownerNetworkId ? (await service()).hostPair.grant(pair) : undefined;
      },
      send: async (request: Parameters<Awaited<ReturnType<typeof open>>['hostPair']['send']>[0]) =>
        (await service()).hostPair.send(request),
    },
    async networkPeer(): Promise<unknown> {
      return (await service()).network?.peer;
    },
    /** One signed call to the account's cloud host; `undefined` while this hub is not enrolled in a network. */
    async accountCall(operation: string, input: unknown, grant?: unknown): Promise<unknown> {
      const state = ports.store.read();
      if (!state.owner || !state.ownerNetworkId) return undefined;
      const active = await service();
      if (operation === GLOBAL_SETTINGS_READ_OPERATION) return active.accountSettings?.();
      return active.network?.accountCall?.(operation, input, grant);
    },
    async startNetwork() {
      const state = ports.store.read();
      if (state.owner && state.ownerNetworkId) await service();
    },
    async networkComposition() {
      const state = ports.store.read();
      const team = hostTeam();
      if (!state.owner || !state.ownerNetworkId) return {};
      return {
        network: {
          hostId: (await service()).hostId,
          networkId: state.ownerNetworkId,
          // Phones bind a removal to this enrollment, so a later re-QR (generation + 1) is never purged by it.
          enrollmentGeneration: federationEnrollmentGeneration(state.enrollmentGeneration),
          // The team this host admits, so a teammate's phone knows whose settings it may hand over here.
          ...(team && team !== 'loading' ? { team: team.org } : {}),
        },
      };
    },
    async workspaceProviders(workspaceId: string) {
      const state = ports.store.read();
      if (!state.owner || !state.ownerNetworkId) return {};
      const opened = await service();
      const providers = await opened.network?.providers?.(workspaceId, state.owner, await opened.consents(workspaceId));
      return providers ? { providers } : {};
    },
    async executionRequest(request: ExecutionRequest): Promise<Response> {
      return (await service()).executionRequest(request);
    },
    async requestNetwork(request: Request, paired?: CallerAccess): Promise<Response | undefined> {
      const path = new URL(request.url).pathname;
      if (path === '/api/web-plugin-inventory') {
        if (request.method !== 'GET') return new Response('Method refused', { status: 405 });
        const state = ports.store.read();
        const webPlugins: Record<
          string,
          NonNullable<import('@agimon-ai/po-core').FederationCapabilities['webPlugins']>
        > = {};
        if (state.owner && state.ownerNetworkId) {
          const opened = await service();
          const ids = opened.network?.rosterHostIds?.() ?? [];
          for (const id of ids) {
            const manifest = await opened.network?.manifest?.(id);
            if (manifest) webPlugins[id] = manifest.webPlugins ?? [];
          }
        }
        return Response.json(
          {
            networkId: state.ownerNetworkId ?? null,
            hostId: state.hostId ?? ports.publicKey(),
            webPlugins,
          },
          { headers: { 'cache-control': 'no-store' } },
        );
      }
      const nested = /^\/api\/networks\/([^/]+)\/network\/[^/]+$/.exec(path);
      if (
        !nested &&
        !/^\/api\/network\/[^/]+$/.test(path) &&
        !path.startsWith('/api/network/workspaces/') &&
        !path.startsWith('/api/network/calendar-host-pair/')
      )
        return undefined;
      const state = ports.store.read();
      if (nested && decodeURIComponent(nested[1]) !== state.ownerNetworkId)
        return Response.json({ error: 'Network not found' }, { status: 404 });
      if (!state.owner || !state.ownerNetworkId) return Response.json({ error: 'Unclaimed hub' }, { status: 401 });
      const opened = await service();
      const directory = await opened.requestDirectory(request);
      if (directory) return directory;
      const execution = await opened.requestExecution(request);
      if (execution) return execution;
      const calendar = await opened.requestCalendar(request);
      if (calendar) return calendar;
      const pair = await opened.requestHostPair(request);
      if (pair) return pair;
      const settings = await opened.requestSettingsConsent(request, paired);
      if (settings) return settings;
      const consent = await opened.requestConsent(request);
      if (consent) return consent;
      return (
        (await opened.network?.request(request)) ?? Response.json({ error: 'Network unavailable' }, { status: 401 })
      );
    },
    close() {
      return (closing ??= retire());
    },
  };
}
