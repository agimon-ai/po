import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { SpaceArtifactLinkKind } from '../spaceInspection';

export const PO_SPACE_ARTIFACT_LINKS_SERVICE = 'po/spaceArtifactLinks';
export const PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE = 'po/spaceArtifactLinksRegistry';

export interface SpaceArtifactLinkQuery {
  readonly authority: IntelligenceAuthorityContext;
  readonly signal: AbortSignal;
  readonly linkKind?: SpaceArtifactLinkKind;
  readonly linkId?: string;
  readonly spaceId?: string;
  readonly maxItems?: number;
}

/**
 * Trusted session-scoped directory returning explicit, structured task/objective
 * artifact link records. Implementations must never infer links from free text,
 * run global space scans, or widen caller authority.
 */
export interface SpaceArtifactLinkDirectory {
  list(query: SpaceArtifactLinkQuery): Promise<readonly unknown[]> | readonly unknown[];
}

/**
 * Trusted store-owned producer registered into the session link registry.
 * A producer may only emit explicit links matching its declared `kind`.
 */
export interface SpaceArtifactLinkProducer {
  readonly id: string;
  readonly kind: SpaceArtifactLinkKind;
  list(query: SpaceArtifactLinkQuery): Promise<readonly unknown[]> | readonly unknown[];
}

/**
 * Write-only session-scoped registration surface so trusted producers cannot
 * read links registered by other producers.
 */
export interface SpaceArtifactLinkRegistry {
  register(producer: SpaceArtifactLinkProducer): { dispose(): void };
}

/**
 * Local structural contract over `po/spaceArtifactLinks` so `@agimon-ai/po-space`
 * can provide and consume explicit link bindings without adding cross-package dependencies.
 */
export const SPACE_ARTIFACT_LINKS_CONTRACT = defineServiceContract<SpaceArtifactLinkDirectory>()(
  PO_SPACE_ARTIFACT_LINKS_SERVICE,
  {
    scope: 'session',
    description: 'Read explicit, trusted task and objective artifact link bindings for this session.',
  },
);

/**
 * Local structural contract over `po/spaceArtifactLinksRegistry` for trusted
 * session-scoped task and objective producers to register explicit link bindings.
 */
export const SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT = defineServiceContract<SpaceArtifactLinkRegistry>()(
  PO_SPACE_ARTIFACT_LINKS_REGISTRY_SERVICE,
  {
    scope: 'session',
    description: 'Register trusted store-owned task or objective explicit artifact link producers for this session.',
  },
);

export interface ExplicitSpaceArtifactLinkResolverOptions {
  readonly directory: () => SpaceArtifactLinkDirectory | undefined;
  readonly isActive?: () => boolean;
}

export interface SpaceArtifactLinkRegistryOptions {
  readonly isActive?: () => boolean;
}
