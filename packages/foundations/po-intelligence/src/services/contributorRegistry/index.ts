import {
  defineIntelligenceContributor,
  type DeclaredInspectionSummary,
  type IntelligenceContributorDefinition,
  type IntelligenceRegistration,
  type PublicContributorDescriptor,
} from '@agimon-ai/po-core/intelligence';

import type {
  ContributorRegistry,
  ContributorRegistryOptions,
  RegisteredContributorEntry,
  RegistryInvalidationEvent,
  RegistryInvalidationListener,
} from './types';

export type {
  ContributorRegistry,
  ContributorRegistryOptions,
  RegisteredContributorEntry,
  RegistryInvalidationEvent,
  RegistryInvalidationKind,
  RegistryInvalidationListener,
} from './types';

interface InternalEntry {
  readonly id: string;
  readonly generation: string;
  readonly definition: IntelligenceContributorDefinition;
  readonly descriptor: PublicContributorDescriptor;
  readonly abortController: AbortController;
  disposed: boolean;
}

function defaultCreateGenerationId(sequence: number): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return randomUuid;
  }
  return `gen-${sequence}-${Date.now().toString(36)}`;
}

function assertNonEmptyGeneration(generation: string): string {
  if (typeof generation !== 'string' || generation.trim().length === 0) {
    throw new Error('Intelligence contributor registry generation must be a non-empty string.');
  }
  return generation;
}

function toPublicDescriptor(definition: IntelligenceContributorDefinition): PublicContributorDescriptor {
  const declaredInspections: readonly DeclaredInspectionSummary[] | undefined =
    definition.inspections && definition.inspections.length > 0
      ? Object.freeze(
          definition.inspections.map((inspection) =>
            Object.freeze({
              namespace: inspection.namespace,
              operation: inspection.operation,
            }),
          ),
        )
      : undefined;

  return Object.freeze({
    id: definition.id,
    label: definition.label,
    version: definition.version,
    description: definition.description,
    families: [...definition.families],
    ...(definition.requiredFor && definition.requiredFor.length > 0
      ? { requiredFor: [...definition.requiredFor] }
      : {}),
    ...(definition.supportsDelta !== undefined ? { supportsDelta: definition.supportsDelta } : {}),
    ...(definition.maxSignalCount !== undefined ? { maxSignalCount: definition.maxSignalCount } : {}),
    ...(declaredInspections ? { declaredInspections: [...declaredInspections] } : {}),
  });
}

function toPublicEntry(entry: InternalEntry): RegisteredContributorEntry {
  return Object.freeze({
    id: entry.id,
    generation: entry.generation,
    definition: entry.definition,
    descriptor: entry.descriptor,
    signal: entry.abortController.signal,
  });
}

function abortReason(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * Creates a generation-bound, lifecycle-safe contributor registry for one session.
 *
 * Guarantees:
 * - Duplicate contributor IDs are rejected within an active generation.
 * - Disposal handles are identity-bound: disposing an old handle never removes a newer replacement.
 * - Disposal or reload immediately aborts in-flight collection signals and notifies invalidation listeners.
 * - Late results from disposed or superseded registrations fail `isActive(id, generation)`.
 */
export function createContributorRegistry(options: ContributorRegistryOptions = {}): ContributorRegistry {
  let generationSeq = 1;
  const nextGenId = (): string => {
    const seq = generationSeq++;
    const custom = options.createGenerationId?.();
    if (custom !== undefined) return assertNonEmptyGeneration(custom);
    return defaultCreateGenerationId(seq);
  };

  let activeGeneration = options.generation !== undefined ? assertNonEmptyGeneration(options.generation) : nextGenId();
  let isDisposed = false;
  const activeEntries = new Map<string, InternalEntry>();
  const listeners = new Set<RegistryInvalidationListener>();

  const emitInvalidation = (event: RegistryInvalidationEvent): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch {
        // Listener failures must not break disposal or leave stale entries registered.
      }
    }
  };

  const abortEntry = (entry: InternalEntry, reason: string): void => {
    if (!entry.abortController.signal.aborted) {
      entry.abortController.abort(abortReason(reason));
    }
  };

  const register = (contributor: IntelligenceContributorDefinition): IntelligenceRegistration => {
    if (isDisposed) {
      throw new Error('Cannot register intelligence contributor: registry is disposed.');
    }

    const validated = defineIntelligenceContributor(contributor);
    const existing = activeEntries.get(validated.id);
    if (existing && existing.generation === activeGeneration) {
      throw new Error(
        `Duplicate intelligence contributor id "${validated.id}" in active generation "${activeGeneration}".`,
      );
    }

    const registrationGeneration = activeGeneration;
    const entry: InternalEntry = {
      id: validated.id,
      generation: registrationGeneration,
      definition: validated,
      descriptor: toPublicDescriptor(validated),
      abortController: new AbortController(),
      disposed: false,
    };

    if (existing) {
      existing.disposed = true;
      abortEntry(
        existing,
        `Intelligence contributor "${existing.id}" superseded by generation "${registrationGeneration}".`,
      );
    }

    activeEntries.set(entry.id, entry);
    emitInvalidation({
      kind: 'registered',
      sessionGeneration: activeGeneration,
      contributorId: entry.id,
      registrationGeneration: entry.generation,
    });

    return Object.freeze({
      id: entry.id,
      generation: entry.generation,
      dispose(): void {
        if (entry.disposed) return;
        entry.disposed = true;
        abortEntry(entry, `Intelligence contributor "${entry.id}" (generation "${entry.generation}") disposed.`);
        // Identity-safe delete: never remove a newer replacement registered under the same id.
        if (activeEntries.get(entry.id) === entry) {
          activeEntries.delete(entry.id);
          emitInvalidation({
            kind: 'disposed',
            sessionGeneration: activeGeneration,
            contributorId: entry.id,
            registrationGeneration: entry.generation,
          });
        }
      },
    });
  };

  const describe = (): readonly PublicContributorDescriptor[] =>
    Object.freeze(
      [...activeEntries.values()].sort((a, b) => a.id.localeCompare(b.id)).map((entry) => entry.descriptor),
    );

  const get = (id: string): RegisteredContributorEntry | undefined => {
    const entry = activeEntries.get(id);
    if (!entry || entry.disposed) return undefined;
    return toPublicEntry(entry);
  };

  const entries = (): readonly RegisteredContributorEntry[] =>
    Object.freeze(
      [...activeEntries.values()]
        .filter((entry) => !entry.disposed)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(toPublicEntry),
    );

  const isActive = (id: string, registrationGeneration: string): boolean => {
    if (isDisposed) return false;
    const entry = activeEntries.get(id);
    return Boolean(
      entry && !entry.disposed && entry.generation === registrationGeneration && entry.generation === activeGeneration,
    );
  };

  const createCollectionSignal = (
    id: string,
    registrationGeneration: string,
    parentSignal?: AbortSignal,
  ): AbortSignal => {
    if (!isActive(id, registrationGeneration)) {
      const controller = new AbortController();
      controller.abort(
        abortReason(`Intelligence contributor "${id}" (generation "${registrationGeneration}") is not active.`),
      );
      return controller.signal;
    }
    const entry = activeEntries.get(id)!;
    if (!parentSignal) return entry.abortController.signal;
    return AbortSignal.any([entry.abortController.signal, parentSignal]);
  };

  const onInvalidate = (listener: RegistryInvalidationListener): (() => void) => {
    if (isDisposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const reload = (nextGeneration?: string): string => {
    if (isDisposed) {
      throw new Error('Cannot reload intelligence contributor registry: registry is disposed.');
    }
    const resolved = nextGeneration !== undefined ? assertNonEmptyGeneration(nextGeneration) : nextGenId();
    if (resolved === activeGeneration) {
      throw new Error(`Reload generation "${resolved}" must differ from active generation "${activeGeneration}".`);
    }
    const retiring = [...activeEntries.values()];
    activeEntries.clear();
    activeGeneration = resolved;
    for (const entry of retiring) {
      entry.disposed = true;
      abortEntry(entry, `Intelligence registry reloaded to generation "${activeGeneration}".`);
    }
    emitInvalidation({
      kind: 'reloaded',
      sessionGeneration: activeGeneration,
    });
    return activeGeneration;
  };

  const dispose = (): void => {
    if (isDisposed) return;
    isDisposed = true;
    const retiring = [...activeEntries.values()];
    activeEntries.clear();
    for (const entry of retiring) {
      entry.disposed = true;
      abortEntry(entry, 'Intelligence contributor registry disposed.');
    }
    emitInvalidation({
      kind: 'registry-disposed',
      sessionGeneration: activeGeneration,
    });
    listeners.clear();
  };

  return {
    get generation() {
      return activeGeneration;
    },
    get disposed() {
      return isDisposed;
    },
    register,
    describe,
    get,
    entries,
    isActive,
    createCollectionSignal,
    onInvalidate,
    reload,
    dispose,
  };
}
