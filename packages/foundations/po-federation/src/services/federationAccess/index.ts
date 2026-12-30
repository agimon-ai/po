import type {
  FederationEnvelope,
  FederationFireRequest,
  FederationFireReceipt,
  FederationPartialResult,
} from '@agimon-ai/po-core';
import { FEDERATION_FRESHNESS } from '@agimon-ai/po-web-security';
import {
  createFederationIssuerHttp,
  createFederationVerifier,
  type FederationFeedState,
  type FederationReplayStore,
  type FederationVerifyInput,
} from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Exit, Scope, Semaphore } from 'effect';

import {
  federationNamespace,
  admitNonce,
  saveShare,
  saveConsent,
  readShare,
  readConsent,
  readFeed,
  saveFeedState,
  readWork,
  underWork,
  deleteWork,
  listWork,
  saveWork,
  updateWork,
  readAdmission,
  claimAdmission,
  completeAdmission,
} from './storage';
import type {
  FederationDatabase,
  FederationGrantWork,
  FederationHomeAccess,
  FederationRefreshPorts,
  HubFederationBoundaryPorts,
} from './type';

export async function createFederationReplayStore(source: FederationDatabase): Promise<FederationReplayStore> {
  const database = await federationNamespace(source);
  return {
    async admit(scope, nonce, expiresAt, now) {
      if (
        !scope ||
        !nonce ||
        !Number.isSafeInteger(expiresAt) ||
        !Number.isSafeInteger(now) ||
        now < 0 ||
        expiresAt <= now ||
        expiresAt - now > FEDERATION_FRESHNESS.envelope + FEDERATION_FRESHNESS.clockSkew
      )
        return false;
      return database.transaction((tx) => admitNonce(tx, scope, nonce, expiresAt, now));
    },
  };
}

export async function createFederationHomeAccess(source: FederationDatabase): Promise<FederationHomeAccess> {
  const database = await federationNamespace(source);
  return {
    async share(workspace, person, permissions) {
      if (!permissions.every((p) => ['view', 'edit', 'run'].includes(p)))
        throw new Error('Invalid workspace permission');
      await saveShare(database, {
        workspace,
        issuer: person.issuer,
        subject: person.subject,
        permissions: JSON.stringify(permissions),
      });
    },
    async consent(workspace, person, callingHost, operations) {
      await saveConsent(database, {
        workspace,
        issuer: person.issuer,
        subject: person.subject,
        calling_host: callingHost,
        operations: JSON.stringify(operations),
      });
    },
    async permits(caller, workspace, permission, operation, grant) {
      const { issuer, subject } = caller.principal;
      const share = await readShare(database, workspace, issuer, subject);
      if (!share || !(JSON.parse(share.permissions) as string[]).includes(permission)) return false;
      if (!caller.via) return true;
      if (
        !grant ||
        grant.workspaceId !== workspace ||
        grant.issuer !== issuer ||
        grant.subject !== subject ||
        grant.grantId !== caller.via.grantId ||
        grant.callingHostId !== caller.via.callingHostId ||
        !grant.operations.includes(operation) ||
        Object.keys(grant.constraints).length !== 0
      )
        return false;
      // Unknown constraints fail closed. A provider may implement its own typed constraint evaluator.
      const consent = await readConsent(database, workspace, issuer, subject, caller.via.callingHostId);
      return !!consent && (JSON.parse(consent.operations) as string[]).includes(operation);
    },
  };
}

/** Cursor and feed records survive process reconstruction. Never share cursors across issuers. */
export async function createFederationFeedStore(source: FederationDatabase) {
  const database = await federationNamespace(source);
  return {
    async feed(issuer: string): Promise<FederationFeedState> {
      const row = await readFeed(database, issuer);
      return row ? (JSON.parse(row.state_json) as FederationFeedState) : { cursor: 0, records: [] };
    },
    async saveFeed(issuer: string, state: FederationFeedState) {
      await saveFeedState(database, { issuer, state_json: JSON.stringify(state) });
    },
  };
}

function serializeMutations() {
  const mutations = Semaphore.makeUnsafe(1);
  return async function serial<T>(work: () => Promise<T>): Promise<T> {
    const scope = Scope.makeUnsafe();
    // Mutations cannot be interrupted once admitted to the database.
    const signal = undefined;
    try {
      await Effect.runPromise(Scope.provide(mutations.takeScoped(1), scope), { signal });
      return await work();
    } finally {
      Effect.runSync(Scope.close(scope, Exit.void));
    }
  };
}

/** Durable grants and pause state. Tokens are refreshed before every expired delegated lease. */
export async function createFederationGrantStore(source: FederationDatabase, ports: FederationRefreshPorts) {
  const database = await federationNamespace(source);
  const read = async (workId: string): Promise<FederationGrantWork | undefined> => {
    const row = await readWork(database, workId);
    return row
      ? {
          workId,
          grant: JSON.parse(row.grant_json) as FederationEnvelope<'po/grant/v1'>,
          paused: !!row.paused,
          ...(row.delegated_token
            ? { delegatedToken: row.delegated_token, tokenExpiresAt: row.token_expires_at ?? undefined }
            : {}),
        }
      : undefined;
  };
  const serial = serializeMutations();
  return {
    read,
    /** The ids of the work named `workId` and of everything saved beneath it as `workId/…`. */
    async under(workId: string): Promise<string[]> {
      const rows = await underWork(database, workId);
      return rows.map((row) => row.work_id);
    },
    remove(workId: string) {
      return serial(() => deleteWork(database, workId));
    },
    purgeHost(hostId: string) {
      return serial(() =>
        database.transaction(async (tx) => {
          const rows = await listWork(tx);
          for (const row of rows) {
            const { payload } = JSON.parse(row.grant_json) as FederationEnvelope<'po/grant/v1'>;
            if (payload.callingHostId === hostId || payload.targetHostId === hostId)
              await deleteWork(tx, row.work_id, row.grant_json);
          }
        }),
      );
    },
    /** Only device-signed renewed grants replace paused work. Destination still verifies C5. */
    save(workId: string, grant: FederationEnvelope<'po/grant/v1'>) {
      return serial(async () => {
        if (ports.current && !(await ports.current(grant))) throw new Error('Grant enrollment removed');
        await saveWork(database, workId, JSON.stringify(grant));
      });
    },
    needsRenewal(grant: FederationEnvelope<'po/grant/v1'>) {
      return grant.payload.expiresAt - ports.now() <= FEDERATION_FRESHNESS.grantRenewalWindow;
    },
    token(workId: string): Promise<string | undefined> {
      return serial(async () => {
        const work = await read(workId);
        if (!work || work.paused) return undefined;
        if (ports.current && !(await ports.current(work.grant))) {
          await deleteWork(database, workId, JSON.stringify(work.grant));
          return undefined;
        }
        const now = ports.now();
        const expired = now >= work.grant.payload.expiresAt - FEDERATION_FRESHNESS.clockSkew;
        if (
          !expired &&
          work.delegatedToken &&
          work.tokenExpiresAt !== undefined &&
          now < work.tokenExpiresAt - FEDERATION_FRESHNESS.clockSkew
        )
          return work.delegatedToken;
        let refreshed: Awaited<ReturnType<FederationRefreshPorts['refresh']>>;
        try {
          refreshed = expired ? undefined : await ports.refresh(work.grant);
        } catch {
          refreshed = undefined;
        }
        const receivedAt = ports.now();
        const grantExpired = receivedAt >= work.grant.payload.expiresAt - FEDERATION_FRESHNESS.clockSkew;
        if (
          !Number.isSafeInteger(receivedAt) ||
          receivedAt < now ||
          (ports.current && !(await ports.current(work.grant))) ||
          grantExpired ||
          !refreshed ||
          !refreshed.token ||
          !Number.isSafeInteger(refreshed.expiresAt) ||
          receivedAt >= Math.min(refreshed.expiresAt, work.grant.payload.expiresAt) - FEDERATION_FRESHNESS.clockSkew ||
          refreshed.expiresAt - now > FEDERATION_FRESHNESS.delegatedToken
        ) {
          const paused = await updateWork(database, workId, JSON.stringify(work.grant), {
            paused: 1,
            delegated_token: null,
            token_expires_at: null,
          });
          if (!paused) return undefined;
          ports.emit({
            type: 'po/federation/work-paused',
            workId,
            grantId: work.grant.payload.grantId,
            reason: grantExpired ? 'grant-expired' : 'refresh-refused',
          });
          return undefined;
        }
        const saved = await updateWork(database, workId, JSON.stringify(work.grant), {
          delegated_token: refreshed.token,
          token_expires_at: Math.min(refreshed.expiresAt, work.grant.payload.expiresAt),
        });
        return saved ? refreshed.token : undefined;
      });
    },
  };
}

/** Node hub composition: same verifier as the edge, durable SQL nonces/feed and local QR pins. */
export async function createHubFederationBoundary(ports: HubFederationBoundaryPorts) {
  const storedFeed = await createFederationFeedStore(ports.database);
  const feed = {
    ...storedFeed,
    async saveFeed(issuer: string, state: FederationFeedState) {
      await storedFeed.saveFeed(issuer, state);
      const owner = ports.trust.owner();
      if (
        owner?.issuer === issuer &&
        state.records.some((row) => row.subject === owner.subject && row.deviceId === null && row.epoch === null)
      )
        await ports.accountDeleted?.();
    },
  };
  const http = createFederationIssuerHttp({
    ...feed,
    fetch: ports.fetch,
    now: () => ports.now(),
    deviceKeyProof: ports.deviceKeyProof,
    issuer: async (issuer) => ports.trust.issuer(issuer),
  });
  const verifier = createFederationVerifier({
    crypto: ports.crypto,
    hostId: ports.hostId,
    now: () => ports.now(),
    replay: await createFederationReplayStore(ports.database),
    issuer: async (issuer) => ports.trust.issuer(issuer),
    saveIssuer: async (pin) => {
      if (!(await ports.trust.saveIssuer(pin))) throw new Error('Issuer rotation could not persist');
    },
    fetchJwks: (issuer) => http.fetchJwks(issuer),
    hostKey: ports.hostKey,
    hostEnrollmentGeneration: ports.hostEnrollmentGeneration,
    authority: async (person, _org, keyId) => {
      const pin = ports.trust.pinnedDevice(person, keyId);
      const authority = pin
        ? { devicePublicKey: pin.publicKey, deviceRevoked: false, revocationEpoch: pin.revocationEpoch }
        : await http.lookupDevice(person, keyId);
      return http.checkAuthority(person, keyId, authority);
    },
    authorize: async (caller, input, grant) => {
      const owner = ports.trust.owner();
      if (
        owner?.issuer === caller.principal.issuer &&
        owner.subject === caller.principal.subject &&
        !(await ports.trust.canControl(caller.principal, caller.device.keyId))
      )
        return false;
      return ports.authorize(caller, input, grant);
    },
  });
  return {
    async verify(request: Request) {
      try {
        const scope = await ports.resolve(request);
        const token = request.headers.get('x-po-identity-token');
        const proof = request.headers.get('x-po-federation-envelope');
        if (!scope || !token || !proof) return undefined;
        const grant = request.headers.get('x-po-federation-grant');
        const url = new URL(request.url);
        return verifier.verify({
          ...scope,
          token,
          envelope: JSON.parse(proof) as FederationVerifyInput['envelope'],
          ...(grant ? { grant: JSON.parse(grant) as FederationVerifyInput['grant'] } : {}),
          method: request.method,
          canonicalTarget: url.pathname + url.search,
          body: await request.text(),
        });
      } catch {
        return undefined;
      }
    },
  };
}

/** Concurrent reads retain each provider's provenance. A write never relocates to another host. */
export async function federationPartialResults<Item>(ports: {
  hosts: readonly string[];
  /** Read cancellation. Adapters can pass the same signal to in-flight fetches. */
  signal?: AbortSignal;
  destinationHostId?: string;
  write: boolean;
  now(): number;
  request(hostId: string): Promise<Response>;
}): Promise<FederationPartialResult<Item>[]> {
  if (ports.write && !ports.destinationHostId) throw new Error('destinationHostId is required for writes');
  const hosts = ports.write ? [ports.destinationHostId!] : [...new Set(ports.hosts)];
  const request = async (hostId: string): Promise<FederationPartialResult<Item>> => {
    const response = await ports.request(hostId);
    const provenance = { hostId, fetchedAt: ports.now() };
    if (!response.ok)
      return {
        ...provenance,
        status:
          response.status === 401 || response.status === 403
            ? 'denied'
            : response.status === 503 || response.status === 504
              ? 'unavailable'
              : 'error',
        items: [],
      };
    try {
      const value: unknown = await response.json();
      const collection =
        value && typeof value === 'object'
          ? ['items', 'events', 'occurrences'].map((key) => (value as Record<string, unknown>)[key]).find(Array.isArray)
          : undefined;
      const items = Array.isArray(value) ? value : (collection ?? [value]);
      return { ...provenance, status: 'ok', items: items as Item[] };
    } catch {
      return { ...provenance, status: 'error', items: [], message: 'Invalid provider response' };
    }
  };
  // The standalone HTTP adapters have no host invocation. Keep at most eight reads active.
  const signal = ports.write ? undefined : ports.signal;
  const results: FederationPartialResult<Item>[] = [];
  let next = 0;
  async function worker() {
    while (next < hosts.length) {
      signal?.throwIfAborted();
      const index = next++;
      const hostId = hosts[index];
      try {
        results[index] = await request(hostId);
      } catch {
        results[index] = {
          hostId,
          fetchedAt: ports.now(),
          status: 'unavailable',
          items: [],
          message: 'Host unreachable',
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(hosts.length, 8) }, worker));
  signal?.throwIfAborted();
  return results;
}

/** The verifier checks C5 before this admission port runs. External effects are not exactly-once. */
export async function createFederationAdmissions(
  source: FederationDatabase,
  ports: {
    hostId: string;
    now(): number;
    admit(request: FederationFireRequest): Promise<string>;
  },
) {
  const database = await federationNamespace(source);
  const serial = serializeMutations();
  const pending = JSON.stringify({ pending: true });
  return {
    async fire(request: FederationFireRequest): Promise<FederationFireReceipt> {
      if (request.destinationHostId !== ports.hostId) throw new Error('Wrong fire destination');
      return serial(async () => {
        // Claim before prompting: external admission cannot run in a retryable database callback.
        // If its outcome is unknown, leave the claim for reconciliation instead of firing twice.
        const key = {
          occurrence_id: request.occurrenceId,
          destination: ports.hostId,
          action_digest: request.actionDigest,
        };
        const claimed = await claimAdmission(database, key, pending);
        if (!claimed) {
          const row = await readAdmission(database, key);
          if (!row || row.receipt_json === pending) throw new Error('Federation admission unresolved');
          return { ...(JSON.parse(row.receipt_json) as FederationFireReceipt), firstAdmission: false };
        }
        const sessionId = await ports.admit(request);
        const receipt: FederationFireReceipt = {
          receiptId: crypto.randomUUID(),
          firstAdmission: true,
          admittedAt: ports.now(),
          sessionId,
        };
        const completed = await completeAdmission(database, key, pending, JSON.stringify(receipt));
        if (!completed) throw new Error('Federation admission claim lost');
        return receipt;
      });
    },
  };
}
