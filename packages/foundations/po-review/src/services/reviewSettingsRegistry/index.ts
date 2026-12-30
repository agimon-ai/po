import { Console, Context, Effect, References } from 'effect';
import { Value } from 'typebox/value';

import { ReviewSettingsDescriptorSchema } from '../../schemas/reviewSettings';
import type { InteractionCoverage, ReviewSettingsDescriptor } from '../../types/reviewSettings';
import type { ReviewSettingsRegistry } from './type';

/**
 * Each host mount owns its registrations and closes them together. Registrations of one id stack: an
 * atomic package reload registers its replacement while the retiring generation still holds the id, so the
 * newest entry is visible and withdrawing it restores the one beneath.
 */
export function createReviewSettingsRegistry(options?: {
  readonly warn?: (message: string, error?: unknown) => void;
}): ReviewSettingsRegistry & { dispose(): void } {
  const emitWarn =
    options?.warn ??
    ((message: string, error?: unknown) =>
      Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
        Console.warn(message, ...(error === undefined ? [] : [error])),
      ));
  const probes = new WeakMap<ReviewSettingsDescriptor, () => Promise<InteractionCoverage>>();
  const stacks = new Map<string, ReviewSettingsDescriptor[]>();
  const descriptors = new Map<string, ReviewSettingsDescriptor>();
  let revision = 0;
  let disposed = false;
  const listeners = new Set<() => void>();
  return {
    onHostWrite(invalidate) {
      if (!disposed) listeners.add(invalidate);
      return () => listeners.delete(invalidate);
    },
    notifyHostWrite() {
      for (const invalidate of listeners) {
        try {
          invalidate();
        } catch (error) {
          emitWarn('Review settings host invalidation listener failed', error);
        }
      }
    },
    get registryRevision() {
      return revision;
    },
    async interactionCoverage(descriptor) {
      try {
        return (await probes.get(descriptor)?.()) === 'supported' ? 'supported' : 'unsupported';
      } catch {
        return 'unsupported';
      }
    },
    register({ interactionCoverage, ...descriptor }) {
      if (disposed) throw new Error('ReviewSettingsRegistry is disposed.');
      const entry = Object.freeze({
        ...descriptor,
        ...(Array.isArray(descriptor.triggers) ? { triggers: Object.freeze([...descriptor.triggers]) } : {}),
      });
      if (
        (interactionCoverage !== undefined && typeof interactionCoverage !== 'function') ||
        !Value.Check(ReviewSettingsDescriptorSchema, entry) ||
        (entry.defaultTrigger !== undefined && !entry.triggers?.includes(entry.defaultTrigger)) ||
        (entry.selection === 'single' && entry.maxModels !== 1)
      )
        throw new Error('Invalid review settings descriptor');
      if (interactionCoverage) probes.set(entry, interactionCoverage);
      const { id } = entry;
      const stack = stacks.get(id) ?? [];
      stack.push(entry);
      stacks.set(id, stack);
      descriptors.set(id, entry);
      revision++;
      return () => {
        const index = stack.indexOf(entry);
        if (index < 0 || stacks.get(id) !== stack) return;
        stack.splice(index, 1);
        const visible = stack.at(-1);
        if (descriptors.get(id) === visible) return;
        if (visible) descriptors.set(id, visible);
        else {
          descriptors.delete(id);
          stacks.delete(id);
        }
        revision++;
      };
    },
    lookup: (id) => descriptors.get(id),
    snapshot: () => [...descriptors.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    dispose() {
      disposed = true;
      listeners.clear();
      if (descriptors.size) revision++;
      descriptors.clear();
      stacks.clear();
    },
  };
}
