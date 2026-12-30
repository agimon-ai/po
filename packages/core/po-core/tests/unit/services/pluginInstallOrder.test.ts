import { describe, expect, it } from 'vitest';

import { PluginCycleError } from '../../../src/dataTypes/effectErrors';
import { pluginInstallOrder } from '../../../src/services/pluginInstallOrder';
import type { PluginInstallCandidate } from '../../../src/services/pluginInstallOrder/type';

const pkg = (name: string, provides: string[] = [], injects: string[] = []): PluginInstallCandidate => ({
  name,
  provides,
  injects,
});

describe('pluginInstallOrder', () => {
  it('mounts a provider before the package that injects it and keeps arrival order otherwise', () => {
    const packages = [pkg('reader', [], ['po/store']), pkg('store', ['po/store']), pkg('alpha'), pkg('zeta')];
    expect(pluginInstallOrder(packages).order).toEqual(['store', 'reader', 'alpha', 'zeta']);
    expect(pluginInstallOrder([...packages].reverse()).order).toEqual(['zeta', 'alpha', 'store', 'reader']);
  });

  it('reports each cycle once with its path and still orders the waiting packages last', () => {
    const result = pluginInstallOrder([
      pkg('c', ['po/c'], ['po/a']),
      pkg('b', ['po/b'], ['po/c']),
      pkg('a', ['po/a'], ['po/b']),
      pkg('d', [], ['po/a']),
      pkg('free'),
    ]);
    expect(result.cycles).toEqual([new PluginCycleError({ path: ['a', 'b', 'c'] })]);
    expect(result.order).toEqual(['free', 'c', 'b', 'a', 'd']);
  });

  it('refuses every provider of a contract provided twice instead of electing one by timing', () => {
    const result = pluginInstallOrder([
      pkg('second', ['po/store']),
      pkg('first', ['po/store']),
      pkg('reader', [], ['po/store']),
    ]);
    expect(result.duplicates).toEqual([{ contract: 'po/store', providers: ['first', 'second'] }]);
    expect(result.order).toEqual(['reader']);
    expect(result.refused.get('first')).toBe("contract 'po/store' is provided by first and second");
  });

  it('ignores contracts provided outside the install and a package providing what it injects', () => {
    expect(pluginInstallOrder([pkg('self', ['po/x'], ['po/x', 'po/elsewhere'])])).toEqual({
      order: ['self'],
      cycles: [],
      duplicates: [],
      refused: new Map(),
    });
  });
});
