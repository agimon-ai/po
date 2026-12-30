import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import {
  archiveIntegrity,
  exactPackageVersion,
  npmPackageName,
  sha512Integrity,
} from '@agimon-ai/po-core/verifiedArchive';
import { Hex } from 'effect/encoding';

import { type BrokerLockOwnership, cliHost, path } from '../../bin/hostBootstrap';

const { withBrokerLockGuard } = cliHost.drivers;

/** No credentials or caller-selected locations cross this host-owned seam. */
export interface OrgLibraryPin {
  issuer: string;
  org: string;
  personalOwner?: string;
  name: string;
  version: string;
  sha256: string;
  integrity: string;
}
export interface OrgLibraryRelease extends OrgLibraryPin {
  size: number;
  kind: 'agent' | 'runtime';
  removed: boolean;
  compiledWasm?: readonly string[];
  uploader?: string;
  cloud?: { status: 'ready' } | { status: 'desktop-only'; reason: string };
}
export interface OrgLibrarySnapshot {
  origin: string;
  org: string;
  releases: Omit<OrgLibraryRelease, 'issuer'>[];
}
export interface OrgLibraryAccountStatus {
  signedIn: boolean;
  verified?: boolean;
  offline?: boolean;
  unavailable?: boolean;
  issuer?: string;
  org?: string;
  subject?: string;
  brokerLock?: BrokerLockOwnership;
}
export interface OrgLibraryAccount {
  status(): Promise<OrgLibraryAccountStatus>;
  list(): Promise<OrgLibrarySnapshot>;
  download(pin: OrgLibraryRelease): Promise<Uint8Array>;
  onChanged?(callback: () => void): () => void;
}
export interface OrgLibraryActivation {
  /** Stage and verify before changing membership. Failure must leave previous membership intact. */
  activate(release: OrgLibraryRelease, bytes: Uint8Array, commit: () => Promise<void>): Promise<void>;
  /** Idempotent, also called when recovering a persisted revocation after a crash. */
  deactivate(pin: OrgLibraryPin): Promise<void>;
  /** Remove orphan memberships left by a crash before provenance commit. */
  retain?(pins: readonly OrgLibraryPin[]): Promise<readonly OrgLibraryPin[]>;
}
interface Receipt {
  pin: OrgLibraryRelease;
  enabled: boolean;
}
const io = BACKGROUND_CONTEXT;
const MAX_ARCHIVE = 32 * 1024 * 1024;
const pinKeys = ['issuer', 'org', 'name', 'version', 'sha256', 'integrity'] as const;
export function sameOrgLibraryPin(left: OrgLibraryPin, right: OrgLibraryPin): boolean {
  return left.personalOwner === right.personalOwner && pinKeys.every((key) => left[key] === right[key]);
}
export function orgLibraryPin(value: unknown): OrgLibraryPin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid exact plugin pin.');
  const pin = value as OrgLibraryPin;
  const personal = Object.hasOwn(pin, 'personalOwner');
  if (
    personal &&
    (typeof pin.personalOwner !== 'string' || !pin.personalOwner.trim() || pin.personalOwner.length > 8192)
  )
    throw new Error('Invalid personal plugin owner.');
  if (
    Object.keys(value).length !== pinKeys.length + Number(personal) ||
    pinKeys.some((key) => !Object.hasOwn(pin, key) || typeof pin[key] !== 'string')
  )
    throw new Error('Expected issuer, org, name, version, sha256 and integrity only, with optional personalOwner.');
  const issuer = new URL(pin.issuer);
  if (
    issuer.origin !== pin.issuer ||
    !['https:', 'http:'].includes(issuer.protocol) ||
    (issuer.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)) ||
    !pin.org ||
    pin.org.length > 8192 ||
    pin.issuer.length > 2048 ||
    pin.name.length > 214 ||
    !npmPackageName.test(pin.name) ||
    pin.version.length > 128 ||
    !exactPackageVersion.test(pin.version) ||
    !/^[a-f0-9]{64}$/u.test(pin.sha256) ||
    !sha512Integrity.test(pin.integrity)
  )
    throw new Error('Invalid exact plugin pin.');
  return {
    issuer: pin.issuer,
    org: pin.org,
    name: pin.name,
    version: pin.version,
    sha256: pin.sha256,
    integrity: pin.integrity,
    ...(personal ? { personalOwner: pin.personalOwner } : {}),
  };
}
function releaseOf(value: unknown, issuer: string, org: string): OrgLibraryRelease {
  if (!value || typeof value !== 'object') throw new Error('Invalid organization release.');
  const release = value as OrgLibraryRelease;
  const pin = orgLibraryPin({
    ...Object.fromEntries(pinKeys.map((key) => [key, release[key]])),
    issuer,
    ...(release.personalOwner !== undefined ? { personalOwner: release.personalOwner } : {}),
  });
  if (
    pin.org !== org ||
    !Number.isSafeInteger(release.size) ||
    release.size <= 0 ||
    release.size > MAX_ARCHIVE ||
    !['agent', 'runtime'].includes(release.kind) ||
    typeof release.removed !== 'boolean' ||
    (release.compiledWasm !== undefined &&
      (!Array.isArray(release.compiledWasm) ||
        release.compiledWasm.length > 32 ||
        !release.compiledWasm.every(
          (file) => typeof file === 'string' && file.length <= 256 && file.endsWith('.wasm'),
        )))
  )
    throw new Error('Invalid organization release.');
  return {
    ...pin,
    size: release.size,
    kind: release.kind,
    removed: release.removed,
    ...(release.compiledWasm ? { compiledWasm: [...release.compiledWasm] } : {}),
    ...(typeof release.uploader === 'string' ? { uploader: release.uploader } : {}),
    ...(release.cloud?.status === 'ready'
      ? { cloud: { status: 'ready' as const } }
      : release.cloud?.status === 'desktop-only' && typeof release.cloud.reason === 'string'
        ? { cloud: { status: 'desktop-only' as const, reason: release.cloud.reason } }
        : {}),
  };
}

function authorized(pin: OrgLibraryPin, status?: OrgLibraryAccountStatus) {
  return (
    pin.personalOwner === undefined ||
    (status?.signedIn &&
      status.verified === true &&
      !status.offline &&
      !status.unavailable &&
      status.issuer === pin.issuer &&
      status.org === pin.org &&
      status.subject === pin.personalOwner)
  );
}

/** Per-home exact choices. Catalog reads never enable or update a release. */
export function createOrgPluginLibrary(options: {
  fs: FileSystem;
  directory: string;
  account: OrgLibraryAccount;
  activation: OrgLibraryActivation;
  brokerLock?: BrokerLockOwnership;
}) {
  const file = path.join(options.directory, 'org-library-pins.json');
  const catalogFile = path.join(options.directory, 'org-library-catalog.json');
  let latestBrokerLock = options.brokerLock;
  const runGuarded = async <T>(action: () => Promise<T>, ownership?: BrokerLockOwnership): Promise<T> => {
    const activeLock = ownership ?? latestBrokerLock;
    if (!activeLock) return action();
    return withBrokerLockGuard(options.directory, activeLock, action);
  };
  let queue = Promise.resolve();
  const serial = <T>(action: () => Promise<T>): Promise<T> => {
    const run = queue.then(action);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const read = async (): Promise<Receipt[]> => {
    const text = await readTextIfExists(options.fs, file, io);
    if (text === undefined) return [];
    const value = JSON.parse(text) as { version: number; receipts: Receipt[] };
    if (value.version !== 1 || !Array.isArray(value.receipts)) throw new Error('Invalid local plugin provenance.');
    return value.receipts.map(({ pin, enabled }) => {
      if (typeof enabled !== 'boolean') throw new Error('Invalid local plugin provenance.');
      return { pin: releaseOf(pin, pin.issuer, pin.org), enabled };
    });
  };
  const save = (receipts: Receipt[], ownership?: BrokerLockOwnership) =>
    runGuarded(
      () => writeFileAtomic(options.fs, file, JSON.stringify({ version: 1, receipts }), io, cliHost.path),
      ownership,
    );
  const deactivate = async (
    receipts: Receipt[],
    predicate: (receipt: Receipt) => boolean,
    ownership?: BrokerLockOwnership,
  ) => {
    const revoked = receipts.filter((receipt) => receipt.enabled && predicate(receipt));
    for (const receipt of revoked) receipt.enabled = false;
    // A crash must never restore a revoked enabled receipt.
    if (revoked.length) await save(receipts, ownership);
    // Replay disabled receipts too: a previous process may have stopped after persisting revocation.
    for (const receipt of receipts) if (!receipt.enabled) await options.activation.deactivate(receipt.pin);
  };
  const readCachedReleases = async (issuer?: string, org?: string): Promise<OrgLibraryRelease[]> => {
    const cached = await readTextIfExists(options.fs, catalogFile, io);
    const previous = cached ? (JSON.parse(cached) as OrgLibrarySnapshot) : undefined;
    return previous && previous.origin === issuer && previous.org === org
      ? previous.releases
          .filter((release) => release.personalOwner === undefined)
          .map((release) => releaseOf(release, previous.origin, previous.org))
      : [];
  };
  const sync = async () => {
    let receipts = await read();
    const revokePersonal = async (status?: OrgLibraryAccountStatus) => {
      if (!receipts.some(({ pin }) => !authorized(pin, status))) return;
      await deactivate(receipts, ({ pin }) => !authorized(pin, status));
      receipts = receipts.filter(({ pin }) => authorized(pin, status));
      await save(receipts);
    };
    const status = await options.account.status().catch(async (error: unknown) => {
      await revokePersonal();
      throw error;
    });
    if (status.brokerLock) latestBrokerLock = status.brokerLock;
    const ownership = status.brokerLock ?? latestBrokerLock;
    const active = await options.activation.retain?.(receipts.filter(({ enabled }) => enabled).map(({ pin }) => pin));
    if (active) {
      let changed = false;
      for (const receipt of receipts) {
        if (receipt.enabled && !active.some((pin) => sameOrgLibraryPin(pin, receipt.pin))) {
          receipt.enabled = false;
          changed = true;
        }
      }
      if (changed) await save(receipts, ownership);
    }
    await revokePersonal(status);
    if (status.offline) {
      const releases = await readCachedReleases(status.issuer, status.org);
      return {
        releases,
        pins: receipts,
        offline: true,
        signedIn: status.signedIn,
        verified: status.verified ?? false,
        unavailable: false,
      };
    }
    await deactivate(
      receipts,
      ({ pin }) => !status.signedIn || pin.issuer !== status.issuer || pin.org !== status.org,
      ownership,
    );
    if (!status.signedIn) {
      return {
        releases: [],
        pins: receipts,
        offline: false,
        signedIn: false,
        verified: status.verified ?? true,
        unavailable: false,
      };
    }
    let snapshot: OrgLibrarySnapshot;
    try {
      snapshot = await options.account.list();
      if (
        snapshot.releases.some((release) => release.personalOwner !== undefined) ||
        receipts.some(({ pin }) => pin.personalOwner !== undefined)
      ) {
        const current = await options.account.status();
        if (current.brokerLock) latestBrokerLock = current.brokerLock;
        if (
          current.subject !== status.subject ||
          current.issuer !== status.issuer ||
          current.org !== status.org ||
          current.signedIn !== status.signedIn ||
          current.verified !== status.verified ||
          current.offline ||
          current.unavailable
        )
          throw new Error('Account changed while listing plugins.');
      }
    } catch (error) {
      await revokePersonal();
      const statusCode = (error as { status?: unknown }).status;
      if (statusCode === 401 || statusCode === 403) {
        await deactivate(receipts, () => true, ownership);
        return { releases: [], pins: receipts, offline: false, signedIn: false, verified: true, unavailable: false };
      }
      if (statusCode === 404) {
        // Cloud returned 404; nonfatal unavailable state.
        return { releases: [], pins: receipts, offline: false, signedIn: true, verified: true, unavailable: true };
      }
      // Transient transport or service failures preserve the last independently verified choices.
      if (
        error instanceof TypeError ||
        (error instanceof Error && error.name === 'TimeoutError') ||
        (error as { offline?: unknown }).offline === true ||
        statusCode === 429 ||
        (typeof statusCode === 'number' && statusCode >= 500 && statusCode <= 599)
      ) {
        const releases = await readCachedReleases(status.issuer, status.org);
        return { releases, pins: receipts, offline: true, signedIn: true, verified: false, unavailable: false };
      }
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    if (snapshot.origin !== status.issuer || snapshot.org !== status.org) {
      await revokePersonal();
      throw new Error('Organization authority changed.');
    }
    const releases = snapshot.releases
      .map((release) => releaseOf(release, snapshot.origin, snapshot.org))
      .filter((release) => authorized(release, status));
    await deactivate(
      receipts,
      ({ pin }) => !releases.some((release) => !release.removed && sameOrgLibraryPin(pin, release)),
      ownership,
    );
    await writeFileAtomic(
      options.fs,
      catalogFile,
      JSON.stringify({
        origin: snapshot.origin,
        org: snapshot.org,
        releases: snapshot.releases.filter((release) => release.personalOwner === undefined),
      }),
      io,
      cliHost.path,
    );
    return {
      releases,
      pins: receipts,
      offline: false,
      signedIn: true,
      verified: status.verified ?? true,
      unavailable: false,
    };
  };
  return {
    start(signal: AbortSignal, onNotice: (message: string) => void) {
      const refresh = () => {
        if (!signal.aborted)
          void serial(sync).catch((error: unknown) =>
            onNotice(`Organization plugin sync failed: ${error instanceof Error ? error.message : String(error)}`),
          );
      };
      const removeChanged = options.account.onChanged?.(refresh);
      const timer = setInterval(refresh, 60_000);
      timer.unref();
      const close = () => {
        clearInterval(timer);
        removeChanged?.();
      };
      if (signal.aborted) close();
      else {
        signal.addEventListener('abort', close, { once: true });
        refresh();
      }
      return close;
    },
    sync: () => serial(sync),
    enable: (value: unknown) =>
      serial(async () => {
        const pin = orgLibraryPin(value);
        const state = await sync();
        if (state.offline) {
          throw Object.assign(new Error('Reconnect to verify this exact release before enabling.'), {
            status: 503,
            offline: true,
          });
        }
        if (state.unavailable) {
          throw Object.assign(new Error('Organization plugin library is unavailable on this server.'), {
            status: 503,
            unavailable: true,
          });
        }
        if (!state.signedIn || state.verified === false) {
          throw Object.assign(new Error('Sign in and verify your organization account before enabling.'), {
            status: 401,
          });
        }
        const release = state.releases.find((release) => !release.removed && sameOrgLibraryPin(pin, release));
        if (!release) throw new Error('This exact release is not available to the signed-in organization.');
        if (
          state.pins.some(
            ({ enabled, pin: other }) =>
              enabled && other.name === pin.name && other.personalOwner !== pin.personalOwner,
          )
        )
          throw new Error('Disable the same-named plugin before changing its source.');
        const bytes = await options.account.download(release);
        if (
          bytes.byteLength !== release.size ||
          Hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))) !== release.sha256 ||
          (await archiveIntegrity(bytes)) !== release.integrity
        )
          throw new Error('Organization plugin archive integrity mismatch.');
        const after = await options.account.status();
        if (after.brokerLock) latestBrokerLock = after.brokerLock;
        if (after.offline) {
          throw Object.assign(new Error('Reconnect to verify this exact release before enabling.'), {
            status: 503,
            offline: true,
          });
        }
        if (
          !authorized(pin, after) ||
          !after.signedIn ||
          after.verified === false ||
          after.issuer !== pin.issuer ||
          after.org !== pin.org
        )
          throw new Error('Account changed while enabling plugins.');
        const receipts = state.pins.filter(
          ({ pin: previous }) => previous.name !== pin.name || previous.personalOwner !== pin.personalOwner,
        );
        receipts.push({ pin: release, enabled: true });
        let committed = false;
        try {
          await options.activation.activate(release, bytes, async () => {
            const committedAccount = await options.account.status();
            if (committedAccount.brokerLock) latestBrokerLock = committedAccount.brokerLock;
            if (committedAccount.offline) {
              throw Object.assign(new Error('Reconnect to verify this exact release before enabling.'), {
                status: 503,
                offline: true,
              });
            }
            if (
              !authorized(pin, committedAccount) ||
              !committedAccount.signedIn ||
              committedAccount.verified === false ||
              committedAccount.issuer !== pin.issuer ||
              committedAccount.org !== pin.org
            )
              throw new Error('Account changed while enabling plugins.');
            await save(receipts, committedAccount.brokerLock ?? latestBrokerLock);
            committed = true;
          });
          if (!committed) throw new Error('Plugin activation did not commit provenance.');
        } catch (error) {
          if (committed) await save(state.pins, latestBrokerLock);
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
        return { ...state, pins: receipts };
      }),
    disable: (value: unknown) =>
      serial(async () => {
        const pin = orgLibraryPin(value);
        const receipts = await read();
        const status = await options.account.status().catch(() => undefined);
        if (status?.brokerLock) latestBrokerLock = status.brokerLock;
        await deactivate(
          receipts,
          (receipt) => !authorized(receipt.pin, status) || sameOrgLibraryPin(receipt.pin, pin),
          latestBrokerLock,
        );
        return { pins: receipts.filter(({ pin }) => authorized(pin, status)) };
      }),
  };
}
