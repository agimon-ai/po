import { defineServiceContract, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import {
  createProfileEnrichmentHookRegistry,
  createProfileEnrichmentView,
  followProfileEnrichmentHooks,
  PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT,
  PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT,
  PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT,
} from '../../../src/services/profileEnrichment';

const hook = (id: string, order = 0) => ({ id, order, enrich: () => undefined });

it('orders hooks, rejects live duplicates and isolates stale handles', () => {
  const registry = createProfileEnrichmentHookRegistry();
  const listener = vi.fn();
  const stop = registry.subscribe(listener);
  const old = registry.register(hook('b'));
  expect(() => registry.register(hook('b'))).toThrow(/Duplicate/);
  old.invalidate();
  old.dispose();
  old.dispose();
  expect(listener).toHaveBeenCalledTimes(3);
  stop();
  registry.register(hook('b'));
  registry.register(hook('a'));
  registry.register(hook('c', -1));
  old.invalidate();
  old.dispose();
  expect(registry.snapshot().map((h) => h.id)).toEqual(['c', 'a', 'b']);
  expect(registry.revision()).toBe(6);
  expect(listener).toHaveBeenCalledTimes(3);
});

it('follows late providers across exact scopes, shadows and restores without copying', async () => {
  const host = await PoServerScope.open('host');
  try {
    const workspace = await PoServerScope.open('workspace', host);
    const session = await PoServerScope.open('session', workspace);
    const view = createProfileEnrichmentView(session.service());
    const changed = vi.fn();
    view.subscribe(changed);
    const outer = followProfileEnrichmentHooks(host.service(), hook('shared'));
    outer.invalidate();
    expect(view.snapshot()).toEqual([]);
    const hostRegistry = createProfileEnrichmentHookRegistry();
    const release = await host.service().provide(PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT, hostRegistry);
    const middle = followProfileEnrichmentHooks(workspace.service(), hook('shared'));
    const innerRegistry = createProfileEnrichmentHookRegistry();
    await workspace
      .service()
      .provide(PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT, createProfileEnrichmentHookRegistry());
    await session.service().provide(PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT, innerRegistry);
    expect(innerRegistry.snapshot()).toEqual([]);
    const inner = followProfileEnrichmentHooks(session.service(), hook('shared'));
    const scopes = () => view.snapshot().map((h) => h.scope);
    expect(scopes()).toEqual(['session']);
    inner.dispose();
    expect(scopes()).toEqual(['workspace']);
    middle.dispose();
    expect(scopes()).toEqual(['host']);
    await release();
    expect(hostRegistry.snapshot()).toEqual([]);
    expect(scopes()).toEqual([]);
    const replacement = createProfileEnrichmentHookRegistry();
    await host.service().provide(PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT, replacement);
    expect(scopes()).toEqual(['host']);
    const revision = view.revision();
    changed.mockClear();
    outer.invalidate();
    expect(view.revision()).not.toBe(revision);
    expect(changed).toHaveBeenCalledTimes(1);
    view.dispose();
    view.dispose();
    outer.dispose();
    expect(replacement.snapshot()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    await host.dispose();
  }
});

it('matches a structural key and fences replacement at the same revision', async () => {
  const host = await PoServerScope.open('host');
  try {
    const key = defineServiceContract<ReturnType<typeof createProfileEnrichmentHookRegistry>>()(
      'po/profile-enrichment-hooks/host',
      { scope: 'host', description: 'Structural contract fixture.' },
    );
    const release = await host.service().provide(key, createProfileEnrichmentHookRegistry());
    const view = createProfileEnrichmentView(host.service());
    const before = view.revision();
    await release();
    await host.service().provide(key, createProfileEnrichmentHookRegistry());
    expect(view.revision()).not.toBe(before);
    view.dispose();
  } finally {
    await host.dispose();
  }
});

it('validates and freezes hook metadata while isolating failing subscribers', async () => {
  const registry = createProfileEnrichmentHookRegistry();
  for (const id of ['', 'user@example.org', '__proto__', 'prototype', 'constructor', 'a'.repeat(129)]) {
    expect(() => registry.register(hook(id))).toThrow(TypeError);
  }
  expect(() => registry.register(hook('bad', NaN))).toThrow(TypeError);
  expect(() => registry.register({ ...hook('bad'), provider: '' })).toThrow(TypeError);
  const listener = vi.fn();
  registry.subscribe(() => {
    throw new Error('subscriber');
  });
  registry.subscribe(listener);
  const original = {
    id: 'valid',
    provider: 'mail',
    enrich() {
      expect(this).toBe(original);
      return undefined;
    },
  };
  registry.register(original);
  original.id = 'changed';
  const captured = registry.snapshot()[0];
  expect(Object.isFrozen(captured)).toBe(true);
  expect(captured?.id).toBe('valid');
  await captured?.enrich(
    { profileName: 'p', workspaceId: 'w', sessionId: 's', baseGeneration: 1, reason: 'browser-launch' },
    new AbortController().signal,
  );
  expect(listener).toHaveBeenCalledTimes(1);
});
