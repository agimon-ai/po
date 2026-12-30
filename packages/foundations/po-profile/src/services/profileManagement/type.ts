import type { ProfileManagementCatalog } from '@agimon-ai/po-config/profiles';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { ProfileScope, ProfileSources } from '../profileSources/type';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export interface ManagementInput {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly context: IoContext;
  /** The file catalog with provenance, from `loadProfileManagementCatalogAsync`. */
  readonly managed: ProfileManagementCatalog;
  readonly sources: ProfileSources | undefined;
  readonly scope: ProfileScope | undefined;
  /** Explicit workspace id for session-status fencing when `scope` is undefined (e.g. session workspaceKind). */
  readonly workspaceId?: string;
  /** The request going away rejects the read. */
  readonly invocation?: typeof PoInvocation.Service;
  readonly signal: AbortSignal;
  /** The one budget for waiting on sources. Defaults to ten seconds. */
  readonly timeoutMs?: number;
  /** The host catalog reads the personal profiles.yaml revision for the default writer. */
  readonly includeDefaultRevision?: boolean;
  /** Only profileAdmin may offer routine review for this session's repository. */
  readonly repositoryRoutineRoot?: string;
}
