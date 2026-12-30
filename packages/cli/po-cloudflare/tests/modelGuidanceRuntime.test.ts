import { expect, it, vi } from 'vitest';

import { admissionSnapshot, sessionAdmission } from '../src/composition/pluginAdmission';
import { edgePackageEntries, loadEdgePackages } from '../src/composition/serverPackages';

vi.mock('virtual:po-server-packages', () => ({
  default: { '@agimon-ai/po-model-guidance': () => import('@agimon-ai/po-model-guidance/extensions/server') },
  contentRevisions: {},
  localePacks: {},
  packageLocales: {},
}));

const name = '@agimon-ai/po-model-guidance';

it('requires explicit selection even during shadow evaluation or owner outage', async () => {
  for (const network of [false, true]) {
    const denied = await sessionAdmission(
      [name],
      async () => admissionSnapshot([name], new Set(), '1', true, true),
      network,
      false,
      false,
    );
    expect(denied.inactive.has(name)).toBe(true);
    const outage = await sessionAdmission(
      [name],
      async () => {
        throw new Error('offline');
      },
      network,
      false,
      false,
    );
    expect(outage.inactive.has(name)).toBe(true);
    const admitted = await sessionAdmission(
      [name],
      async () => admissionSnapshot([name], new Set([name]), '2', true, false),
      network,
      false,
      false,
    );
    expect(admitted.inactive.has(name)).toBe(false);
  }
});

it('registers the guidance hook only with the capability enabled', async () => {
  expect(edgePackageEntries()).toEqual([]);
  const entries = edgePackageEntries(false, false, true);
  const loaded = await loadEdgePackages(
    'session',
    (message) => {
      throw new Error(message);
    },
    entries,
  );
  expect(loaded.map(({ plugin }) => plugin.name)).toEqual([name]);
  expect(loaded[0]?.plugin.session?.contributions?.hooks).toHaveLength(1);
});
