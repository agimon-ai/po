import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import {
  archiveFilename,
  catalogPackages,
  catalogMetadata,
  curatedLogo,
  pluginLogo,
  writePackageCatalog,
} from '../../../../scripts/po-package-catalog.mjs';
import curated from '../../../../scripts/po-plugin-catalog.json';
import { pluginCatalogSchema, tierOf } from '../src/schemas/pluginCatalog';
import { PluginMarketplaceCatalogSchema, PluginInstallRequestSchema } from '../src/schemas/pluginMarketplace';

const registry = vi.hoisted(() => ({
  integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
  archives: [] as string[],
  bytes: 'packed release bytes',
  failedLookups: new Map<string, string>(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    execFileSync: (...args: Parameters<typeof original.execFileSync>) => {
      if (args[0] === 'npm') {
        const spec = (args[1] as string[])[1]!;
        for (const [name, code] of registry.failedLookups) {
          if (spec.startsWith(`${name}@`)) {
            throw Object.assign(new Error(`Registry lookup failed: ${code}`), {
              stdout: JSON.stringify({ error: { code } }),
            });
          }
        }
        return JSON.stringify({ integrity: registry.integrity });
      }
      if (args[0] === 'pnpm') {
        const command = args[1] as string[];
        const archive = command[command.indexOf('--out') + 1]!;
        fs.writeFileSync(archive, registry.bytes);
        registry.archives.push(archive);
        return '> prepack lifecycle output\n';
      }
      return original.execFileSync(...args);
    },
  };
});

const catalog = Schema.decodeUnknownSync(pluginCatalogSchema)(curated);

describe('trusted plugin catalog', () => {
  it('is serializable and gives unlisted packages no authority to promote themselves', () => {
    expect(Schema.decodeUnknownSync(pluginCatalogSchema)(JSON.parse(JSON.stringify(catalog)))).toEqual(catalog);
    const manifest = { name: '@third-party/plugin', tier: 'core' };
    expect(tierOf(manifest.name, catalog)).toBe('plugin');
    expect(tierOf('toString', catalog)).toBe('plugin');
    expect(tierOf('@agimon-ai/po-domain', catalog)).toBe('foundation');
    expect(tierOf('@agimon-ai/po-calendar', catalog)).toBe('plugin');
    expect(
      Schema.decodeUnknownResult(pluginCatalogSchema)({ ...catalog, packageTiers: { unknown: 'admin' } })._tag ===
        'Success',
    ).toBe(false);
  });

  it('puts every first-party layer package on a card, with the agreed names', () => {
    const root = path.resolve(import.meta.dirname, '../../../..');
    const members = new Set(catalog.layers.flatMap((layer) => layer.packages.map(({ name }) => name)));
    const layerPackages = fs.globSync('layers/*/*/package.json', { cwd: root }).map(
      (manifest) =>
        (
          JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8')) as {
            name: string;
          }
        ).name,
    );
    expect(layerPackages.filter((name) => !members.has(name))).toEqual([]);
    // Cloudflare derives plugin deactivation from these cards. Wake must stay active without Calendar.
    expect(members.has('@agimon-ai/po-blocker')).toBe(false);
    expect(members.has('@agimon-ai/po-wake')).toBe(false);
    expect(catalog.layers.find((layer) => layer.id === 'calendar')?.name).toBe('Schedule');
    expect(catalog.layers.find((layer) => layer.id === 'image-gen')?.name).toBe('Image maker');
  });

  it('covers first-party settings pages and the Vault environment settings fills', () => {
    const root = path.resolve(import.meta.dirname, '../../../..');
    const owners: Record<string, string> = {};
    for (const [group, tier] of Object.entries({
      core: 'core',
      foundations: 'foundation',
      default: 'default',
      modes: 'mode',
    })) {
      const dir = path.join(root, 'packages', group);
      for (const entry of fs.readdirSync(dir)) {
        const packageDir = path.join(dir, entry);
        const extensions = path.join(packageDir, 'src/extensions');
        if (!fs.existsSync(extensions)) continue;
        const settings = fs
          .readdirSync(extensions, { recursive: true })
          .some((file) =>
            /(?:^|\/)(?:setting|repository-settings-panel)\/[^/]+\.(?:web|native)\.tsx?$/.test(String(file)),
          );
        // Environment contributes its settings panel inside Vault on both clients instead of routing its own page.
        const environmentSettings = ['web', 'native'].every((client) =>
          fs.existsSync(path.join(extensions, '(frontend)', 'fill', `environment.vault.environment.${client}.tsx`)),
        );
        if (settings || environmentSettings) {
          owners[JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).name] = tier;
        }
      }
    }
    expect(catalog.packageTiers).toEqual(owners);
  });

  it('bundles the curated metadata into the existing package catalog', () => {
    const outDir = fs.mkdtempSync(path.join(import.meta.dirname, '.catalog-'));
    try {
      const result = writePackageCatalog({ root: path.resolve(import.meta.dirname, '../../../..'), outDir });
      expect(Schema.decodeUnknownSync(pluginCatalogSchema)(result.pluginCatalog)).toEqual(result.pluginCatalog);
      const spreadsheet = result.pluginCatalog.layers.find((layer) => layer.id === 'spreadsheet');
      expect(spreadsheet?.tools?.[0]?.operations).toHaveLength(9);
      expect(spreadsheet?.skills).toHaveLength(2);
      for (const layer of result.pluginCatalog.layers) {
        for (const tool of layer.tools ?? []) expect(tool.description, tool.name).toBeTruthy();
      }
      const packageName = '@agimon-ai/po-image-gen';
      expect(result.pluginCatalog.layers.find((layer) => layer.id === 'image-gen')).toMatchObject({
        developer: 'Vuong Ngo',
        publisher: 'Po',
        requirements: ['ChatGPT sign-in'],
        logo: expect.stringMatching(/^data:image\/png;base64,/u),
        tools: [
          { packageName, name: 'imagegen', kind: 'tool' },
          { packageName, name: 'imagegen', kind: 'namespace', members: ['generate'] },
        ],
        skills: [
          {
            packageName,
            name: 'codemode-how-to-image-gen',
            description: expect.stringContaining('Generate or edit images'),
          },
        ],
      });
      expect(writePackageCatalog({ root: path.resolve(import.meta.dirname, '../../../..'), outDir })).toEqual(result);
      expect(result.pluginCatalog.layers.map((layer) => layer.id)).toEqual(catalog.layers.map((layer) => layer.id));
      expect(
        result.pluginCatalog.layers.every((layer) =>
          layer.packages.every((member) => !!member.version && member.integrity === undefined),
        ),
      ).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'index.json'), 'utf8')).pluginCatalog).toEqual(
        result.pluginCatalog,
      );
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});

it('generates curated pins from published registry metadata and fails closed without SHA-512', () => {
  const outDir = fs.mkdtempSync(path.join(import.meta.dirname, '.catalog-'));
  try {
    const result = writePackageCatalog({
      root: path.resolve(import.meta.dirname, '../../../..'),
      outDir,
      registryIntegrity: true,
    });
    for (const layer of result.pluginCatalog.layers) {
      for (const member of layer.packages) {
        expect(member.version).toBe(result.packages[member.name!]!.version);
        expect(member.integrity).toBe(registry.integrity);
      }
    }
    registry.integrity = '';
    expect(() =>
      writePackageCatalog({ root: path.resolve(import.meta.dirname, '../../../..'), outDir, registryIntegrity: true }),
    ).toThrow('Missing published SHA-512 integrity');
  } finally {
    registry.integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

it('hashes local release bytes without requiring published versions or retaining archives', () => {
  const outDir = fs.mkdtempSync(path.join(import.meta.dirname, '.catalog-'));
  registry.archives = [];
  registry.integrity = '';
  try {
    const result = writePackageCatalog({
      root: path.resolve(import.meta.dirname, '../../../..'),
      outDir,
      localIntegrity: true,
    });
    const members = result.pluginCatalog.layers.flatMap((layer) => layer.packages);
    expect(registry.archives).toHaveLength(members.length);
    for (const member of members) {
      expect(member.version).toBe(result.packages[member.name!]!.version);
      expect(member.integrity).toBe(`sha512-${createHash('sha512').update(registry.bytes).digest('base64')}`);
    }
    expect(registry.archives.every((archive) => !fs.existsSync(path.dirname(archive)))).toBe(true);
    expect(fs.readdirSync(outDir)).toEqual(['index.json']);
  } finally {
    registry.integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

it('reuses published integrity on release retries and packs only unpublished versions', () => {
  const outDir = fs.mkdtempSync(path.join(import.meta.dirname, '.catalog-'));
  const options = {
    root: path.resolve(import.meta.dirname, '../../../..'),
    outDir,
    registryIntegrity: true,
    localIntegrity: true,
  };
  const published = '@agimon-ai/po-backdrop-bamboo';
  const missing = '@agimon-ai/po-template-advanced';
  registry.archives = [];
  registry.failedLookups.set(missing, 'E404');
  try {
    const members = writePackageCatalog(options).pluginCatalog.layers.flatMap((layer) => layer.packages);
    expect(members.find(({ name }) => name === published)?.integrity).toBe(registry.integrity);
    expect(members.find(({ name }) => name === missing)?.integrity).toBe(
      `sha512-${createHash('sha512').update(registry.bytes).digest('base64')}`,
    );
    expect(registry.archives).toHaveLength(1);
    registry.failedLookups.set(missing, 'E503');
    expect(() => writePackageCatalog(options)).toThrow('Registry lookup failed: E503');
    expect(registry.archives).toHaveLength(1);
  } finally {
    registry.failedLookups.clear();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

it('embeds a plugin logo from its package as an image data URI, and refuses anything else', () => {
  const root = fs.mkdtempSync(path.join(import.meta.dirname, '.logo-'));
  try {
    fs.writeFileSync(path.join(root, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(root, 'big.png'), Buffer.alloc(33 * 1024));
    fs.writeFileSync(path.join(root, 'logo.html'), '<script>1</script>');
    const member = { root, files: ['logo.svg'], logo: 'logo.svg' };
    expect(() => curatedLogo([])).toThrow('exactly one');
    expect(() => curatedLogo([member, member])).toThrow('exactly one');
    expect(() => curatedLogo([{ ...member, logo: '../outside.svg' }])).toThrow('outside');
    expect(() => curatedLogo([{ ...member, logo: 'big.png' }])).toThrow('over 32 KB');
    expect(() => curatedLogo([{ ...member, files: [] }])).toThrow('files');
    const logo = pluginLogo(root, './logo.svg');
    expect(logo).toMatch(/^data:image\/svg\+xml;base64,/u);
    const layer = { ...catalog.layers[0]!, logo };
    expect(Schema.decodeUnknownResult(pluginCatalogSchema)({ ...catalog, layers: [layer] })._tag === 'Success').toBe(
      true,
    );
    expect(() => pluginLogo(root, '../outside.svg')).toThrow('outside its package');
    expect(() => pluginLogo(root, './logo.html')).toThrow('.svg or .png');
    expect(() => pluginLogo(root, './big.png')).toThrow('over 32 KB');
    for (const bad of ['https://evil.test/logo.png', 'data:text/html;base64,PHNjcmlwdD4=', 'javascript:alert(1)'])
      expect(
        Schema.decodeUnknownResult(pluginCatalogSchema)({ ...catalog, layers: [{ ...layer, logo: bad }] })._tag ===
          'Success',
      ).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('copies retained candidate tarballs verbatim with tarballDir without repacking and fails closed on missing or drifted bytes', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const outDir = fs.mkdtempSync(path.join(import.meta.dirname, '.catalog-tarball-'));
  const outArchivesDir = fs.mkdtempSync(path.join(import.meta.dirname, '.catalog-archives-'));
  const tarballDir = fs.mkdtempSync(path.join(import.meta.dirname, '.candidate-dir-'));
  registry.archives = [];
  try {
    const entries = catalogPackages(repoRoot);
    const manifestPackages = [];
    for (const entry of entries) {
      const filename = archiveFilename(entry);
      const payload = Buffer.from(`candidate-bytes:${entry.name}@${entry.version}`);
      fs.writeFileSync(path.join(tarballDir, filename), payload);
      const sha512 = `sha512-${createHash('sha512').update(payload).digest('base64')}`;
      manifestPackages.push({ name: entry.name, version: entry.version, filename, sha512 });
    }
    fs.writeFileSync(
      path.join(tarballDir, 'candidate-manifest.json'),
      JSON.stringify({ packages: manifestPackages }, null, 2),
    );

    // 1. Metadata-only mode (--tarball-dir): computes curated pins from retained tarballs without invoking pnpm pack.
    const metaCatalog = writePackageCatalog({ root: repoRoot, outDir, tarballDir });
    expect(registry.archives).toHaveLength(0);
    for (const layer of metaCatalog.pluginCatalog.layers) {
      for (const member of layer.packages) {
        const expected = manifestPackages.find((item) => item.name === member.name)!;
        expect(member.integrity).toBe(expected.sha512);
      }
    }

    // 2. Archive mode (Desktop runtime catalog): copies exact retained .tgz bytes without repacking.
    const archivedCatalog = writePackageCatalog({ root: repoRoot, outDir: outArchivesDir, tarballDir, archives: true });
    expect(registry.archives).toHaveLength(0);
    const sample = manifestPackages[0]!;
    expect(archivedCatalog.packages[sample.name]?.archive).toBe(sample.filename);
    expect(fs.readFileSync(path.join(outArchivesDir, sample.filename))).toEqual(
      fs.readFileSync(path.join(tarballDir, sample.filename)),
    );

    // 3. Fail closed on SHA-512 drift.
    fs.writeFileSync(path.join(tarballDir, sample.filename), Buffer.from('tampered-bytes'));
    expect(() => writePackageCatalog({ root: repoRoot, outDir: outArchivesDir, tarballDir, archives: true })).toThrow(
      'SHA-512 drift',
    );

    // 4. Fail closed on missing tarball.
    fs.rmSync(path.join(tarballDir, sample.filename));
    expect(() => writePackageCatalog({ root: repoRoot, outDir: outArchivesDir, tarballDir, archives: true })).toThrow(
      'Missing candidate tarball',
    );
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(outArchivesDir, { recursive: true, force: true });
    fs.rmSync(tarballDir, { recursive: true, force: true });
  }
});

it('reads declarations without executing code and distinguishes unknown from empty', () => {
  const root = fs.mkdtempSync(path.join(import.meta.dirname, '.static-'));
  try {
    const entry = { root, name: 'example', author: { name: ' Jane ' } };
    const resource = path.join(root, 'src/extensions/workspaces/sessions/(backend)/resource');
    fs.mkdirSync(resource, { recursive: true });
    expect(catalogMetadata([entry])).toEqual({ developer: 'Jane', tools: [], skills: [] });
    expect(catalogMetadata([entry, { ...entry, author: 'Other' }]).developer).toBeUndefined();
    const sentinel = path.join(root, 'executed');
    const prompt = 'src/prompts/example/SKILL.md';
    fs.mkdirSync(path.dirname(path.join(root, prompt)), { recursive: true });
    fs.writeFileSync(
      path.join(resource, 'example.server.ts'),
      "import fs from 'node:fs'; fs.writeFileSync('" +
        sentinel +
        "',''); export default definePackageResource(()=>({kind:'skill',path:'" +
        prompt +
        "'}));",
    );
    fs.writeFileSync(path.join(root, prompt), '---\nname: example\ndescription: Test\n---\n');
    expect(catalogMetadata([entry]).skills).toEqual([{ packageName: 'example', name: 'example', description: 'Test' }]);
    fs.writeFileSync(path.join(root, prompt), '---\nname: example\ndescription: <script>\n---\n');
    expect(catalogMetadata([entry]).skills).toBeUndefined();
    expect(fs.existsSync(sentinel)).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('accepts old wire payloads and bounds additive metadata on both projections', () => {
  const old = {
    id: 'example',
    name: 'Example',
    description: '',
    icon: 'box',
    category: 'test',
    publisher: 'Po',
    tier: 'plugin',
    packages: [],
  };
  const validate = (fields: object, valid: boolean) => {
    const layer = { ...old, ...fields };
    expect(
      Schema.decodeUnknownResult(pluginCatalogSchema)({ packageTiers: {}, layers: [layer] })._tag === 'Success',
    ).toBe(valid);
    expect(
      Check(PluginMarketplaceCatalogSchema, { layers: [{ ...layer, installed: false, installable: false }] }),
    ).toBe(valid);
  };
  validate({}, true);
  validate({ developer: 'Example', tools: [], skills: [], requirements: ['Sign in'] }, true);
  validate({ developer: '<script>' }, false);
  validate({ requirements: ['x'.repeat(1025)] }, false);
  validate({ skills: [{ name: 'missing package', description: 'Example' }] }, false);
  const request = { layer: 'example', scope: 'workspace:test', name: 'default', expectedHash: 'workspace' };
  expect(Check(PluginInstallRequestSchema, request)).toBe(true);
  expect(Check(PluginInstallRequestSchema, { ...request, expectedHostHash: 'host' })).toBe(true);
});
