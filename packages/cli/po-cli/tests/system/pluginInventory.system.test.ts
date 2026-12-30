import fs from 'node:fs';
import path from 'node:path';

import { scanExtensions } from '@agimon-ai/po-build';
import { PO_CONFIG_TEMPLATES, REPOSITORY_PO_CONFIG_TEMPLATES } from '@agimon-ai/po-config/init';
import { FIXED_CORE_PACKAGES } from '@agimon-ai/po-core/serverPlugin';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

import { catalogPackages } from '../../../../../scripts/po-package-catalog.mjs';
import { resolveExtensionComposition } from '../../src/builders/cli/extensionAssembler';
import { PACKAGE_MATRIX, PACKED_TOOLING_PACKAGES, REPOSITORY_ROOT as root } from './packageMatrix';

const owners = fs
  .globSync('{packages,layers}/*/*/package.json', { cwd: root })
  .map((file) => path.dirname(file).replaceAll('\\', '/'))
  .sort();
const catalog = catalogPackages(root);
const fields = ['Server', 'Web', 'Native', 'Mcp'] as const;
type Entry = { client?: string; dist?: string; scopes: string[]; provides?: Record<string, string[]> };
interface Manifest extends Partial<Record<`po${(typeof fields)[number]}`, Entry>> {
  name: string;
  private?: boolean;
  exports?: Record<string, { import?: string; default?: string }>;
  pi?: { extensions: string[] };
}
function read(owner: string): Manifest {
  return JSON.parse(fs.readFileSync(path.join(root, owner, 'package.json'), 'utf8'));
}

type Bundle = { packages: (string | { name: string })[] };
function selections(yaml: string) {
  const seed: { default: Bundle; layers: Record<string, Bundle> } = parse(yaml);
  const result = new Map<string, string>();
  for (const [layer, bundle] of Object.entries({ default: seed.default, ...seed.layers })) {
    for (const entry of bundle.packages) result.set(typeof entry === 'string' ? entry : entry.name, layer);
  }
  return result;
}
const home = selections(PO_CONFIG_TEMPLATES['presets.yaml']);
const repo = selections(REPOSITORY_PO_CONFIG_TEMPLATES['presets.yaml']);

function inventory(owner: string) {
  const packageDir = path.join(root, owner);
  const manifest = read(owner);
  const { name } = manifest;
  const routes = scanExtensions({ packageDir }).entries;
  const surfaces = fields.flatMap((field) => {
    const entry = manifest[`po${field}`];
    const platform = field.toLowerCase();
    const kinds = routes.filter((route) => route.platform === platform).map((route) => route.surface ?? route.role);
    if (!entry && !kinds.length) return [];
    const counts = [...new Set(kinds)]
      .sort()
      .map((kind) => kind + ':' + kinds.filter((value) => value === kind).length);
    const scopes = entry?.scopes.join(',') ?? 'undeclared';
    return [platform + ':' + scopes + ' (' + (counts.join(',') || 'manual') + ')'];
  });
  const exported = Object.keys(manifest.exports ?? {})
    .filter((key) => key.startsWith('./extensions/'))
    .map((key) => key.slice('./extensions/'.length))
    .sort();
  const services = Object.entries(manifest.poServer?.provides ?? {})
    .flatMap(([scope, ids]) => ids.map((id) => scope + ':' + id))
    .sort();
  // Include imperative registration sites outside the routed tree, even in support packages.
  const registrations = new Set<string>();
  for (const file of fs.globSync('src/services/**/*.{ts,tsx}', { cwd: packageDir })) {
    const text = fs.readFileSync(path.join(packageDir, file), 'utf8');
    for (const match of text.matchAll(/\.(register\w*|createPo\w*Provider|provide|follow)(?:[?][.](?:bind)?)?\s*\(/gu))
      registrations.add(path.normalize(file).split(path.sep)[2] + ':' + match[1]);
  }
  const packed = PACKAGE_MATRIX.find((item) => item.name === name);
  if (packed) expect(packed.relativeDirectory, name).toBe(owner);
  const pack =
    packed?.contributions
      .map((item) => item.field.slice(2).toLowerCase() + ':' + item.scopes.join(','))
      .sort()
      .join('; ') ||
    (packed ? 'package' : PACKED_TOOLING_PACKAGES.some((item) => item.name === name) ? 'tooling' : '-');
  const runtime = catalog.find((item) => item.name === name);
  const selection = [
    FIXED_CORE_PACKAGES.some((item) => item === name) ? 'fixed' : '',
    runtime?.feature ? 'install' : runtime ? 'payload' : '',
    home.get(name) ?? '-',
    repo.get(name) ?? '-',
  ]
    .filter(Boolean)
    .join('/');
  return [
    owner,
    name + (manifest.private ? ' private' : ''),
    selection,
    surfaces.join('; ') || '-',
    exported.join(',') || '-',
    manifest.pi?.extensions.join(',') || '-',
    services.join(',') || '-',
    [...registrations].sort().join(',') || '-',
    pack,
  ];
}

it('accounts for every owner, routed platform, service, runtime selection and packed contract', () => {
  const rows = fs
    .readFileSync(new URL('./pluginInventory.md', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  expect(rows.map((row) => row.slice(0, -2))).toEqual(owners.map(inventory));
  for (const row of rows) {
    const [impact, test] = row.slice(-2);
    expect(impact, row[0]).toBeTruthy();
    if (test !== '-') expect(fs.existsSync(path.join(root, row[0], test)), test).toBe(true);
  }
});

it('reconciles fixed host ownership with CLI composition without preset features', () => {
  const composition = resolveExtensionComposition({
    layers: [],
    presetsConfig: { layers: {}, defaultPreset: 'empty', preset: { empty: { description: 'Empty', layers: [] } } },
    resolvers: {
      ownEntry: () => '@agimon-ai/po-cli/extensions/server',
      packageEntry: (name) => name,
      optionalPackageEntry: () => undefined,
      localEntry: () => undefined,
      localEntries: () => undefined,
    },
  });
  const entries = composition.packageEntries;
  const environment = '@agimon-ai/po-environment/extensions/server';
  expect(entries.filter((entry) => entry === environment)).toHaveLength(1);
  const vault = entries.indexOf('@agimon-ai/po-vault/extensions/server');
  expect(vault).toBeGreaterThanOrEqual(0);
  expect(entries[vault + 1]).toBe(environment);
  expect(entries.slice(-2)).toEqual([
    '@agimon-ai/po-cache/extensions/server',
    '@agimon-ai/po-network/extensions/server',
  ]);
  // Autostop is reserved by fixed-core policy, but not selected by the CLI assembler.
  expect(composition.packageEntries.slice().sort()).toEqual(
    FIXED_CORE_PACKAGES.filter((name) => name !== '@agimon-ai/po-autostop')
      .map((name) => name + '/extensions/server')
      .sort(),
  );
});

it('resolves generated server, web, MCP and Pi outputs including unpacked owners', () => {
  for (const owner of owners) {
    const manifest = read(owner);
    for (const field of ['Server', 'Web', 'Mcp'] as const) {
      const entry = manifest[`po${field}`];
      if (!entry) continue;
      const subpath = './extensions/' + field.toLowerCase();
      const output = './dist/extensions/' + field.toLowerCase() + '.mjs';
      expect(entry.client ?? entry.dist, owner).toBe(output);
      if (field !== 'Mcp') {
        const exported = manifest.exports?.[subpath];
        expect(exported?.import ?? exported?.default, owner).toBe(output);
      }
      expect(fs.existsSync(path.join(root, owner, output)), owner).toBe(true);
    }
    for (const entry of manifest.pi?.extensions ?? [])
      expect(fs.existsSync(path.join(root, owner, entry)), owner).toBe(true);
  }
});

it('checks native independently, including export-only plugins', () => {
  for (const owner of owners) {
    const manifest = read(owner);
    const entry = manifest.exports?.['./extensions/native'];
    if (!entry && !manifest.poNative) continue;
    const client = entry?.import ?? entry?.default;
    expect(client, owner).toBe(manifest.poNative?.client ?? './dist/extensions/native.mjs');
    expect(fs.existsSync(path.join(root, owner, client!)), owner).toBe(true);
  }
});
