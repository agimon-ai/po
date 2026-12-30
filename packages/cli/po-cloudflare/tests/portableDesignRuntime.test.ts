import { expect, it, vi } from 'vitest';

import { admissionSnapshot, sessionAdmission, sessionPackageAllowed } from '../src/composition/pluginAdmission';
import { edgePackageEntries, loadEdgePackages } from '../src/composition/serverPackages';

vi.mock('virtual:po-server-packages', () => ({
  default: {
    '@agimon-ai/po-style-system': () => import('@agimon-ai/po-style-system/portable'),
    '@agimon-ai/po-image-gen': () => import('@agimon-ai/po-image-gen/extensions/server'),
  },
  contentRevisions: {},
  localePacks: {},
  packageLocales: {},
}));

const design = '@agimon-ai/po-style-system';
const images = '@agimon-ai/po-image-gen';

it('loads portable design independently of image authorization', async () => {
  expect(edgePackageEntries()).toEqual([]);
  const entries = edgePackageEntries(false, false, false, false, false, true);
  const loaded = await loadEdgePackages(
    'session',
    (message) => {
      throw new Error(message);
    },
    entries,
  );
  expect(loaded.map(({ plugin }) => plugin.name)).toEqual([design]);
  expect(edgePackageEntries(false, false, false, false, true).map((entry) => entry.packageName)).toEqual([images]);
});

it.each([design, images])(
  'requires explicit primary session selection for %s during shadow evaluation',
  async (name) => {
    for (const network of [true, false]) {
      for (const selected of [true, false]) {
        const { inactive } = await sessionAdmission(
          [name],
          async () => admissionSnapshot([name], new Set(selected ? [name] : []), '1', true, false),
          network,
          false,
          false,
        );
        expect(sessionPackageAllowed(name, inactive, false)).toBe(selected);
        expect(sessionPackageAllowed(name, inactive, true)).toBe(false);
      }
    }
  },
);
