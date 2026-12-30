import { t } from '@agimon-ai/po-core/native';
import * as SecureStore from 'expo-secure-store';

/** Kept apart from `po.hosts.v2`: a cloud host has no pairing keys, signer or trusted device. */
export const CLOUD_HOSTS_KEY = 'po.cloud-hosts.v1';
export const PO_CLOUD_FEDERATION_HOST_ID = 'po-cloud';

const OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const ORG_ID = /^[a-zA-Z0-9_-]{1,128}$/u;
const API_PREFIX = /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/u;
const RELAY_HOST_ID = /^relay-[a-zA-Z0-9_-]{43}$/u;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{1,512}$/u;

/** A Po Cloud org reached with the person's identity session cookie, not a QR pairing. */
export interface CloudHostRecord {
  kind: 'cloud';
  id: string;
  origin: string;
  label: string;
  displayName?: string;
  federationHostId?: typeof PO_CLOUD_FEDERATION_HOST_ID;
  person: { issuer: string; subject: string };
  /** The org id sent as `x-po-org`. */
  networkId: string;
  /** The org's personal workspace from `personal-org`: where a new session starts by default. */
  workspaceId?: string;
  /** Hosted Po Cloud: signed in with its own email-code session, its cloud API under this path of `origin`. */
  hosted?: { apiPrefix: string };
  /**
   * A distinct computer discovered through the hosted account, never a paired host. Its bundle signer, when Cloud
   * lists one, lets the phone check that computer's plugins and run it as it runs a paired computer.
   */
  computer?: {
    hostId: string;
    generation: number;
    publicKey?: string;
    protocolVersion?: 1;
    state?: 'linked_off' | 'host_stopped' | 'online' | 'offline' | 'incompatible';
    grantEpoch?: string;
    authorizedCount?: number;
    terminal?: 'host_stopped' | 'grant_revoked' | 'device_disconnected';
  };
  /** ISO 8601, when Cloud last heard this computer close remote access at its own time limit. Only while it is offline. */
  closedAtLimit?: string;
}

export function isCloudHost(host: object): host is CloudHostRecord {
  return 'kind' in host && host.kind === 'cloud';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validDisplayName(value: string): boolean {
  return value === value.trim() && value.length >= 1 && value.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function httpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}

function computerOf(value: unknown): CloudHostRecord['computer'] {
  if (!isRecord(value) || typeof value.hostId !== 'string' || !RELAY_HOST_ID.test(value.hostId)) return undefined;
  const generation = value.generation;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) return undefined;
  return {
    ...(value.protocolVersion === 1 ? { protocolVersion: 1 as const } : {}),
    ...(value.state === 'linked_off' ||
    value.state === 'host_stopped' ||
    value.state === 'online' ||
    value.state === 'offline' ||
    value.state === 'incompatible'
      ? { state: value.state }
      : {}),
    ...(typeof value.grantEpoch === 'string' && /^[!-~]{1,256}$/u.test(value.grantEpoch)
      ? { grantEpoch: value.grantEpoch }
      : {}),
    ...(typeof value.authorizedCount === 'number' &&
    Number.isSafeInteger(value.authorizedCount) &&
    value.authorizedCount >= 0
      ? { authorizedCount: value.authorizedCount }
      : {}),
    ...(value.terminal === 'host_stopped' ||
    value.terminal === 'grant_revoked' ||
    value.terminal === 'device_disconnected'
      ? { terminal: value.terminal }
      : {}),
    hostId: value.hostId,
    generation,
    ...(typeof value.publicKey === 'string' && PUBLIC_KEY.test(value.publicKey) ? { publicKey: value.publicKey } : {}),
  };
}

function cloudHostOf(value: unknown): CloudHostRecord | undefined {
  if (
    !isRecord(value) ||
    value.kind !== 'cloud' ||
    typeof value.id !== 'string' ||
    !UUID.test(value.id) ||
    !httpsOrigin(value.origin) ||
    typeof value.label !== 'string' ||
    typeof value.networkId !== 'string' ||
    !ORG_ID.test(value.networkId) ||
    !isRecord(value.person) ||
    !httpsOrigin(value.person.issuer) ||
    typeof value.person.subject !== 'string' ||
    !value.person.subject
  )
    return undefined;
  const computer = computerOf(value.computer);
  if (
    value.computer !== undefined &&
    (!computer ||
      !isRecord(value.hosted) ||
      value.hosted.apiPrefix !== '/hosts/cloud' ||
      value.origin !== value.person.issuer)
  )
    return undefined;
  return {
    kind: 'cloud',
    id: value.id,
    origin: value.origin,
    label: value.label,
    ...(typeof value.displayName === 'string' && validDisplayName(value.displayName)
      ? { displayName: value.displayName }
      : {}),
    ...(value.federationHostId === PO_CLOUD_FEDERATION_HOST_ID
      ? { federationHostId: PO_CLOUD_FEDERATION_HOST_ID }
      : {}),
    person: { issuer: value.person.issuer, subject: value.person.subject },
    networkId: value.networkId,
    ...(typeof value.workspaceId === 'string' && ORG_ID.test(value.workspaceId)
      ? { workspaceId: value.workspaceId }
      : {}),
    ...(isRecord(value.hosted) && typeof value.hosted.apiPrefix === 'string' && API_PREFIX.test(value.hosted.apiPrefix)
      ? { hosted: { apiPrefix: value.hosted.apiPrefix } }
      : {}),
    ...(computer ? { computer, ...closedAtLimitOf(value) } : {}),
  };
}

const closedAtLimitOf = (value: Record<string, unknown>): { closedAtLimit?: string } =>
  typeof value.closedAtLimit === 'string' && Number.isFinite(Date.parse(value.closedAtLimit))
    ? { closedAtLimit: value.closedAtLimit }
    : {};

let writes: Promise<unknown> = Promise.resolve();
function serialize<T>(run: () => Promise<T>): Promise<T> {
  const next = writes.then(run);
  writes = next.catch(() => undefined);
  return next;
}

async function read(): Promise<CloudHostRecord[]> {
  const text = await SecureStore.getItemAsync(CLOUD_HOSTS_KEY, OPTIONS);
  if (text === null) return [];
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error(t('native.cloudHosts.listInvalid', 'The saved Po Cloud list is invalid.'));
  const hosts = value.map(cloudHostOf);
  if (hosts.some((host) => host === undefined))
    throw new Error(t('native.cloudHosts.listInvalid', 'The saved Po Cloud list is invalid.'));
  return hosts as CloudHostRecord[];
}

const write = (hosts: readonly CloudHostRecord[]) =>
  SecureStore.setItemAsync(CLOUD_HOSTS_KEY, JSON.stringify(hosts), OPTIONS);

export function loadCloudHosts(): Promise<CloudHostRecord[]> {
  return serialize(read);
}

/** One record per person and org: asking again returns the saved one, keeping its id and name. */
export function ensureCloudHost(input: {
  origin: string;
  person: { issuer: string; subject: string };
  networkId: string;
  workspaceId?: string;
  hosted?: { apiPrefix: string };
}): Promise<CloudHostRecord> {
  return serialize(async () => {
    const same = (host: CloudHostRecord) => host.computer === undefined && sameCloudAccount(host, input);
    const all = await read();
    // A different hosted workspace or API path needs a fresh snapshot identity.
    // Replace the old record only after validating its replacement.
    const hosts = all.filter(
      (host) =>
        !same(host) ||
        (host.hosted?.apiPrefix === input.hosted?.apiPrefix &&
          (!input.hosted || input.workspaceId === undefined || host.workspaceId === input.workspaceId)),
    );
    const existing = hosts.find(same);
    if (existing && (existing.workspaceId || input.workspaceId === undefined)) return existing;
    if (existing) {
      // A record saved before the personal workspace was kept learns it now, keeping its id and name.
      const updated = cloudHostOf({ ...existing, workspaceId: input.workspaceId });
      if (!updated?.workspaceId) throw new Error('Po Cloud returned an invalid workspace.');
      await write(hosts.map((host) => (host === existing ? updated : host)));
      return updated;
    }
    const record = cloudHostOf({
      kind: 'cloud',
      id: crypto.randomUUID(),
      origin: input.origin,
      label: 'Po Cloud',
      federationHostId: PO_CLOUD_FEDERATION_HOST_ID,
      person: input.person,
      networkId: input.networkId,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.hosted ? { hosted: input.hosted } : {}),
    });
    if (
      !record ||
      (input.workspaceId !== undefined && record.workspaceId !== input.workspaceId) ||
      record.hosted?.apiPrefix !== input.hosted?.apiPrefix
    )
      throw new Error('Po Cloud returned an invalid organization.');
    await write([...hosts, record]);
    return record;
  });
}

function sameCloudAccount(
  a: Pick<CloudHostRecord, 'person' | 'networkId'>,
  b: Pick<CloudHostRecord, 'person' | 'networkId'>,
) {
  return a.networkId === b.networkId && a.person.issuer === b.person.issuer && a.person.subject === b.person.subject;
}

/** Apply only a complete, authenticated listing. Never alter the Cloud service or QR-paired hosts. */
export function syncCloudComputers(cloud: CloudHostRecord, listing: unknown): Promise<CloudHostRecord[]> {
  return serialize(async () => {
    if (
      cloud.computer ||
      cloud.hosted?.apiPrefix !== '/hosts/cloud' ||
      !isRecord(listing) ||
      !Array.isArray(listing.computers)
    )
      throw new Error('Invalid linked computer list.');
    const all = await read();
    if (!all.some((host) => host.id === cloud.id && host.computer === undefined && sameCloudAccount(host, cloud)))
      return [];
    const scope = (host: CloudHostRecord) => host.computer !== undefined && sameCloudAccount(host, cloud);
    const previous = all.filter(scope);
    const seen = new Set<string>();
    const records = listing.computers.map((item: unknown) => {
      const computer = computerOf(item);
      if (
        !computer ||
        seen.has(computer.hostId) ||
        !isRecord(item) ||
        typeof item.label !== 'string' ||
        !validDisplayName(item.label)
      )
        throw new Error('Invalid linked computer.');
      seen.add(computer.hostId);
      const existing = previous.find((host) => host.computer?.hostId === computer.hostId);
      return {
        kind: 'cloud' as const,
        id: existing?.id ?? crypto.randomUUID(),
        origin: cloud.origin,
        label: item.label,
        ...(existing?.displayName ? { displayName: existing.displayName } : {}),
        person: cloud.person,
        networkId: cloud.networkId,
        hosted: cloud.hosted,
        computer,
        ...closedAtLimitOf(item),
      };
    });
    if (JSON.stringify(records) !== JSON.stringify(previous))
      await write([...all.filter((host) => !scope(host)), ...records]);
    return records;
  });
}
export function renameCloudHost(id: string, displayName: string): Promise<CloudHostRecord> {
  if (!validDisplayName(displayName))
    return Promise.reject(
      new Error(t('native.cloudHosts.nameInvalid', 'Use a name of 1 to 64 characters without control characters.')),
    );
  return serialize(async () => {
    const hosts = await read();
    const host = hosts.find((entry) => entry.id === id);
    if (!host) throw new Error(t('native.cloudHosts.notSaved', 'This Po Cloud host is no longer saved.'));
    const updated = { ...host, displayName };
    await write(hosts.map((entry) => (entry === host ? updated : entry)));
    return updated;
  });
}

/** Forgets every cloud host this phone keeps for an issuer, after signing out there. Their orgs stay. */
export function removeCloudHostsFor(issuer: string): Promise<CloudHostRecord[]> {
  return serialize(async () => {
    const hosts = await read();
    const removed = hosts.filter((host) => host.person.issuer === issuer);
    if (removed.length) await write(hosts.filter((host) => host.person.issuer !== issuer));
    return removed;
  });
}

/** Forgetting a cloud host only removes it from this phone; the org and its workspaces stay. */
export function removeCloudHost(id: string): Promise<void> {
  return serialize(async () => {
    const hosts = await read();
    await write(hosts.filter((host) => host.id !== id));
  });
}
