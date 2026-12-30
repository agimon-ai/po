import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import type { PoAppliedProfileIdentity } from '@agimon-ai/po-core/hubChannel';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Effect, Path } from 'effect';

import type { ProfileScope, ProfileSources } from '../profileSources/type';

export type ProfileIoContext = Parameters<FileSystem['readTextFile']>[1];

export interface CandidateOwnerResult {
  readonly profile: AgentProfile;
  readonly owner: PoAppliedProfileIdentity | undefined;
}

export interface ResolvedOwnerIdentity {
  readonly name?: string;
  readonly icon?: string;
  readonly ownerKey: string;
}

export type OwnerProfileIdentityResult =
  | { readonly kind: 'resolved'; readonly identity: ResolvedOwnerIdentity; readonly owner: PoAppliedProfileIdentity }
  | { readonly kind: 'indeterminate' }
  | { readonly kind: 'withdrawn' };

export interface ResolveOwnerProfileIdentityInput {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly context: ProfileIoContext;
  readonly configRoot: string;
  readonly configHomeDirectory?: string;
  readonly configEnvironment?: Readonly<{ readonly PO_HOME?: string }>;
  readonly sources: ProfileSources | undefined;
  readonly scope: ProfileScope | undefined;
  readonly activeProfile: string;
  readonly owner: PoAppliedProfileIdentity | undefined;
  readonly passCache?: Map<string, unknown>;
}

export interface SessionProfileIdentityResolverOptions {
  readonly runLog?: (effect: Effect.Effect<void>) => void;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly context: ProfileIoContext;
  readonly sourcesForScope: (scope: ProfileScope | undefined) => ProfileSources | undefined;
  readonly onSourceReady?: () => void;
}
