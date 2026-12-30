import type { PoHeadlessCondition } from './headlessSession';
import { defineServiceContract } from './serverScope';

export const PO_LATENT_CATALOG_SERVICE = 'po/latent-catalog';

/** What a latent offer names: something the session could gain, or knowledge it already settled. */
export type PoLatentOfferKind =
  | 'mode'
  | 'catalog-plugin'
  | 'domain'
  | 'extension-layer'
  | 'namespace'
  | 'settled-artifact';

/**
 * One read-only capability the session does not use yet, or a settled artifact it can recall.
 * Metadata only: never carry secrets, credentials, or file contents.
 */
export interface PoLatentOffer {
  /** Stable id unique across sources, such as `mode:help` or `catalog-plugin:po-git`. */
  readonly id: string;
  readonly kind: PoLatentOfferKind;
  readonly label: string;
  readonly description: string;
  /** Package source that published the offer. */
  readonly source: string;
  /** True when the capability is already on in this session. */
  readonly active: boolean;
  /** True when an agent may ask the person to turn it on. */
  readonly approvable?: boolean;
  /** Why the offer cannot be requested now, written as an action the person can take. */
  readonly unavailableReason?: string;
  /** Short hint on how to activate, such as `modes.enable({ id: 'help', reason })`. */
  readonly activationHint?: string;
  /** Code-mode namespace member that requests activation, such as `modes.enable`. */
  readonly requestVia?: string;
  /** Skill name that explains the offer. */
  readonly guide?: string;
  /** Condition under which the offer applies. */
  readonly when?: PoHeadlessCondition;
  /** Ids of namespaces, skills, or tools this offer unlocks. */
  readonly unlocks?: readonly string[];
}

/** Reads one source's offers. May be async; a failing read is skipped by the catalog. */
export type PoLatentOfferReader = (
  signal?: AbortSignal,
) => readonly PoLatentOffer[] | Promise<readonly PoLatentOffer[]>;

/** The session latent catalog: owning packages register readers; Brain and agents list merged offers. */
export interface PoLatentCatalog {
  /** Register one source's reader. Returns a disposer that removes it. */
  register(source: string, read: PoLatentOfferReader): () => void;
  /** Every source's offers, merged, deduplicated by id, sorted by id, and bounded. */
  list(signal?: AbortSignal): Promise<readonly PoLatentOffer[]>;
}

export const PO_LATENT_CATALOG_CONTRACT = defineServiceContract<PoLatentCatalog>()(PO_LATENT_CATALOG_SERVICE, {
  scope: 'session',
  description:
    'The session latent catalog: register latent offer sources and list capabilities the session could gain.',
});
