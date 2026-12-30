import type { FederationEnvelope, FederationRosterHost } from '@agimon-ai/po-core/native';
import { attestationBytes, FEDERATION_FRESHNESS, federationEnvelopeFields } from '@agimon-ai/po-web-security/browser';

import type { AccountKeyPort, AccountRecord } from '../accountTrust';

export interface HostRosterRegistrationPorts {
  keys: AccountKeyPort;
  /** Read through the paired, authenticated hub connection, never issuer metadata. */
  pinnedDevice(hostId: string, record: AccountRecord): Promise<string | undefined>;
  /** Authenticated issuer request, with the current member's identity token. */
  post: (path: string, body: object) => Promise<unknown>;
  now(): number;
}

/** The phone bridges local hub trust to the issuer. Software keys retain software assurance. */
export async function registerHostInRoster(
  ports: HostRosterRegistrationPorts,
  record: AccountRecord,
  host: Pick<FederationRosterHost, 'hostId' | 'publicKey' | 'endpoints' | 'voter' | 'enrollmentGeneration'>,
  networkId?: string,
): Promise<FederationEnvelope<'po/roster/v1'>> {
  const key = await ports.keys.getPublicKey(record.alias);
  if (
    key.publicKey !== record.publicKey ||
    key.assurance !== record.assurance ||
    (await ports.pinnedDevice(host.hostId, record)) !== record.publicKey
  )
    throw new Error('Pin this device at the hub before linking it.');
  if (!networkId) {
    const linked = await ports.post('/api/networks/own-hub-link', {});
    if (
      !linked ||
      typeof linked !== 'object' ||
      !('networkId' in linked) ||
      typeof linked.networkId !== 'string' ||
      !linked.networkId
    )
      throw new Error('The identity home did not return a network.');
    networkId = linked.networkId;
  }
  const issuedAt = ports.now();
  const payload: FederationRosterHost = {
    ...host,
    networkId,
    owner: { issuer: record.issuer, subject: record.subject },
    deviceKeyId: record.deviceId,
    issuedAt,
    expiresAt: issuedAt + FEDERATION_FRESHNESS.envelope,
  };
  const entry: FederationEnvelope<'po/roster/v1'> = {
    tag: 'po/roster/v1',
    payload,
    signature: await ports.keys.sign(record.alias, attestationBytes('po/roster/v1', federationEnvelopeFields(payload))),
  };
  await ports.post(`/api/networks/${encodeURIComponent(networkId)}/hosts`, { entry, visibility: 'member' });
  return entry;
}

/** Owner-request only. Pairing stays intact, and the server retains all hub-local data. */
export async function unlinkAccountHub(request: (path: string, body: object) => Promise<unknown>): Promise<void> {
  const result = await request('/api/remote/federation/unlink', { reason: 'owner-request' });
  if (!result || typeof result !== 'object' || !('unlinked' in result) || result.unlinked !== true)
    throw new Error('The hub did not confirm unlinking. Your local data stays.');
}

/**
 * Runs on the fresh QR channel, not on an issuer-advertised host key. Returns the host's roster entry, or undefined
 * when the host is a team's and this device joined it as a teammate's.
 */
export async function claimPairedHub(
  ports: {
    keys: AccountKeyPort;
    hub: (path: string, body?: object) => Promise<unknown>;
    post: (path: string, body: object) => Promise<unknown>;
    now(): number;
  },
  record: AccountRecord,
  host: {
    hostId: string;
    hostPublicKey: string;
    origin?: string;
    /** Extra https origins the hub's owner opted in to publishing, tried after the paired origin. */
    endpoints?: readonly string[];
    enrollmentGeneration?: number;
  },
  pairing: { pairingId: string; pairedAt: number },
  networkId?: string,
) {
  // The hub advertises the generation a re-QR after removal must claim. Absent means 1, so older hubs match.
  const generation =
    host.enrollmentGeneration && host.enrollmentGeneration > 1
      ? { enrollmentGeneration: host.enrollmentGeneration }
      : {};
  const enrollmentPayload = {
    issuer: record.issuer,
    subject: record.subject,
    ...pairing,
    hostId: host.hostId,
    hostPublicKey: host.hostPublicKey,
    deviceKeyId: record.deviceId,
    devicePublicKey: record.publicKey,
    ...generation,
    issuedAt: pairing.pairedAt,
    expiresAt: pairing.pairedAt + FEDERATION_FRESHNESS.envelope,
  };
  const signed = {
    tag: 'po/hub-enrollment/v1' as const,
    payload: enrollmentPayload,
    signature: await ports.keys.sign(
      record.alias,
      attestationBytes('po/hub-enrollment/v1', federationEnvelopeFields(enrollmentPayload)),
    ),
  };
  const response = await ports.hub('/api/remote/federation/enroll', { enrollment: signed });
  if (!response || typeof response !== 'object' || !('enrollment' in response))
    throw new Error('Scan this hub’s QR once to link it to your account.');
  const enrollment = response.enrollment as FederationEnvelope<'po/hub-enrollment/v1'>;
  const { verifyAttestation } = await import('@agimon-ai/po-web-security/browser');
  if (
    enrollment?.tag !== signed.tag ||
    JSON.stringify(federationEnvelopeFields(enrollment.payload)) !==
      JSON.stringify(federationEnvelopeFields(enrollmentPayload)) ||
    !(await verifyAttestation(
      host.hostPublicKey,
      signed.tag,
      federationEnvelopeFields(enrollment.payload),
      enrollment.signature,
    ))
  )
    throw new Error('The hub enrollment could not be verified. Scan its QR again.');
  const issuedAt = ports.now();
  const payload = {
    issuer: record.issuer,
    subject: record.subject,
    hostId: host.hostId,
    hostPublicKey: host.hostPublicKey,
    deviceKeyId: record.deviceId,
    ...generation,
    enrollment,
    ...(networkId ? { networkId } : {}),
    issuedAt,
    expiresAt: Math.min(issuedAt + FEDERATION_FRESHNESS.envelope, enrollment.payload.expiresAt),
  };
  const claim = {
    tag: 'po/hub-claim/v1' as const,
    payload,
    signature: await ports.keys.sign(
      record.alias,
      attestationBytes('po/hub-claim/v1', federationEnvelopeFields(payload)),
    ),
  };
  const confirmClaim = async (send: typeof ports.post, claim: FederationEnvelope<'po/hub-claim/v1'>, path: string) => {
    const result = await send(path, { claim });
    if (!result || typeof result !== 'object' || !('claimed' in result) || result.claimed !== true)
      throw new Error('The account claim was refused. Your paired connection still works.');
  };
  // A team's host that someone else owns keeps this device as a teammate's. The enrollment above bound it, and
  // there is nothing to claim.
  const answer = await ports.hub('/api/remote/federation/claim', { claim });
  if (answer && typeof answer === 'object' && 'teammate' in answer && answer.teammate === true) return undefined;
  if (!answer || typeof answer !== 'object' || !('claimed' in answer) || answer.claimed !== true)
    throw new Error('The account claim was refused. Your paired connection still works.');
  await confirmClaim(ports.post, claim, '/hubs/claim');
  const entry = await registerHostInRoster(
    { ...ports, pinnedDevice: async () => record.publicKey },
    record,
    {
      hostId: host.hostId,
      publicKey: host.hostPublicKey,
      endpoints: [
        ...new Set([
          ...(host.origin ? [host.origin] : []),
          ...(host.endpoints ?? []).filter((url) => url.startsWith('https:')),
        ]),
      ],
      voter: false,
      ...generation,
    },
    networkId || undefined,
  );
  const linkedPayload = { ...payload, networkId: entry.payload.networkId };
  const linkedClaim = {
    tag: claim.tag,
    payload: linkedPayload,
    signature: await ports.keys.sign(
      record.alias,
      attestationBytes(claim.tag, federationEnvelopeFields(linkedPayload)),
    ),
  };
  await confirmClaim(ports.post, linkedClaim, '/hubs/claim');
  await confirmClaim(ports.hub, linkedClaim, '/api/remote/federation/claim');
  return entry;
}

/** Signed issuer orchestration works without a connection to the removed computer. */
export async function removeAccountHub(
  ports: {
    keys: AccountKeyPort;
    get(path: string): Promise<unknown>;
    post(path: string, body: object): Promise<unknown>;
    purge(): Promise<void>;
    now(): number;
  },
  record: AccountRecord,
  host: { hostId: string; publicKey: string; enrollmentGeneration: number; networkIds: readonly string[] },
): Promise<'pending-quorum' | 'not-required'> {
  const issuedAt = ports.now();
  const validity = { issuedAt, expiresAt: issuedAt + FEDERATION_FRESHNESS.envelope };
  const changes: import('@agimon-ai/po-core/native').FederationHubRemoval['changes'] = [];
  for (const networkId of new Set(host.networkIds)) {
    const value = await ports.get(`/api/networks/${encodeURIComponent(networkId)}/roster`);
    if (
      !value ||
      typeof value !== 'object' ||
      !('payload' in value) ||
      !value.payload ||
      typeof value.payload !== 'object'
    )
      throw new Error('The identity home returned an invalid roster.');
    const roster = value.payload;
    if (
      !('epoch' in roster) ||
      !Number.isSafeInteger(roster.epoch) ||
      !('hosts' in roster) ||
      !Array.isArray(roster.hosts)
    )
      throw new Error('The identity home returned an invalid roster.');
    const entry: unknown = roster.hosts.find((entry: unknown) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !('payload' in entry) ||
        !entry.payload ||
        typeof entry.payload !== 'object'
      )
        return false;
      return 'hostId' in entry.payload && entry.payload.hostId === host.hostId;
    });
    if (!entry) continue;
    if (typeof entry !== 'object' || !('payload' in entry) || !entry.payload || typeof entry.payload !== 'object')
      throw new Error('The identity home returned an invalid computer enrollment.');
    const payload = entry.payload;
    if (
      !('publicKey' in payload) ||
      payload.publicKey !== host.publicKey ||
      ('enrollmentGeneration' in payload ? payload.enrollmentGeneration : 1) !== host.enrollmentGeneration
    )
      throw new Error('The computer enrollment changed. Refresh before removing it.');
    const change = {
      networkId,
      hostId: host.hostId,
      epoch: Number(roster.epoch) + 1,
      enrollmentGeneration: host.enrollmentGeneration,
      signerKeyId: record.deviceId,
      change: { kind: 'evict' as const },
      ...validity,
    };
    changes.push({
      tag: 'po/roster/v1',
      payload: change,
      signature: await ports.keys.sign(
        record.alias,
        attestationBytes('po/roster/v1', federationEnvelopeFields(change)),
      ),
    });
  }
  const payload = {
    issuer: record.issuer,
    subject: record.subject,
    hostId: host.hostId,
    hostPublicKey: host.publicKey,
    enrollmentGeneration: host.enrollmentGeneration,
    deviceKeyId: record.deviceId,
    nonce: crypto.randomUUID().replaceAll('-', ''),
    changes,
    ...validity,
  };
  const removal = {
    tag: 'po/hub-removal/v1' as const,
    payload,
    signature: await ports.keys.sign(
      record.alias,
      attestationBytes('po/hub-removal/v1', federationEnvelopeFields(payload)),
    ),
  };
  const result = await ports.post('/api/networks/remove-hub', removal);
  if (
    !result ||
    typeof result !== 'object' ||
    !('tag' in result) ||
    result.tag !== 'po/hub-removal-receipt/v1' ||
    !('payload' in result) ||
    !result.payload ||
    typeof result.payload !== 'object' ||
    !('removal' in result.payload) ||
    JSON.stringify(result.payload.removal) !== JSON.stringify(removal) ||
    !('voterChange' in result.payload) ||
    (result.payload.voterChange !== 'pending-quorum' && result.payload.voterChange !== 'not-required')
  )
    throw new Error('The identity home did not confirm removal. Your local pairing stays.');
  await ports.purge();
  return result.payload.voterChange;
}

/** Account membership reads are authenticated through the selected identity home. */
export async function readAccountRosters(get: (path: string) => Promise<unknown>) {
  const organizations = await get('/organization/list');
  if (!Array.isArray(organizations)) throw new Error('The identity home returned invalid networks.');
  const rosters: { networkId: string; payload: Record<string, unknown> }[] = [];
  for (const organization of organizations) {
    if (
      !organization ||
      typeof organization !== 'object' ||
      !('id' in organization) ||
      typeof organization.id !== 'string'
    )
      throw new Error('The identity home returned an invalid network.');
    const value = await get(`/api/networks/${encodeURIComponent(organization.id)}/roster`);
    if (
      !value ||
      typeof value !== 'object' ||
      !('payload' in value) ||
      !value.payload ||
      typeof value.payload !== 'object'
    )
      throw new Error('The identity home returned an invalid roster.');
    const payload = value.payload as Record<string, unknown>;
    if (payload.networkId !== organization.id || !Array.isArray(payload.hosts) || !Array.isArray(payload.changes))
      throw new Error('The identity home returned an invalid roster.');
    rosters.push({ networkId: organization.id, payload });
  }
  return rosters;
}

function entryPayload(value: unknown): Record<string, unknown> | undefined {
  if (
    !value ||
    typeof value !== 'object' ||
    !('payload' in value) ||
    !value.payload ||
    typeof value.payload !== 'object'
  )
    return undefined;
  return value.payload as Record<string, unknown>;
}

export function discoverAccountComputer(
  rosters: Awaited<ReturnType<typeof readAccountRosters>>,
  hostId: string,
  record: AccountRecord,
) {
  const entries = rosters.flatMap(({ networkId, payload }) =>
    (payload.hosts as unknown[]).flatMap((value) => {
      const host = entryPayload(value);
      const owner = host?.owner;
      if (
        host?.hostId !== hostId ||
        !owner ||
        typeof owner !== 'object' ||
        !('issuer' in owner) ||
        !('subject' in owner) ||
        owner.issuer !== record.issuer ||
        owner.subject !== record.subject
      )
        return [];
      if (typeof host.publicKey !== 'string' || !Number.isSafeInteger(host.enrollmentGeneration ?? 1))
        throw new Error('The computer enrollment is invalid.');
      return [{ networkId, publicKey: host.publicKey, enrollmentGeneration: Number(host.enrollmentGeneration ?? 1) }];
    }),
  );
  if (!entries.length) throw new Error('Refresh your account before removing this computer.');
  const first = entries[0]!;
  if (
    entries.some(
      (entry) => entry.publicKey !== first.publicKey || entry.enrollmentGeneration !== first.enrollmentGeneration,
    )
  )
    throw new Error('The computer enrollment changed. Refresh before removing it.');
  return {
    hostId,
    publicKey: first.publicKey,
    enrollmentGeneration: first.enrollmentGeneration,
    networkIds: entries.map((entry) => entry.networkId),
  };
}

/** Only explicit eviction history, never a missing host or failed read, triggers cleanup. */
export async function consumeAccountEvictions(
  rosters: Awaited<ReturnType<typeof readAccountRosters>>,
  hosts: readonly { id: string; federationHostId?: string; enrollmentGeneration?: number }[],
  purge: (id: string) => Promise<void>,
) {
  for (const host of hosts) {
    if (!host.federationHostId) continue;
    const active = rosters.some(({ payload }) =>
      (payload.hosts as unknown[]).some((value) => entryPayload(value)?.hostId === host.federationHostId),
    );
    if (active) continue;
    const evicted = rosters.some(({ payload }) =>
      (payload.changes as unknown[]).some((value) => {
        const change = entryPayload(value);
        return (
          !!change &&
          change.hostId === host.federationHostId &&
          host.enrollmentGeneration !== undefined &&
          (change.enrollmentGeneration ?? 1) === host.enrollmentGeneration &&
          !!change.change &&
          typeof change.change === 'object' &&
          'kind' in change.change &&
          change.change.kind === 'evict'
        );
      }),
    );
    if (evicted) await purge(host.id);
  }
}

export interface AccountHost {
  networkId: string;
  hostId: string;
  publicKey: string;
  label: string;
  visibility: 'member' | 'org';
  canShare: boolean;
}

/** Discovery is metadata only. Never connect to an issuer-advertised endpoint or replace a QR pin. */
export async function readVisibleAccountHosts(
  get: (path: string) => Promise<unknown>,
  subject: string,
): Promise<AccountHost[]> {
  const organizations = await get('/organization/list');
  if (!Array.isArray(organizations)) throw new Error('The identity home returned invalid networks.');
  const hosts: AccountHost[] = [];
  for (const organization of organizations) {
    if (!organization || typeof organization.id !== 'string') throw new Error('Invalid account network.');
    const networkId = organization.id;
    const org = encodeURIComponent(networkId);
    const membership = (await get(`/organization/get-full-organization?organizationId=${org}`)) as {
      members?: { userId: string; role: string }[];
    };
    const role = membership?.members?.find((member) => member.userId === subject)?.role;
    const result = (await get(`/api/networks/${org}/hosts/visible`)) as {
      networkId?: string;
      hosts?: { entry?: { payload?: FederationRosterHost }; visibility?: unknown }[];
    };
    if (result?.networkId !== networkId || !Array.isArray(result.hosts)) throw new Error('Invalid account hosts.');
    for (const item of result.hosts) {
      const host = item.entry?.payload;
      if (
        !host ||
        host.networkId !== networkId ||
        typeof host.hostId !== 'string' ||
        typeof host.publicKey !== 'string' ||
        (item.visibility !== 'member' && item.visibility !== 'org')
      )
        throw new Error('Invalid account host.');
      hosts.push({
        networkId,
        hostId: host.hostId,
        publicKey: host.publicKey,
        label: host.hostId,
        visibility: item.visibility,
        canShare: role === 'owner' || role === 'admin',
      });
    }
  }
  return hosts;
}

/** Both identities must match. A changed key requires scanning again, not silently updating trust. */
export function pairedAccountHost(
  host: AccountHost,
  paired: readonly { id: string; federationHostId?: string; signer: { publicKey: string } }[],
): string | undefined {
  return paired.find(
    (candidate) => candidate.federationHostId === host.hostId && candidate.signer.publicKey === host.publicKey,
  )?.id;
}

/** An org role alone cannot share a host: the signing device must also be pinned at this hub. */
export async function setAccountHostVisibility(
  ports: {
    keys: AccountKeyPort;
    put(path: string, body: object): Promise<unknown>;
    now(): number;
    nonce(): string;
  },
  record: AccountRecord,
  host: AccountHost,
  pairing: {
    federationHostId?: string;
    signer: { publicKey: string };
    person?: { issuer: string; subject: string };
    accountDeviceKeyId?: string;
    enrollmentGeneration?: number;
  },
  visibility: 'org' | 'member',
) {
  if (
    !host.canShare ||
    pairing.federationHostId !== host.hostId ||
    pairing.signer.publicKey !== host.publicKey ||
    pairing.person?.issuer !== record.issuer ||
    pairing.person.subject !== record.subject ||
    pairing.accountDeviceKeyId !== record.deviceId
  )
    throw new Error('Use the phone pinned to this claimed host to change sharing.');
  const key = await ports.keys.getPublicKey(record.alias);
  if (key.publicKey !== record.publicKey || key.assurance !== record.assurance)
    throw new Error('Approve this phone before changing sharing.');
  const issuedAt = ports.now();
  const payload = {
    issuer: record.issuer,
    subject: record.subject,
    networkId: host.networkId,
    hostId: host.hostId,
    enrollmentGeneration: pairing.enrollmentGeneration ?? 1,
    deviceKeyId: record.deviceId,
    visibility,
    nonce: ports.nonce(),
    issuedAt,
    expiresAt: issuedAt + 60_000,
  };
  const tag = 'po/host-visibility/v1' as const;
  const authorization = {
    tag,
    payload,
    signature: await ports.keys.sign(record.alias, attestationBytes(tag, federationEnvelopeFields(payload))),
  };
  const result = (await ports.put(
    `/api/networks/${encodeURIComponent(host.networkId)}/hosts/${encodeURIComponent(host.hostId)}/visibility`,
    { visibility, authorization },
  )) as { hostId?: string; visibility?: string };
  if (result?.hostId !== host.hostId || result.visibility !== visibility)
    throw new Error('The identity home did not confirm sharing. Refresh before trying again.');
}
