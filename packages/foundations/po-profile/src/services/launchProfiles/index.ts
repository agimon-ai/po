// @scaffold-generated
import type { AgentProfile } from '@agimon-ai/po-config/profiles';

import { createDeadline, PROFILE_RESOLUTION_TIMEOUT_MS } from '../profileResolution';
import {
  FILE_PROFILE_SOURCE_ID,
  type LaunchProfileCatalog,
  type LaunchProfileItem,
  type ListLaunchProfilesInput,
} from './type';

/** The display identity of a profile, or undefined when it declares none. Name, icon, role and contact only. */
export function displayIdentity(profile: AgentProfile): LaunchProfileItem['identity'] {
  const { name, icon, role, contact } = profile.identity ?? {};
  const identity = {
    ...(name === undefined ? {} : { name }),
    ...(icon === undefined ? {} : { icon }),
    ...(role === undefined ? {} : { role }),
    ...(contact === undefined ? {} : { contact }),
  };
  return Object.keys(identity).length === 0 ? undefined : identity;
}

/** Presentation only: the persona, voice, environment and binding of a profile never leave the host. */
function launchItem(profile: AgentProfile, sourceId: string): LaunchProfileItem {
  const identity = displayIdentity(profile);
  return {
    name: profile.name,
    ...(identity === undefined ? {} : { identity }),
    sourceId,
  };
}

/**
 * The profiles a new session in a workspace can start with, for a launcher to offer.
 *
 * Waits for the sources of the workspace under one deadline, then lists what exists: a source that is slow or
 * failed costs `readiness`, never the profiles that are already there. A file profile keeps a name a source also holds.
 */
export async function listLaunchProfiles(input: ListLaunchProfilesInput): Promise<LaunchProfileCatalog> {
  input.signal.throwIfAborted();
  const { files, sources, scope } = input;
  let readiness: LaunchProfileCatalog['readiness'] = 'ready';
  if (sources !== undefined) {
    const deadline = createDeadline(input.signal, input.timeoutMs ?? PROFILE_RESOLUTION_TIMEOUT_MS, input.invocation);
    try {
      const waited = await deadline.within((signal) => sources.ready(scope, signal));
      if (waited.status !== 'done' || sources.isScopeReady?.(scope) === false) readiness = 'unavailable';
    } finally {
      deadline.dispose();
    }
  }
  const items = new Map<string, LaunchProfileItem>();
  for (const profile of files) items.set(profile.name, launchItem(profile, FILE_PROFILE_SOURCE_ID));
  for (const { sourceId, profile } of sources?.listSourced(scope) ?? []) {
    if (!items.has(profile.name)) items.set(profile.name, launchItem(profile, sourceId));
  }
  return {
    profiles: [...items.values()].sort((left, right) => left.name.localeCompare(right.name)),
    readiness,
  };
}
