import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ExtensionComposition } from '../../src/builders/cli/extensionAssembler';
import { resolveExpectedServiceProviders, serverPackageBundle } from '../../src/builders/server';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function writeServerPackage(
  root: string,
  name: string,
  options: { provides?: string[]; withDist?: boolean } = {},
): Promise<string> {
  const dir = path.join(root, name.replace(/^@[^/]+\//u, ''));
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src/entry.ts'), 'export default {};\n', 'utf8');
  if (options.withDist !== false) {
    await fs.writeFile(path.join(dir, 'dist/server.mjs'), 'export default { name: "test", apply() {} };\n', 'utf8');
  }
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '0.0.1',
      poServer: {
        entry: './src/entry.ts',
        dist: './dist/server.mjs',
        scopes: ['session'],
        ...(options.provides ? { provides: { session: options.provides } } : {}),
      },
    }),
    'utf8',
  );
  return path.join(dir, 'src/entry.ts');
}

describe('serverPackageBundle expected-provider inventory', () => {
  it('returns known: [] for retired, optional, unselected-preset, and not-yet-enabled layers', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-inv-'));
    tempDirs.push(root);
    const reviewEntry = await writeServerPackage(root, '@agimon-ai/test-review', { provides: ['po/review'] });
    const lintEntry = await writeServerPackage(root, '@agimon-ai/test-lint', {
      provides: ['po/lint-verdict'],
      withDist: false,
    });

    const compositions: ExtensionComposition[] = [
      {
        preset: { name: 'minimal' },
        layers: [],
        fingerprint: '',
        packageEntries: [reviewEntry],
        selections: [
          {
            manifestIndex: 0,
            layer: 'default',
            layerIndex: 0,
            entryKind: 'package',
            entryIndex: 0,
            selector: '@agimon-ai/test-review',
            baseDirectory: root,
            optional: false,
            outcome: 'resolved',
            path: reviewEntry,
          },
          {
            manifestIndex: 0,
            layer: 'default',
            layerIndex: 0,
            entryKind: 'package',
            entryIndex: 2,
            selector: '@agimon-ai/optional-pkg',
            baseDirectory: root,
            optional: true,
            outcome: 'missing-optional',
          },
        ],
      },
      {
        preset: { name: 'copilot' },
        layers: [],
        fingerprint: '',
        packageEntries: [reviewEntry, lintEntry],
        selections: [
          {
            manifestIndex: 0,
            layer: 'default',
            layerIndex: 0,
            entryKind: 'package',
            entryIndex: 0,
            selector: '@agimon-ai/test-review',
            baseDirectory: root,
            optional: false,
            outcome: 'resolved',
            path: reviewEntry,
          },
          {
            manifestIndex: 0,
            layer: 'coding',
            layerIndex: 1,
            entryKind: 'package',
            entryIndex: 0,
            selector: '@agimon-ai/test-lint',
            baseDirectory: root,
            optional: false,
            outcome: 'resolved',
            path: lintEntry,
          },
          {
            manifestIndex: 0,
            layer: 'default',
            layerIndex: 0,
            entryKind: 'package',
            entryIndex: 1,
            selector: '@agimon-ai/unsynced-in-other-preset',
            baseDirectory: root,
            optional: false,
            outcome: 'missing-optional',
          },
        ],
      },
    ];

    const skipped: string[] = [];
    const { inventory } = await serverPackageBundle(compositions, (msg) => skipped.push(msg));
    expect(skipped).toHaveLength(1);

    // Generic-only session (`minimal` without `coding`): retired, optional, unselected preset, and unbuilt `coding` all ignored.
    expect(
      resolveExpectedServiceProviders(inventory, 'po/lint-verdict', {
        preset: 'minimal',
        activeLayers: [],
      }),
    ).toEqual({ status: 'known', providers: [] });

    // Enabling `coding` from `minimal` checks ONLY already-active selection (never the layer being enabled).
    expect(
      resolveExpectedServiceProviders(inventory, 'po/review', {
        preset: 'minimal',
        activeLayers: [],
      }),
    ).toEqual({ status: 'known', providers: ['@agimon-ai/test-review'] });

    // Once `coding` IS in active selection and `test-lint` has missing `dist`, returns `unknown`.
    expect(
      resolveExpectedServiceProviders(inventory, 'po/lint-verdict', {
        preset: 'copilot',
        activeLayers: ['coding'],
      }),
    ).toMatchObject({
      status: 'unknown',
      unresolved: expect.arrayContaining(['@agimon-ai/test-lint', '@agimon-ai/unsynced-in-other-preset']),
    });
  });

  it('returns known providers when active selection is built and unknown when a custom package is unsynced', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-inv-built-'));
    tempDirs.push(root);
    const lintEntry = await writeServerPackage(root, '@agimon-ai/test-lint', {
      provides: ['po/lint-verdict'],
      withDist: true,
    });

    const builtComp: ExtensionComposition[] = [
      {
        preset: { name: 'copilot' },
        layers: [],
        fingerprint: '',
        packageEntries: [lintEntry],
        selections: [
          {
            manifestIndex: 0,
            layer: 'coding',
            layerIndex: 0,
            entryKind: 'package',
            entryIndex: 0,
            selector: '@agimon-ai/test-lint',
            baseDirectory: root,
            optional: false,
            outcome: 'resolved',
            path: lintEntry,
          },
        ],
      },
    ];
    const { inventory } = await serverPackageBundle(builtComp, () => undefined);
    expect(
      resolveExpectedServiceProviders(inventory, 'po/lint-verdict', {
        preset: 'copilot',
        activeLayers: ['coding'],
      }),
    ).toEqual({ status: 'known', providers: ['@agimon-ai/test-lint'] });

    // Unsynced custom package in active selection -> unknown.
    const unsyncedComp: ExtensionComposition[] = [
      {
        preset: { name: 'copilot' },
        layers: [],
        fingerprint: '',
        packageEntries: [],
        selections: [
          {
            manifestIndex: 0,
            layer: 'default',
            layerIndex: 0,
            entryKind: 'package',
            entryIndex: 0,
            selector: '@custom/missing-provider',
            baseDirectory: root,
            optional: false,
            outcome: 'missing-optional',
          },
        ],
      },
    ];
    const { inventory: unsyncedInv } = await serverPackageBundle(unsyncedComp, () => undefined);
    expect(
      resolveExpectedServiceProviders(unsyncedInv, 'po/lint-verdict', {
        preset: 'copilot',
        activeLayers: [],
      }),
    ).toMatchObject({
      status: 'unknown',
      unresolved: ['@custom/missing-provider'],
    });
  });
});
