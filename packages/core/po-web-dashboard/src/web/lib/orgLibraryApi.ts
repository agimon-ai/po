import { pluginApiUrl, t } from '@agimon-ai/po-core/web';
import { browserTransport, fetchWithStepUp } from '@agimon-ai/po-web-security/browser';

const resolveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

export interface LibraryRelease {
  personalOwner?: string;
  org: string;
  name: string;
  version: string;
  sha256: string;
  integrity: string;
  size: number;
  kind: 'agent' | 'runtime';
  removed: boolean;
  issuer?: string;
  uploader?: string;
  enabled?: boolean;
  cloud?: { status: 'desktop-only' | 'agent-resources' | 'runtime-ready' | 'runtime-staging'; reason: string };
}
export interface LibrarySnapshot {
  personalOwner?: string;
  org: string;
  orgName: string;
  role: 'owner' | 'admin' | 'member';
  releases: LibraryRelease[];
  offline: boolean;
}
const PERSONAL = '/hosts/cloud/api/plugins/library/personal/releases';
const BASE = '/hosts/cloud/api/plugins/library/releases';
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const invalid = () => new Error(t('webDashboard.orgLibrary.invalid', 'The library returned an invalid response.'));

function release(value: unknown): LibraryRelease {
  if (
    !object(value) ||
    !text(value.org) ||
    (value.personalOwner !== undefined && !text(value.personalOwner)) ||
    !text(value.name) ||
    !text(value.version) ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.sha256) ||
    typeof value.integrity !== 'string' ||
    !/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(value.integrity) ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    !['agent', 'runtime'].includes(String(value.kind)) ||
    typeof value.removed !== 'boolean'
  )
    throw invalid();
  return value as unknown as LibraryRelease;
}
export const libraryReleaseId = (pin: LibraryRelease): string =>
  JSON.stringify([
    pin.issuer,
    pin.org,
    pin.name,
    pin.version,
    pin.sha256,
    pin.integrity,
    ...(pin.personalOwner ? [pin.personalOwner] : []),
  ]);
const samePin = (a: LibraryRelease, b: LibraryRelease) => libraryReleaseId(a) === libraryReleaseId(b);

async function body(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!response.ok) {
    const message =
      object(value) && text(value.error)
        ? value.error
        : t('webDashboard.orgLibrary.requestFailed', 'The library request failed.');
    throw Object.assign(new Error(message), {
      status: response.status,
      ...(object(value) && value.offline === true ? { offline: true } : {}),
      ...(object(value) && value.unavailable === true ? { unavailable: true } : {}),
    });
  }
  if (!object(value)) throw invalid();
  return value;
}

async function membership(personal = false) {
  const value = await body(
    await resolveFetch('/api/auth/bootstrap', { credentials: 'same-origin', cache: 'no-store' }),
  );
  const session = value.session;
  if (!object(session) || !text(session.org) || typeof session.role !== 'string') throw invalid();
  const roles = session.role.split(',');
  const role: LibrarySnapshot['role'] | undefined = roles.includes('owner')
    ? 'owner'
    : roles.includes('admin')
      ? 'admin'
      : roles.includes('member')
        ? 'member'
        : undefined;
  if (!role) throw invalid();
  if (personal && !text(session.userId)) throw invalid();
  return {
    ...(personal ? { personalOwner: session.userId as string } : {}),
    org: session.org,
    orgName: text(session.orgName) ? session.orgName : session.org,
    role,
  };
}
const localUrl = (action = '') => pluginApiUrl({ scope: 'host' }, 'marketplace', `/org-library${action}`);

/** Null means Desktop authoritatively reported signed out, not an empty or unreachable library. */
export async function readOrgLibrary(
  environment: 'cloud' | 'desktop',
  scope: 'org' | 'personal' = 'org',
): Promise<LibrarySnapshot | null> {
  if (environment === 'cloud') {
    const personal = scope === 'personal';
    const member = await membership(personal);
    const value = await body(
      await resolveFetch(personal ? PERSONAL : BASE, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'x-po-org': member.org },
      }),
    );
    if (!Array.isArray(value.releases)) throw invalid();
    const releases = value.releases.map(release);
    if (
      releases.some(
        (item) =>
          item.org !== member.org ||
          item.personalOwner !== member.personalOwner ||
          typeof item.enabled !== 'boolean' ||
          !text(item.uploader) ||
          !item.cloud ||
          !['desktop-only', 'agent-resources', 'runtime-ready', 'runtime-staging'].includes(item.cloud.status) ||
          typeof item.cloud.reason !== 'string',
      )
    )
      throw invalid();
    return { ...member, releases, offline: false };
  }
  const value = await body(await browserTransport.fetch(localUrl()));
  if (value.signedIn === false) return null;
  if (!Array.isArray(value.releases) || !Array.isArray(value.pins) || typeof value.offline !== 'boolean')
    throw invalid();
  const releases = value.releases.map(release);
  const pins = value.pins.map((entry) => {
    if (!object(entry) || typeof entry.enabled !== 'boolean') throw invalid();
    return { pin: release(entry.pin), enabled: entry.enabled };
  });
  const all = [...releases, ...pins.filter((entry) => entry.enabled).map((entry) => entry.pin)];
  if (all.some((item) => !text(item.issuer) || item.issuer !== all[0]?.issuer || item.org !== all[0]?.org))
    throw invalid();
  const org = all[0]?.org ?? '';
  // The Desktop bridge names the signed-in team; a plain browser on this computer has no bridge and shows the id.
  const account = await (
    globalThis as { poDesktop?: { cloud?: { status?: () => Promise<{ org?: string; team?: string }> } } }
  ).poDesktop?.cloud
    ?.status?.()
    .catch(() => undefined);
  return {
    org,
    orgName: account?.org === org && text(account.team) ? account.team : org,
    role: 'member',
    offline: value.offline,
    releases: releases.map((item) => ({
      ...item,
      enabled: !item.removed && pins.some((entry) => entry.enabled && samePin(entry.pin, item)),
    })),
  };
}

export async function changeOrgLibrary(
  environment: 'cloud' | 'desktop',
  action: 'enable' | 'disable' | 'remove' | 'restore',
  pin: LibraryRelease,
): Promise<void> {
  if (environment === 'desktop') {
    if (!pin.issuer || (action !== 'enable' && action !== 'disable')) throw invalid();
    await body(
      await fetchWithStepUp(localUrl(`/${action}`), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
        body: JSON.stringify({
          issuer: pin.issuer,
          personalOwner: pin.personalOwner,
          org: pin.org,
          name: pin.name,
          version: pin.version,
          sha256: pin.sha256,
          integrity: pin.integrity,
        }),
      }),
    );
    return;
  }
  const personal = pin.personalOwner !== undefined;
  const member = await membership(personal);
  if (
    member.org !== pin.org ||
    member.personalOwner !== pin.personalOwner ||
    (!personal && member.role === 'member') ||
    (personal && pin.kind !== 'agent' && (action === 'enable' || action === 'disable'))
  )
    throw invalid();
  await body(
    await resolveFetch(
      `${personal ? PERSONAL : BASE}/${encodeURIComponent(pin.name)}/${encodeURIComponent(pin.version)}/${pin.sha256}${action === 'remove' ? '' : `/${action}`}`,
      {
        method: action === 'remove' ? 'DELETE' : 'POST',
        credentials: 'same-origin',
        headers: { 'x-po-org': member.org, 'x-po-csrf': '1' },
      },
    ),
  );
}

export async function uploadOrgLibrary(
  org: string,
  file: File,
  format: 'zip' | 'tgz',
  kind: 'agent' | 'runtime',
  target: { scope: 'org' } | { scope: 'personal'; owner: string } = { scope: 'org' },
): Promise<void> {
  const personal = target.scope === 'personal';
  const member = await membership(personal);
  if (
    member.org !== org ||
    (personal ? member.personalOwner !== target.owner : member.role === 'member') ||
    (format === 'zip' && kind !== 'agent')
  )
    throw invalid();
  await body(
    await resolveFetch(`${personal ? PERSONAL : BASE}?format=${format}&kind=${kind}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-po-org': org, 'x-po-csrf': '1', 'content-type': 'application/octet-stream' },
      body: file,
    }),
  );
}
