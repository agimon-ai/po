import type { PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import {
  DI_TX_PARTICIPANT_SYMBOL,
  type DiCellFactory,
  type DiTransactionParticipant,
  type PreparedCellSwap,
} from '@agimon-ai/po-core/serverTransaction';
import { describe, expect, it } from 'vitest';

import { createLatentCatalog } from '../../../src/services/latentCatalog';

const offer = (id: string, source = 'a'): PoLatentOffer => ({
  id,
  kind: 'mode',
  label: id,
  description: `Offer ${id}`,
  source,
  active: false,
});

describe('latentCatalog', () => {
  it('merges sources, sorts by id, and keeps the first offer per id', async () => {
    const catalog = createLatentCatalog();
    catalog.register('b', () => [offer('mode:plan', 'b'), offer('mode:help', 'b')]);
    catalog.register('a', async () => [offer('mode:help', 'a'), offer('domain:git', 'a')]);
    const offers = await catalog.list();
    expect(offers.map((entry) => entry.id)).toEqual(['domain:git', 'mode:help', 'mode:plan']);
    expect(offers.find((entry) => entry.id === 'mode:help')?.source).toBe('a');
  });

  it('skips a failing source without throwing', async () => {
    const catalog = createLatentCatalog();
    catalog.register('broken', () => {
      throw new Error('boom');
    });
    catalog.register('rejects', () => Promise.reject(new Error('boom')));
    catalog.register('ok', () => [offer('namespace:modes')]);
    await expect(catalog.list()).resolves.toEqual([offer('namespace:modes')]);
  });

  it('bounds the output', async () => {
    const catalog = createLatentCatalog({ limit: 2 });
    catalog.register('a', () => [offer('c'), offer('a'), offer('b')]);
    expect((await catalog.list()).map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('removes a source on dispose and keeps a newer registration', async () => {
    const catalog = createLatentCatalog();
    const first = catalog.register('a', () => [offer('x')]);
    first();
    expect(await catalog.list()).toEqual([]);
    const stale = catalog.register('a', () => [offer('y')]);
    catalog.register('a', () => [offer('z')]);
    stale();
    expect((await catalog.list()).map((entry) => entry.id)).toEqual(['z']);
  });

  it('passes the abort signal to readers', async () => {
    const catalog = createLatentCatalog();
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    catalog.register('a', (signal) => {
      seen = signal;
      return [];
    });
    await catalog.list(controller.signal);
    expect(seen).toBe(controller.signal);
  });
});

it('isolates reader changes until commit and discards aborted registrations', async () => {
  const values = new Map<object, unknown>();
  const swaps = new Map<object, () => void>();
  const factory: DiCellFactory = {
    createCell<S>(initial: S) {
      const cell = { read: (): S => values.get(cell) as S };
      values.set(cell, initial);
      return cell;
    },
    replace(cell, expected, next) {
      if (cell.read() !== expected) return false;
      values.set(cell, next);
      return true;
    },
    createSwap(cell, expected, next) {
      const swap = {} as PreparedCellSwap;
      swaps.set(swap, () => expect(factory.replace(cell, expected, next)).toBe(true));
      return swap;
    },
  };
  const live = createLatentCatalog({}, factory);
  const old = live.register('a', () => [offer('old')]);
  const snapshot = (catalog: typeof live) => catalog.list();
  const previous = [offer('old')];
  const next = [offer('new')];
  const participant = live as typeof live & DiTransactionParticipant<typeof live>;
  for (const commit of [false, true]) {
    const stage = participant[DI_TX_PARTICIPANT_SYMBOL](Symbol());
    const dispose = stage.view.register('a', () => next);
    expect(await snapshot(stage.view)).toEqual(next);
    const prepared = stage.prepareCommit();
    expect(await snapshot(live)).toEqual(previous);
    if (commit) {
      for (const swap of prepared) swaps.get(swap)!();
      old();
      expect(await snapshot(live)).toEqual(next);
    } else await stage.abort();
    dispose();

    expect(await snapshot(live)).toEqual(commit ? [] : previous);
  }
});
