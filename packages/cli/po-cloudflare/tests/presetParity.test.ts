import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { readPresetsView } from '@agimon-ai/po-config/presets';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import { PO_CONFIG_TEMPLATES } from '../../../foundations/po-config/src/services/init/templates';
import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';
import { CLOUD_MODES, cloudParityInventory } from '../src/composition/parityInventory';
import { CLOUD_PARITY_LEDGER } from '../src/composition/parityPolicy';
import { workspaceManifests } from './workspaceManifests';

// Sanitized personal comparison, independent of both the maintained seed and the Cloud policy.
const personal = [
  'read',
  'grep',
  'edit',
  'file-edit',
  'goal',
  'task',
  'log',
  'space',
  'prompt',
  'calendar',
  'mcp',
  'template-advanced',
  'template-elegant',
  'template-desktop',
  'backdrop-bamboo',
  'routine',
  'web-search',
  'team',
  'plan',
  'codemode',
  'help',
  'voice',
  'runner',
  'browse',
  'model-guidance',
  'user-feedback',
  'image-gen',
  'style-system',
  'lint',
  'sandbox',
  'computer-use',
].map((name) => '@agimon-ai/po-' + name);

it('preserves the independently reviewed personal profile and its pending packages', () => {
  const profile = CLOUD_PARITY_LEDGER.filter((entry) => entry.profile === 'both');
  expect(profile.map((entry) => entry.packageName).sort()).toEqual([...personal].sort());
  expect(profile.filter((entry) => entry.target === 'excluded').map((entry) => entry.packageName)).toEqual(
    personal.slice(-3),
  );
});

const manifests = workspaceManifests().filter((row) => !row.private);
it.each(CLOUD_MODES)('classifies the full public workspace for %s', (mode) => {
  const rows = cloudParityInventory(mode);
  const names = rows.map((row) => row.packageName);
  expect(new Set(names).size).toBe(names.length);
  expect(names).toHaveLength(124);
  expect(rows.find((row) => row.packageName === '@agimon-ai/po-blocker')).toMatchObject({ mounted: true });
  expect(rows.find((row) => row.packageName === '@agimon-ai/po-reconcile')).toMatchObject({
    role: 'library',
    mounted: false,
  });
  expect(rows.find((row) => row.packageName === '@agimon-ai/po-di')).toMatchObject({ role: 'library', mounted: false });
  expect(names.sort()).toEqual(manifests.map((row) => row.name).sort());
  expect(
    rows
      .filter((row) => row.role === 'hardware')
      .map((row) => row.packageName)
      .sort(),
  ).toEqual(['@agimon-ai/po-computer-use', '@agimon-ai/po-ios']);
  expect(rows.filter((row) => row.mounted).map((row) => row.packageName)).toEqual(COMPOSED_PACKAGES);
  expect(rows.filter((row) => row.present && !row.mounted).map((row) => row.packageName)).toEqual(WEB_ONLY_PACKAGES);
  for (const row of rows) {
    expect(row.mode).toBe(mode);
    if (row.role !== 'hardware') expect([1, 2, 3]).toContain(row.tier);
    // No positive end-to-end parity proofs registered yet. Neither a refusal
    // stub nor a passing import or shared scope test can promote a package.
    expect(row.verified, row.packageName).toBe(false);
    expect(row.productionEnabled, row.packageName).toBe(false);
  }
});

it('classifies exactly the maintained distribution defaults and active copilot layers', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'po-parity-'));
  try {
    await mkdir(path.join(cwd, '.po'));
    await writeFile(path.join(cwd, '.po', 'presets.yaml'), PO_CONFIG_TEMPLATES['presets.yaml']);
    const view = await readPresetsView(new NodeExecutionEnv({ cwd }), cwd, {}, undefined, createNodePlatform().path);
    expect(view.defaultPreset).toBe('copilot');
    const preset = view.presets.find(({ name }) => name === view.defaultPreset)!;
    const distribution = new Set([...view.alwaysIncluded, ...preset.layers.flatMap((layer) => layer.packages)]);
    expect(
      new Set(CLOUD_PARITY_LEDGER.filter((entry) => entry.profile !== 'cloud').map((entry) => entry.packageName)),
    ).toEqual(distribution);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('keeps catalog membership and initial org rollout aligned without seeding every selectable layer', async () => {
  const catalog = JSON.parse(
    await readFile(path.resolve(import.meta.dirname, '../../../../scripts/po-plugin-catalog.json'), 'utf8'),
  ) as { layers: { id: string; packages: { name: string }[] }[] };
  for (const entry of CLOUD_PARITY_LEDGER) {
    const layers = catalog.layers.filter((layer) => layer.packages.some((pkg) => pkg.name === entry.packageName));
    expect(
      layers.map((layer) => layer.id),
      entry.packageName,
    ).toEqual(entry.layer ? [entry.layer] : []);
  }
  expect(
    CLOUD_PARITY_LEDGER.filter((entry) => entry.rollout === 'initial')
      .map((entry) => entry.layer ?? '')
      .sort(),
  ).toEqual(['browser', 'calendar', 'spreadsheet', 'team', 'workflow']);
});

it('always admits Environment on the owner host and in sessions without a layer', () => {
  expect(CLOUD_PARITY_LEDGER.find((entry) => entry.packageName === '@agimon-ai/po-environment')).toMatchObject({
    target: 'server',
    profile: 'cloud',
    scopes: ['host', 'session'],
    ownerHost: true,
    layer: null,
    rollout: 'always',
  });
});

it('rejects duplicate names, invalid mounts, stale exceptions and missing prerequisites', async () => {
  const tests = new Set(await readdir(import.meta.dirname));
  const names = CLOUD_PARITY_LEDGER.map((entry) => entry.packageName);
  expect(new Set(names).size).toBe(names.length);
  // These are unmounted parity gaps, not permanent hardware exclusions.
  expect(
    CLOUD_PARITY_LEDGER.filter((entry) => entry.target === 'excluded')
      .map((entry) => entry.packageName)
      .sort(),
  ).toEqual(
    ['auth-server', 'computer-use', 'gateway', 'git', 'lint', 'sandbox'].map((name) => '@agimon-ai/po-' + name),
  );
  const loaded = new Set<string>();
  for (const entry of CLOUD_PARITY_LEDGER) {
    const { packageName, scopes, target } = entry;
    expect(tests.has(entry.acceptance), packageName).toBe(true);
    if (target === 'excluded') expect(entry.profile, packageName).not.toBe('cloud');
    if (target === 'server') {
      expect([['session'], ['host', 'session'], ['host', 'workspace', 'session']], packageName).toContainEqual(scopes);
      for (const dependency of entry.dependencies) expect(loaded.has(dependency), packageName).toBe(true);
      loaded.add(packageName);
    } else {
      expect(scopes, packageName).toEqual([]);
      expect(entry.ownerHost, packageName).toBe(false);
    }
    expect(Boolean(entry.exception?.trim()), packageName).toBe(
      target === 'excluded' || packageName === '@agimon-ai/po-mcp',
    );
    expect(entry.rollout === 'excluded', packageName).toBe(target === 'excluded');
    expect(entry.delivery === 'web-only', packageName).toBe(target === 'web');
    if (entry.delivery === 'conditional') {
      expect(entry.flags.length, packageName).toBeGreaterThan(0);
      expect(entry.bindings.length, packageName).toBeGreaterThan(0);
    }
  }
  expect(CLOUD_PARITY_LEDGER.find((entry) => entry.packageName === '@agimon-ai/po-routine')?.dependencies).toContain(
    '@agimon-ai/po-review',
  );
  expect(loaded.has('@agimon-ai/po-lint')).toBe(false);
});

// Both public modes share one build. The hosted app checks its signed manifest separately.
it('matches the full self-host build in bearer and signed-in modes', async () => {
  const { buildComposition } = await import('../edgeBuild');
  const composition = await buildComposition();
  for (const mode of ['bearer', 'signed-in'] as const) {
    const rows = cloudParityInventory(mode);
    expect(rows.filter((row) => row.mounted).map((row) => row.packageName)).toEqual(composition.serverPackages);
    expect(
      rows
        .filter((row) => row.present)
        .map((row) => row.packageName)
        .sort(),
    ).toEqual([...composition.webPackages].sort());
    const suite = mode === 'bearer' ? 'selfHost.test.ts' : 'cloud.test.ts';
    for (const row of rows) expect(row.tests, row.packageName).toContain(suite);
  }
}, 30000);
