import type { IntelligenceContributorDefinition } from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import { createContributorRegistry, type RegistryInvalidationEvent } from '../../../src/services/contributorRegistry';

function makeContributor(
  id: string,
  overrides: Partial<IntelligenceContributorDefinition> = {},
): IntelligenceContributorDefinition {
  return {
    id,
    label: `Contributor ${id}`,
    version: '1.0.0',
    description: `Provides signals for ${id}.`,
    families: ['signal'],
    supportsDelta: true,
    maxSignalCount: 4,
    requiredFor: ['daily-brief'],
    inspections: [
      {
        namespace: 'tasks',
        operation: 'listOpen',
        argumentSchema: { type: 'object' },
        resultSchema: { type: 'object' },
        limits: { maxCalls: 2, maxBytes: 4096, timeoutMs: 200 },
        appliesTo: [{ namespace: 'tasks', resourceType: 'task', resourceId: 't1', revision: '1' }],
      },
    ],
    collect: () => ({ items: [] }),
    ...overrides,
  };
}

describe('createContributorRegistry', () => {
  it('registers valid contributors and returns frozen deterministically sorted descriptors', () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    registry.register(makeContributor('zeta'));
    registry.register(makeContributor('alpha'));

    const descriptors = registry.describe();
    expect(descriptors.map((d) => d.id)).toEqual(['alpha', 'zeta']);
    expect(descriptors[0]?.declaredInspections).toEqual([{ namespace: 'tasks', operation: 'listOpen' }]);
    expect(Object.isFrozen(descriptors)).toBe(true);
    expect(Object.isFrozen(descriptors[0])).toBe(true);
    expect(registry.entries().map((entry) => entry.id)).toEqual(['alpha', 'zeta']);
    expect(registry.get('alpha')?.generation).toBe('gen-1');
    expect(registry.get('missing')).toBeUndefined();
  });

  it('rejects duplicate contributor IDs within the active generation', () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    registry.register(makeContributor('calendar'));
    expect(() => registry.register(makeContributor('calendar'))).toThrow(/Duplicate intelligence contributor id/i);
  });

  it('allows re-registration after disposal and makes repeated disposal a no-op', () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const first = registry.register(makeContributor('tasks'));
    first.dispose();
    first.dispose();

    expect(registry.get('tasks')).toBeUndefined();
    expect(registry.isActive('tasks', 'gen-1')).toBe(false);

    const second = registry.register(makeContributor('tasks'));
    expect(registry.isActive('tasks', 'gen-1')).toBe(true);

    // Calling the old handle again must not remove the newer registration.
    first.dispose();
    expect(registry.isActive('tasks', 'gen-1')).toBe(true);
    second.dispose();
    expect(registry.isActive('tasks', 'gen-1')).toBe(false);
  });

  it('aborts in-flight collection signals on disposal, reload, or parent abort', () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const handle = registry.register(makeContributor('calendar'));
    const parent = new AbortController();
    const bound = registry.createCollectionSignal('calendar', 'gen-1', parent.signal);
    const entrySignal = registry.createCollectionSignal('calendar', 'gen-1');
    expect(bound.aborted).toBe(false);
    expect(entrySignal.aborted).toBe(false);

    parent.abort(new Error('deadline exceeded'));
    expect(bound.aborted).toBe(true);
    expect(entrySignal.aborted).toBe(false);

    handle.dispose();
    expect(entrySignal.aborted).toBe(true);

    // Creating a signal for an inactive registration returns an already-aborted signal.
    expect(registry.createCollectionSignal('calendar', 'gen-1').aborted).toBe(true);
  });

  it('reloads generation safely: aborts old signals, rejects late results, and prevents old handle deleting replacement', () => {
    const events: RegistryInvalidationEvent[] = [];
    const registry = createContributorRegistry({ generation: 'gen-1' });
    registry.onInvalidate((event) => events.push(event));

    const oldHandle = registry.register(makeContributor('mail'));
    const oldSignal = registry.createCollectionSignal('mail', 'gen-1');
    expect(registry.isActive('mail', 'gen-1')).toBe(true);

    const nextGen = registry.reload('gen-2');
    expect(nextGen).toBe('gen-2');
    expect(registry.generation).toBe('gen-2');
    expect(oldSignal.aborted).toBe(true);
    expect(registry.isActive('mail', 'gen-1')).toBe(false);
    expect(registry.describe()).toEqual([]);

    const newHandle = registry.register(makeContributor('mail'));
    expect(newHandle.generation).toBe('gen-2');
    expect(registry.isActive('mail', 'gen-2')).toBe(true);

    // Disposing the retiring gen-1 handle must not remove the gen-2 replacement.
    oldHandle.dispose();
    expect(registry.isActive('mail', 'gen-2')).toBe(true);
    expect(registry.get('mail')?.generation).toBe('gen-2');
    expect(events.map((e) => e.kind)).toEqual(['registered', 'reloaded', 'registered']);
  });

  it('rejects reloading to the same generation or empty generation', () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    expect(() => registry.reload('gen-1')).toThrow(/must differ/i);
    expect(() => registry.reload('   ')).toThrow(/non-empty/i);
    expect(() => createContributorRegistry({ generation: '' })).toThrow(/non-empty/i);
  });

  it('isolates throwing invalidation listeners and rejects mutations after dispose', () => {
    const registry = createContributorRegistry({ generation: 'gen-1' });
    const seen = vi.fn();
    registry.onInvalidate(() => {
      throw new Error('listener boom');
    });
    const unsubscribe = registry.onInvalidate(seen);
    const handle = registry.register(makeContributor('notes'));
    expect(seen).toHaveBeenCalledTimes(1);

    unsubscribe();
    handle.dispose();
    expect(seen).toHaveBeenCalledTimes(1);

    const active = registry.register(makeContributor('notes'));
    const sig = registry.createCollectionSignal('notes', 'gen-1');
    registry.dispose();
    registry.dispose();

    expect(registry.disposed).toBe(true);
    expect(sig.aborted).toBe(true);
    expect(registry.isActive('notes', 'gen-1')).toBe(false);
    expect(() => active.dispose()).not.toThrow();
    expect(() => registry.register(makeContributor('other'))).toThrow(/disposed/i);
    expect(() => registry.reload('gen-2')).toThrow(/disposed/i);
  });
});
