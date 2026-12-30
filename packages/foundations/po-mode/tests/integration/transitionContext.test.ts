import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModeCatalogSnapshot } from '../../src/exports';
import { PO_TRANSITION_CONTRACT, type PoTransitionCoordinator } from '../../src/exports/transition';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService as ModeCatalogHost } from '../../src/schemas/mode';
import { consumeModeReloadHandoff, prepareModeReloadHandoff } from '../../src/services/reloadHandoff';

const cleanup: Array<() => Promise<void>> = [];

/**
 * Opens an isolated session scope for a test session.
 */
async function openSession(sessionId = `session-${crypto.randomUUID()}`) {
  const root = await PoServerScope.open('session');
  cleanup.push(() => root.dispose());
  return { root, sessionId };
}

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function coordinator(generation: string): PoTransitionCoordinator {
  return {
    sessionId: 'session-1',
    hostGeneration: generation,
    plan: vi.fn(),
    execute: vi.fn(),
    dispose: vi.fn(),
  } as unknown as PoTransitionCoordinator;
}

function catalogSnapshot(hostGeneration: string): ModeCatalogSnapshot {
  return {
    hostGeneration,
    revision: 1,
    modes: [
      {
        descriptor: {
          source: '@agimon-ai/test-mode',
          id: 'test',
          label: 'Test',
          description: 'Test mode.',
          order: 1,
          actions: [],
        },
        state: { activation: 'active', condition: 'ready', actions: [] },
        ownerGeneration: 'owner-1',
        registrationId: 'registration-1',
        stateRevision: 1,
      },
    ],
  };
}

function catalog(generation: string): ModeCatalogHost {
  return {
    generation,
    getSnapshot: vi.fn(),
    invoke: vi.fn(),
    dispose: vi.fn(),
  } as unknown as ModeCatalogHost;
}

describe('transition context', () => {
  it('keeps one session registry isolated from another', async () => {
    const first = await openSession();
    const second = await openSession();
    await first.root.bind(PO_TRANSITION_CONTRACT, coordinator('first'));
    await second.root.bind(PO_TRANSITION_CONTRACT, coordinator('second'));

    expect(first.root.resolve(PO_TRANSITION_CONTRACT)?.hostGeneration).toBe('first');
    expect(second.root.resolve(PO_TRANSITION_CONTRACT)?.hostGeneration).toBe('second');
  });

  it('does not let one provider disposer unpublish another root', async () => {
    const first = await openSession();
    const second = await openSession();
    const releaseFirst = await first.root.bind(PO_TRANSITION_CONTRACT, coordinator('first'));
    await second.root.bind(PO_TRANSITION_CONTRACT, coordinator('second'));

    await releaseFirst();

    expect(first.root.resolve(PO_TRANSITION_CONTRACT)).toBeUndefined();
    expect(second.root.resolve(PO_TRANSITION_CONTRACT)?.hostGeneration).toBe('second');
  });

  it('fails closed when no provider has published the transition service', async () => {
    const { root, sessionId } = await openSession();
    expect(root.resolve(PO_TRANSITION_CONTRACT)).toBeUndefined();
    expect(() =>
      prepareModeReloadHandoff(root, sessionId, 'transition-1', 'operation-1', catalogSnapshot('catalog-1')),
    ).toThrow('became stale');
  });

  it('rejects a second provider of the same contract in one scope', async () => {
    const { root } = await openSession();
    await root.bind(PO_TRANSITION_CONTRACT, coordinator('first'));
    await expect(root.bind(PO_TRANSITION_CONTRACT, coordinator('second'))).rejects.toThrow('already provided');
    expect(root.resolve(PO_TRANSITION_CONTRACT)?.hostGeneration).toBe('first');
  });

  it('unregisters a service with the binding that provided it', async () => {
    const { root } = await openSession();
    const release = await root.bind(PO_MODE_CATALOG_CONTRACT, catalog('first'));

    expect(root.resolve(PO_MODE_CATALOG_CONTRACT)?.generation).toBe('first');
    await release();
    expect(root.resolve(PO_MODE_CATALOG_CONTRACT)).toBeUndefined();
  });

  it('transports a reload snapshot once and protects replacement handoffs', async () => {
    const { root, sessionId } = await openSession(`reload-${crypto.randomUUID()}`);
    const snapshot = catalogSnapshot('catalog-1');
    await root.bind(PO_TRANSITION_CONTRACT, coordinator('transition-1'));
    await root.bind(PO_MODE_CATALOG_CONTRACT, catalog('catalog-1'));
    const first = prepareModeReloadHandoff(root, sessionId, 'transition-1', 'operation-1', snapshot);
    const second = prepareModeReloadHandoff(root, sessionId, 'transition-1', 'operation-2', snapshot);
    if (!first || !second) throw new Error('reload handoff was not prepared');

    snapshot.modes[0]!.state.activation = 'inactive';
    expect(first.discard()).toBe(false);
    expect(consumeModeReloadHandoff(sessionId)).toMatchObject({
      hostGeneration: 'catalog-1',
      modes: [{ state: { activation: 'active' } }],
    });
    expect(consumeModeReloadHandoff(sessionId)).toBeUndefined();
    expect(second.discard()).toBe(false);
    const inactiveSnapshot = catalogSnapshot('catalog-1');
    inactiveSnapshot.modes[0]!.state.activation = 'inactive';
    expect(
      prepareModeReloadHandoff(root, sessionId, 'transition-1', 'operation-inactive', inactiveSnapshot),
    ).toBeUndefined();
  });

  it('rejects a catalog generation change and supports explicit cleanup', async () => {
    const { root, sessionId } = await openSession(`stale-${crypto.randomUUID()}`);
    await root.bind(PO_TRANSITION_CONTRACT, coordinator('transition-1'));
    await root.bind(PO_MODE_CATALOG_CONTRACT, catalog('catalog-2'));

    expect(() =>
      prepareModeReloadHandoff(root, sessionId, 'transition-1', 'operation-1', catalogSnapshot('catalog-1')),
    ).toThrow('became stale');
    const handoff = prepareModeReloadHandoff(
      root,
      sessionId,
      'transition-1',
      'operation-2',
      catalogSnapshot('catalog-2'),
    );
    expect(handoff?.discard()).toBe(true);
    expect(consumeModeReloadHandoff(sessionId)).toBeUndefined();
    expect(() =>
      prepareModeReloadHandoff(root, sessionId, 'transition-stale', 'operation-3', catalogSnapshot('catalog-2')),
    ).toThrow('became stale');
  });
});
