import type {
  IntelligenceContributorDefinition,
  IntelligenceRegistration,
  PoIntelligenceService,
  PublicContributorDescriptor,
} from '@agimon-ai/po-core/intelligence';

export type RegistryInvalidationKind = 'registered' | 'disposed' | 'reloaded' | 'registry-disposed';

export interface RegistryInvalidationEvent {
  readonly kind: RegistryInvalidationKind;
  readonly sessionGeneration: string;
  readonly contributorId?: string;
  readonly registrationGeneration?: string;
}

export type RegistryInvalidationListener = (event: RegistryInvalidationEvent) => void;

export interface RegisteredContributorEntry {
  readonly id: string;
  readonly generation: string;
  readonly definition: IntelligenceContributorDefinition;
  readonly descriptor: PublicContributorDescriptor;
  readonly signal: AbortSignal;
}

export interface ContributorRegistryOptions {
  /** Initial active generation identifier. Must be non-empty when provided. */
  readonly generation?: string;
  /** Optional deterministic id generator for generation tokens in tests or hosts. */
  readonly createGenerationId?: () => string;
}

export interface ContributorRegistry extends PoIntelligenceService {
  /** True once the registry has been permanently disposed. */
  readonly disposed: boolean;
  /** Registers a validated contributor in the active generation. */
  register(contributor: IntelligenceContributorDefinition): IntelligenceRegistration;
  /** Returns a frozen, deterministically sorted snapshot of active contributor descriptors. */
  describe(): readonly PublicContributorDescriptor[];
  /** Returns the active registered entry for the given contributor id, if present. */
  get(id: string): RegisteredContributorEntry | undefined;
  /** Returns a deterministically sorted snapshot of all active registered entries. */
  entries(): readonly RegisteredContributorEntry[];
  /** True only when the exact (id, registrationGeneration) pair is still active. */
  isActive(id: string, registrationGeneration: string): boolean;
  /**
   * Creates an AbortSignal bound to the contributor registration, the registry lifecycle,
   * and an optional parent caller signal. Aborts immediately on disposal or reload.
   */
  createCollectionSignal(id: string, registrationGeneration: string, parentSignal?: AbortSignal): AbortSignal;
  /** Subscribes to lifecycle invalidation events so cursors and snapshots can clear immediately. */
  onInvalidate(listener: RegistryInvalidationListener): () => void;
  /**
   * Advances the registry to a new generation, aborts all in-flight collection signals
   * from the retiring generation, clears active registrations, and notifies listeners.
   */
  reload(nextGeneration?: string): string;
  /**
   * Permanently disposes the registry, aborts all in-flight collection signals, clears
   * registrations, notifies listeners, and rejects future registrations.
   */
  dispose(): void;
}
