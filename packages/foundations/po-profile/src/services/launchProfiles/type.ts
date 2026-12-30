import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';

import type { ProfileScope, ProfileSources } from '../profileSources/type';

/** The source id every profile read from a `profiles.yaml` carries. */
export const FILE_PROFILE_SOURCE_ID = 'files';

/** One profile a launcher may offer. Display data only: never a persona, environment, binding or secret. */
export interface LaunchProfileItem {
  readonly name: string;
  readonly identity?: {
    readonly name?: string;
    readonly icon?: string;
    readonly role?: string;
    readonly contact?: string;
  };
  /** `files`, or the id a plugin registered its source under. */
  readonly sourceId: string;
}

export interface LaunchProfileCatalog {
  readonly profiles: readonly LaunchProfileItem[];
  /** `unavailable` means a source did not become ready in time or failed; `profiles` lists what exists already. */
  readonly readiness: 'ready' | 'unavailable';
}

export interface ListLaunchProfilesInput {
  readonly files: readonly AgentProfile[];
  readonly sources: ProfileSources | undefined;
  readonly scope: ProfileScope | undefined;
  /** The request going away rejects the listing. */
  readonly invocation?: typeof PoInvocation.Service;
  readonly signal: AbortSignal;
  /** The one budget for waiting on sources. Defaults to ten seconds. */
  readonly timeoutMs?: number;
}
