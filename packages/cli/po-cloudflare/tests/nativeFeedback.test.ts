import { expect, it, vi } from 'vitest';

import { admissionSnapshot, sessionAdmission, sessionPackageAllowed } from '../src/composition/pluginAdmission';
import { edgePackageEntries, loadEdgePackages } from '../src/composition/serverPackages';

vi.mock('virtual:po-server-packages', () => ({
  default: { '@agimon-ai/po-user-feedback': () => import('@agimon-ai/po-user-feedback/extensions/server') },
  contentRevisions: {},
  localePacks: {},
  packageLocales: {},
}));

const name = '@agimon-ai/po-user-feedback';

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

it('mounts native feedback only on the admitted session host and session', async () => {
  expect(edgePackageEntries()).toEqual([]);
  const entries = edgePackageEntries(false, false, false, true);
  expect(sessionPackageAllowed(name, new Set(), true)).toBe(false);
  for (const scope of ['host', 'workspace', 'session', 'owner'] as const) {
    const loaded = await loadEdgePackages(
      scope,
      (message) => {
        throw new Error(message);
      },
      entries,
    );
    expect(loaded.map(({ plugin }) => plugin.name)).toEqual(scope === 'host' || scope === 'session' ? [name] : []);
  }
});
