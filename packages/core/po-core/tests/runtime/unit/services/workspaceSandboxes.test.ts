import { describe, expect, it, vi } from 'vitest';

import {
  createWorkspaceSandboxRegistry,
  resolveDefaultSandbox,
  sandboxProvidersByPriority,
} from '../../../../src/services/workspaceSandboxes';

describe('createWorkspaceSandboxRegistry', () => {
  it('registers, gets and lists providers, and unregisters one', () => {
    const registry = createWorkspaceSandboxRegistry();
    const container = { id: 'container', label: 'Container' };
    const other = { id: 'other' };
    const unregister = registry.register(container);
    registry.register(other);

    expect(registry.get('container')).toBe(container);
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.list()).toEqual([container, other]);
    unregister();
    unregister();
    expect(registry.get('container')).toBeUndefined();
    expect(registry.list()).toEqual([other]);
  });

  it('refuses a duplicate or empty id', () => {
    const registry = createWorkspaceSandboxRegistry();
    registry.register({ id: 'container' });
    expect(() => registry.register({ id: 'container' })).toThrow('already registered');
    expect(() => registry.register({ id: '' })).toThrow('needs an id');
    expect(() => registry.register({ id: 'default' })).toThrow('reserved');
  });

  it('throws on register after close and keeps what was registered', () => {
    const registry = createWorkspaceSandboxRegistry();
    registry.register({ id: 'container' });
    registry.close();

    expect(() => registry.register({ id: 'late' })).toThrow('after the registry closed');
    expect(registry.get('container')).toEqual({ id: 'container' });
    expect(registry.list()).toEqual([{ id: 'container' }]);
  });

  it('lets a reloaded package replace its provider after close, and reports the replacement', () => {
    const registry = createWorkspaceSandboxRegistry();
    const unregister = registry.register({ id: 'container' });
    const onReplaced = vi.fn();
    registry.close(onReplaced);
    // A reload disposes the old build before it applies the new one.
    unregister();
    const replacement = { id: 'container', label: 'New build' };
    registry.register(replacement);

    expect(registry.get('container')).toBe(replacement);
    expect(onReplaced).toHaveBeenCalledExactlyOnceWith(replacement);
    expect(() => registry.register({ id: 'late' })).toThrow('after the registry closed');
  });
});

describe('resolveDefaultSandbox', () => {
  const unavailable = (reason: string) => () => ({ available: false as const, reason });
  const available = () => ({ available: true as const });

  it('sorts by priority, keeping registration order for ties and missing priorities', () => {
    const a = { id: 'a' };
    const b = { id: 'b', priority: 20 };
    const c = { id: 'c', priority: 10 };
    const d = { id: 'd', priority: 20 };
    expect(sandboxProvidersByPriority([a, b, c, d]).map((p) => p.id)).toEqual(['c', 'b', 'd', 'a']);
  });

  it('picks the highest-priority available provider', () => {
    const registry = createWorkspaceSandboxRegistry();
    registry.register({ id: 'container', priority: 30, availability: available });
    registry.register({ id: 'system', priority: 10, availability: unavailable('No bwrap.') });
    registry.register({ id: 'unkernel', priority: 20, availability: available });
    const result = resolveDefaultSandbox(registry);
    expect(result.kind === 'resolved' && result.provider.id).toBe('unkernel');
  });

  it('waits while a preferred provider still checks', () => {
    const registry = createWorkspaceSandboxRegistry();
    registry.register({ id: 'system', priority: 10, availability: () => undefined });
    registry.register({ id: 'container', priority: 30, availability: available });
    expect(resolveDefaultSandbox(registry)).toEqual({ kind: 'pending' });
  });

  it('treats a provider without availability as available', () => {
    const registry = createWorkspaceSandboxRegistry();
    registry.register({ id: 'plain', priority: 5 });
    const result = resolveDefaultSandbox(registry);
    expect(result.kind === 'resolved' && result.provider.id).toBe('plain');
  });

  it('reports the highest-priority reason when none can run', () => {
    const registry = createWorkspaceSandboxRegistry();
    registry.register({ id: 'container', priority: 30, availability: unavailable('Docker is not running.') });
    registry.register({ id: 'system', priority: 10, availability: unavailable('No bwrap.') });
    expect(resolveDefaultSandbox(registry)).toEqual({ kind: 'unavailable', reason: 'No bwrap.' });
    expect(resolveDefaultSandbox(createWorkspaceSandboxRegistry())).toEqual({
      kind: 'unavailable',
      reason: 'No sandbox provider is available.',
    });
  });
});
