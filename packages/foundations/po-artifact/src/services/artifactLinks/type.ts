import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionStorageService } from '@agimon-ai/po-core/platform';

/** One child session whose artifact folder its parent may read. `root` never leaves the server. */
export interface ArtifactLink {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  /** ISO time the child was removed. Its link ends LINK_AFTER_REMOVAL_MS later. */
  readonly removedAt?: string;
}

export interface ArtifactLinksOptions {
  /** The host mount's session directory. A mount without `scopes` links nothing. */
  readonly sessions: Pick<PoHubSessionService, 'scopes' | 'dormant' | 'removed'>;
  readonly sessionStorage: PoSessionStorageService;
  /** The host's admitted environment, for a stored child that recorded no folder of its own. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Admitted host home directory, used when environment.HOME is absent (e.g. edge workers). */
  readonly homeDirectory?: string;
  readonly now?: () => number;
}

/** The children of `parentSessionId`. `workspaceId` is the parent's, where its removed children are listed. */
export type ArtifactLinks = (
  parentSessionId: string,
  workspaceId: string | undefined,
) => Promise<readonly ArtifactLink[]>;
