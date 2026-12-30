import type { PoAppliedProfileIdentity } from '../exports/hubChannel';
import { isProvenOwnerIdentity, profileOwnerKey } from '../schemas/profileIdentity';
import { sha256 } from '../services/runtimeIdentity';
import { ICON_VERSION_LENGTH, parseAvatarIcon } from './headlessHubHelpers';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHubSession, HeadlessSessionProfile, SessionProfileIdentityOutcome } from './headlessHubTypes';

export interface DormantProfileRecord {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly appliedProfile?: PoAppliedProfileIdentity;
}

export interface DormantProfileCacheEntry {
  readonly ownerKey: string;
  readonly profile: HeadlessSessionProfile;
  readonly iconDataUrl?: string;
  readonly epoch: number;
}

function sameProfile(left: HeadlessSessionProfile | undefined, right: HeadlessSessionProfile | undefined): boolean {
  return (
    left?.name === right?.name && left?.displayName === right?.displayName && left?.iconVersion === right?.iconVersion
  );
}

function applyDormantOutcome(
  hub: HeadlessHubState,
  record: DormantProfileRecord,
  ownerKey: string,
  epoch: number,
  outcome: SessionProfileIdentityOutcome,
): void {
  if (hub.closed || epoch !== hub.refreshEpoch) return;
  const previous = hub.dormantProfiles.get(record.sessionId);
  if (outcome.kind === 'indeterminate') {
    if (previous !== undefined && previous.ownerKey === ownerKey) {
      hub.dormantProfiles.set(record.sessionId, { ...previous, epoch });
    }
    return;
  }
  const profileName = record.appliedProfile!.name;
  let profile: HeadlessSessionProfile;
  let iconDataUrl: string | undefined;
  if (outcome.kind === 'withdrawn') {
    profile = { name: profileName };
  } else {
    if (outcome.identity.ownerKey !== ownerKey) {
      return;
    }
    const parsedIcon = parseAvatarIcon(outcome.identity.icon);
    iconDataUrl = parsedIcon?.dataUrl;
    profile = {
      name: profileName,
      ...(outcome.identity.displayName ? { displayName: outcome.identity.displayName } : {}),
      ...(parsedIcon !== undefined ? { iconVersion: sha256(parsedIcon.dataUrl).slice(0, ICON_VERSION_LENGTH) } : {}),
    };
  }
  hub.dormantProfiles.set(record.sessionId, {
    ownerKey,
    profile,
    ...(iconDataUrl === undefined ? {} : { iconDataUrl }),
    epoch,
  });
  if (
    previous?.ownerKey !== ownerKey ||
    !sameProfile(previous?.profile, profile) ||
    previous?.iconDataUrl !== iconDataUrl
  ) {
    hub.emit({ kind: 'dormant_changed', sessionId: record.sessionId });
  }
}

export function resolveDormantProfile<CacheValue>(
  hub: HeadlessHubState,
  record: DormantProfileRecord,
  passEpoch = hub.refreshEpoch,
  passCache?: Map<string, CacheValue>,
): Promise<void> | undefined {
  if (hub.closed || passEpoch !== hub.refreshEpoch) return undefined;
  const applied = record.appliedProfile;
  if (!isProvenOwnerIdentity(applied)) {
    hub.dormantProfiles.delete(record.sessionId);
    hub.dormantProfileInflight.delete(record.sessionId);
    return undefined;
  }
  const resolver = hub.options.resolveSessionProfileIdentity;
  if (resolver === undefined) return undefined;
  const ownerKey = profileOwnerKey(applied);
  const cached = hub.dormantProfiles.get(record.sessionId);
  if (cached !== undefined && cached.ownerKey === ownerKey && cached.epoch === passEpoch) {
    return undefined;
  }
  const inflightKey = `${ownerKey}#${String(passEpoch)}`;
  const existing = hub.dormantProfileInflight.get(record.sessionId);
  if (existing !== undefined && existing.key === inflightKey) {
    return existing.promise;
  }
  if (existing !== undefined) hub.dormantProfileInflight.delete(record.sessionId);
  if (cached !== undefined && cached.ownerKey !== ownerKey) hub.dormantProfiles.delete(record.sessionId);
  const workspace = record.workspaceId ? hub.workspaces.get(record.workspaceId) : undefined;
  const root = workspace?.root || record.cwd;
  if (!root) return undefined;
  try {
    const result = resolver({
      session: {
        ...(workspace?.sandbox ? {} : hub.options.dormantProfileConfig),
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      },
      root,
      ...(workspace === undefined ? {} : { workspace }),
      profile: applied.name,
      appliedProfile: applied,
      mode: 'authoritative-rebind',
      ...(passCache === undefined ? {} : { passCache }),
    });
    if (result instanceof Promise) {
      const promise = result
        .then(
          (outcome) => {
            if (hub.dormantProfileInflight.get(record.sessionId)?.promise !== promise) return;
            applyDormantOutcome(hub, record, ownerKey, passEpoch, outcome);
          },
          (error) => {
            if (!hub.closed) {
              hub.options.onNotice?.(`dormant profile refresh failed for ${record.sessionId} (${String(error)})`);
            }
          },
        )
        .finally(() => {
          if (hub.dormantProfileInflight.get(record.sessionId)?.promise === promise) {
            hub.dormantProfileInflight.delete(record.sessionId);
          }
        });
      hub.dormantProfileInflight.set(record.sessionId, { key: inflightKey, promise });
      return promise;
    }
    applyDormantOutcome(hub, record, ownerKey, passEpoch, result);
    return undefined;
  } catch (error) {
    if (!hub.closed) {
      hub.options.onNotice?.(`dormant profile refresh failed for ${record.sessionId} (${String(error)})`);
    }
    return undefined;
  }
}

/**
 * The admitted config locators a live session resolves its profile with, as `dormantProfileConfig` does for a saved one.
 * Host-private: wire views and session scopes never copy them.
 */
export function profileConfigOf(
  options: Pick<HeadlessHubSession, 'configHomeDirectory' | 'configEnvironment'>,
): Pick<HeadlessHubSession, 'configHomeDirectory' | 'configEnvironment'> {
  const { configHomeDirectory, configEnvironment } = options;
  return {
    ...(configHomeDirectory === undefined ? {} : { configHomeDirectory }),
    ...(configEnvironment === undefined ? {} : { configEnvironment }),
  };
}

export function dormantSessionProfile(
  hub: HeadlessHubState,
  record: DormantProfileRecord,
  pass?: { cache: Map<string, unknown>; pending?: Promise<void>[] },
): HeadlessSessionProfile | undefined {
  const pending = resolveDormantProfile(hub, record, hub.refreshEpoch, pass?.cache);
  if (pending) pass?.pending?.push(pending);
  const applied = record.appliedProfile;
  if (!isProvenOwnerIdentity(applied)) return undefined;
  const ownerKey = profileOwnerKey(applied);
  const updated = hub.dormantProfiles.get(record.sessionId);
  return updated !== undefined && updated.ownerKey === ownerKey && updated.epoch === hub.refreshEpoch
    ? updated.profile
    : undefined;
}

export async function resolveDormantSessionAvatar(
  hub: HeadlessHubState,
  record: DormantProfileRecord,
): Promise<{ mimeType: string; bytes: Uint8Array; iconVersion: string } | undefined> {
  const pending = resolveDormantProfile(hub, record);
  const applied = record.appliedProfile;
  if (!isProvenOwnerIdentity(applied)) return undefined;
  const ownerKey = profileOwnerKey(applied);
  if (pending !== undefined) await pending;
  const entry = hub.dormantProfiles.get(record.sessionId);
  if (
    hub.closed ||
    entry === undefined ||
    entry.epoch !== hub.refreshEpoch ||
    entry.ownerKey !== ownerKey ||
    entry.profile.iconVersion === undefined
  ) {
    return undefined;
  }
  const parsed = parseAvatarIcon(entry.iconDataUrl);
  if (parsed === undefined) return undefined;
  return {
    mimeType: parsed.mimeType,
    bytes: parsed.bytes,
    iconVersion: entry.profile.iconVersion,
  };
}

export function refreshDormantProfiles<CacheValue>(
  hub: HeadlessHubState,
  passEpoch: number,
  passCache: Map<string, CacheValue>,
): Promise<void>[] {
  const records = hub.options.dormantSessions?.() ?? [];
  const activeIds = new Set(records.map((record) => record.sessionId));
  for (const sessionId of Array.from(hub.dormantProfiles.keys())) {
    if (!activeIds.has(sessionId)) {
      hub.dormantProfiles.delete(sessionId);
      hub.dormantProfileInflight.delete(sessionId);
    }
  }
  const tasks: Promise<void>[] = [];
  for (const record of records) {
    if (!isProvenOwnerIdentity(record.appliedProfile)) {
      hub.dormantProfileInflight.delete(record.sessionId);
      if (hub.dormantProfiles.delete(record.sessionId)) {
        hub.emit({ kind: 'dormant_changed', sessionId: record.sessionId });
      }
      continue;
    }
    const pending = resolveDormantProfile(hub, record, passEpoch, passCache);
    if (pending !== undefined) tasks.push(pending);
  }
  return tasks;
}
