import { describe, expect, it } from 'vitest';

import { LockfilePruner } from '../../src/services/index.js';
import type { PnpmLockfile } from '../../src/types/index.js';

const dep = (version: string) => ({ specifier: version, version });

const lockfile: PnpmLockfile = {
  lockfileVersion: '9.0',
  settings: { autoInstallPeers: true },
  importers: {
    '.': { devDependencies: { nx: dep('1.0.0') } },
    'products/demo': {
      dependencies: { react: dep('18.0.0'), shared: dep('link:../../libs/shared'), other: dep('link:../other') },
    },
    'products/other': { dependencies: { lodash: dep('4.0.0') } },
    'libs/shared': { dependencies: { alias: dep('real-pkg@2.0.0') } },
  },
  packages: {
    'lodash@4.0.0': {},
    'loose-envify@1.0.0': {},
    'nx@1.0.0': {},
    'react@18.0.0': {},
    'real-pkg@2.0.0': {},
  },
  snapshots: {
    'lodash@4.0.0': {},
    'loose-envify@1.0.0': {},
    'nx@1.0.0': {},
    'react@18.0.0(peer@1.0.0)': { dependencies: { 'loose-envify': '1.0.0' } },
    'real-pkg@2.0.0': {},
  },
};
lockfile.importers['products/demo'] = {
  dependencies: {
    react: dep('18.0.0(peer@1.0.0)'),
    shared: dep('link:../../libs/shared'),
    other: dep('link:../other'),
  },
};

describe('LockfilePruner', () => {
  const pruner = new LockfilePruner();

  it('keeps in-cone importers and only the snapshots they reach', () => {
    const { lockfile: pruned, stats } = pruner.prune(lockfile, ['libs', 'products/demo']);

    expect(Object.keys(pruned.importers)).toEqual(['.', 'products/demo', 'libs/shared']);
    expect(Object.keys(pruned.snapshots ?? {})).toEqual([
      'loose-envify@1.0.0',
      'nx@1.0.0',
      'react@18.0.0(peer@1.0.0)',
      'real-pkg@2.0.0',
    ]);
    expect(Object.keys(pruned.packages ?? {})).toEqual([
      'loose-envify@1.0.0',
      'nx@1.0.0',
      'react@18.0.0',
      'real-pkg@2.0.0',
    ]);
    expect(pruned.settings).toEqual({ autoInstallPeers: true });
    expect(stats).toEqual({
      importers: '3/4',
      packages: '4/5',
      snapshots: '4/5',
      outOfConeLinks: ['products/demo -> other (products/other)'],
    });
  });

  it('throws when an importer dependency has no snapshot', () => {
    const broken: PnpmLockfile = {
      lockfileVersion: '9.0',
      importers: { '.': { dependencies: { gone: dep('1.0.0') } } },
    };
    expect(() => pruner.prune(broken, [])).toThrow(expect.objectContaining({ code: 'LOCKFILE_UNRESOLVED' }));
  });

  it('round-trips YAML and rejects malformed lockfiles', () => {
    const text = pruner.stringify(pruner.prune(lockfile, ['products/other']).lockfile);
    const parsed = pruner.parse(text);
    expect(Object.keys(parsed.importers)).toEqual(['.', 'products/other']);
    expect(parsed.lockfileVersion).toBe('9.0');
    expect(() => pruner.parse('lockfileVersion: 9\n')).toThrow(expect.objectContaining({ code: 'INVALID_LOCKFILE' }));
  });
});
