import type { PoPackageResource } from '@agimon-ai/po-contract';

import type { PoServerHostService } from './serverPlugin';
import type { PoServerScopeService, PoServiceBindingMetadata, PoServiceContract } from './serverScope';
import { defineServiceContract } from './serverScope';

export const PO_HOST_SERVICES_SERVICE = 'po/host-services';

/** What the host hands the one instance of a package elected to run its host surface. */
export interface PoHostContributionActivation {
  /** The host scope as this activation sees it; what it registers there ends with the activation. */
  readonly scope: PoServerScopeService;
  /** Aborted when the activation hands off or the server stops. */
  readonly signal: AbortSignal;
  /** The host host. An API it refuses (`mounted: false`) fails the activation. */
  readonly host: Pick<PoServerHostService, 'context' | 'registerApi'>;
  /** Binds a host-scope contract for the life of the activation. Resolves with its early withdraw. */
  provide<T>(contract: PoServiceContract<T>, value: T): Promise<() => Promise<void>>;
}

/** A package's host surface, offered by every instance that loads it; the host runs one at a time. */
export interface PoHostContribution {
  readonly packageName: string;
  /** Defaults to stop-first. Overlap requires explicit false from both offers. */
  readonly exclusive?: boolean;
  /** Starts the host surface. The returned function, if any, runs when the activation ends. */
  activate(
    activation: PoHostContributionActivation,
  ): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}

/** Read once at registration and retain the validated primitive, not the caller's mutable offer. */
export function hostContributionExclusive(contribution: PoHostContribution): boolean {
  const { exclusive } = contribution;
  if (exclusive === undefined) return true;
  if (typeof exclusive !== 'boolean') throw new TypeError('Host contribution exclusive must be a boolean');
  return exclusive;
}

/**
 * The host registry of package contributions. A package installed in a workspace scope registers its host
 * surface here instead of loading a second copy into the host scope. The host ranks every instance offering a
 * package (the host configuration first, then workspaces that select it) and activates only the best one,
 * handing off when that instance leaves.
 */
export interface PoHostServices {
  /**
   * Offers `contribution` from the package installed under `owner`. Throws for a session host. Returns the
   * withdraw; a stale withdraw, after the same owner offered the package again, does nothing.
   */
  register(
    owner: PoServerHostService,
    contribution: PoHostContribution,
    metadata?: PoServiceBindingMetadata,
  ): () => void;
}

/** Host-scope contract: the server provides it, workspace and host roots register into it. */
export const PO_HOST_SERVICES_CONTRACT = defineServiceContract<PoHostServices>()(PO_HOST_SERVICES_SERVICE, {
  scope: 'host',
  description: 'Elect and retire host service providers across package installations.',
});

/** Host-scope contract for locating and reading static files shipped by a Po package. */
export const PO_PACKAGE_RESOURCE_CONTRACT = defineServiceContract<PoPackageResource>()('po/package-resource', {
  scope: 'host',
  description: 'Locate and read static files shipped by a Po package.',
});
