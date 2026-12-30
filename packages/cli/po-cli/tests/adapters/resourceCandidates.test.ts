import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ExtensionComposition } from '../../src/builders/cli/extensionAssembler';
import { serverPackageBundle, serverPackageCandidates } from '../../src/builders/server';
import { mcpPluginCandidates } from '../../src/builders/server/mcpBundle';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-candidates-')));
  roots.push(root);
  return root;
}

/** A package with a Pi entry and the given manifest blocks, built files included. */
function installedPackage(root: string, directoryName: string, manifest: Record<string, unknown>) {
  const directory = path.join(root, directoryName);
  fs.mkdirSync(path.join(directory, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
  const entry = path.join(directory, 'dist', 'pi.mjs');
  fs.writeFileSync(entry, 'export default () => undefined;');
  fs.writeFileSync(path.join(directory, 'dist', 'server.mjs'), 'export default { apply() {} };');
  fs.writeFileSync(path.join(directory, 'dist', 'mcp.mjs'), 'export default {};');
  return { directory, entry };
}

function serverManifest(name: string, extra: Record<string, unknown> = {}) {
  return { name, poServer: { entry: './src/server.ts', dist: './dist/server.mjs', scopes: ['session'] }, ...extra };
}

function mcpManifest(name: string) {
  return { name, poMcp: { entry: './src/plugin.mcp.ts', dist: './dist/mcp.mjs', scopes: ['session'] } };
}

function composition(preset: string | undefined, entries: string[], layer?: string): ExtensionComposition {
  return {
    ...(preset === undefined ? {} : { preset: { name: preset } }),
    layers: [],
    selections:
      layer === undefined
        ? []
        : entries.map((entry, index) => ({
            layer,
            layerIndex: 0,
            entryKind: 'package' as const,
            entryIndex: index,
            manifestIndex: 0,
            selector: entry,
            baseDirectory: path.dirname(entry),
            optional: false,
            outcome: 'resolved' as const,
            path: entry,
          })),
    packageEntries: entries,
    fingerprint: 'b'.repeat(64),
  };
}

/** Replaces a package's built entry with a symlink that leaves the package. */
function escapeBuiltEntry(root: string, directory: string, file: string): void {
  const outside = path.join(root, 'outside.mjs');
  fs.writeFileSync(outside, 'export default {};');
  fs.rmSync(path.join(directory, 'dist', file));
  fs.symlinkSync(outside, path.join(directory, 'dist', file));
}

describe('serverPackageCandidates', () => {
  it('returns the absolute built entry and merges owners across compositions', async () => {
    const root = temporaryRoot();
    const pkg = installedPackage(root, 'team', serverManifest('@test/team'));

    const candidates = await serverPackageCandidates([
      composition('coding', [pkg.entry], 'team'),
      composition('review', [pkg.entry]),
      composition('coding', [pkg.entry], 'team'),
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.declaration.packageName).toBe('@test/team');
    expect(candidates[0]?.module).toBe(path.join(pkg.directory, 'dist', 'server.mjs'));
    expect(path.isAbsolute(candidates[0]!.module)).toBe(true);
    expect(candidates[0]?.owners).toEqual([
      { preset: 'coding', layer: 'team' },
      { preset: 'review', layer: 'default' },
    ]);
  });

  it('recovers a fixed host entry replaced during discovery', async () => {
    const root = temporaryRoot();
    const pkg = installedPackage(root, 'config', serverManifest('@agimon-ai/po-config'));
    const entry = path.join(pkg.directory, 'dist', 'server.mjs');
    fs.rmSync(entry);
    const files = createNodePlatform().env(root);
    const canonical = files.canonicalPath.bind(files);
    vi.spyOn(files, 'canonicalPath').mockImplementation(async (file, context) => {
      const result = await canonical(file, context);
      if (file === entry && !result.ok) fs.writeFileSync(entry, 'export default {};');
      return result;
    });
    const skipped = vi.fn();
    const bundle = await serverPackageBundle([composition('coding', [pkg.entry])], skipped, files);
    expect(bundle.candidates.map((candidate) => candidate.module)).toEqual([entry]);
    expect(skipped).not.toHaveBeenCalled();
  });

  it('skips packages that declare no server plugin', async () => {
    const root = temporaryRoot();
    const plain = installedPackage(root, 'plain', { name: '@test/plain' });
    const server = installedPackage(root, 'server', serverManifest('@test/server'));

    const candidates = await serverPackageCandidates([composition('coding', [plain.entry, server.entry])]);

    expect(candidates.map((candidate) => candidate.declaration.packageName)).toEqual(['@test/server']);
  });

  it('refuses a built entry that resolves outside its package', async () => {
    const root = temporaryRoot();
    const pkg = installedPackage(root, 'team', serverManifest('@test/team'));
    escapeBuiltEntry(root, pkg.directory, 'server.mjs');

    await expect(serverPackageCandidates([composition('coding', [pkg.entry])])).rejects.toThrow(
      'Server entry escapes package: @test/team',
    );
  });

  it('skips an unbuilt package with a notice when the caller takes notices, and throws otherwise', async () => {
    const root = temporaryRoot();
    const unbuilt = installedPackage(root, 'unbuilt', serverManifest('@test/unbuilt'));
    const built = installedPackage(root, 'built', serverManifest('@test/built'));
    fs.rmSync(path.join(unbuilt.directory, 'dist', 'server.mjs'));
    const notices: string[] = [];

    const candidates = await serverPackageCandidates([composition('coding', [unbuilt.entry, built.entry])], (message) =>
      notices.push(message),
    );

    expect(candidates.map((candidate) => candidate.declaration.packageName)).toEqual(['@test/built']);
    expect(notices).toEqual([expect.stringContaining("Server package '@test/unbuilt' was skipped")]);
    await expect(serverPackageCandidates([composition('coding', [unbuilt.entry])])).rejects.toThrow(/ENOENT/);
  });

  it.each([
    ['@agimon-ai/po-config', true],
    ['@test/custom', false],
  ])('only treats an unbuilt required package as fatal when it is fixed: %s', async (name, fatal) => {
    const root = temporaryRoot();
    const manifest = serverManifest(name);
    const pkg = installedPackage(root, 'unbuilt', { ...manifest, poServer: { ...manifest.poServer, required: true } });
    fs.rmSync(path.join(pkg.directory, 'dist', 'server.mjs'));
    const notices: string[] = [];
    const selected = composition('coding', [pkg.entry], 'tools');
    const bundle = serverPackageBundle([selected, selected], (message) => notices.push(message));

    if (fatal) {
      await expect(bundle).rejects.toThrow(/ENOENT/u);
      expect(notices).toEqual([]);
    } else {
      await expect(bundle).resolves.toMatchObject({
        candidates: [],
        inventory: { unresolved: [{ name, owners: [{ preset: 'coding', layer: 'tools' }] }] },
      });
      expect(notices).toEqual([expect.stringContaining(name)]);
    }
  });

  it('refuses one package name claimed by two directories', async () => {
    const root = temporaryRoot();
    const first = installedPackage(root, 'first', serverManifest('@test/same'));
    const second = installedPackage(root, 'second', serverManifest('@test/same'));

    await expect(serverPackageCandidates([composition('coding', [first.entry, second.entry])])).rejects.toThrow(
      'Ambiguous server bundle package: @test/same',
    );
  });

  it('requires every composition to name its preset', async () => {
    await expect(serverPackageCandidates([composition(undefined, [])])).rejects.toThrow(
      'A server bundle composition needs its preset',
    );
  });
});

describe('mcpPluginCandidates', () => {
  it('returns the absolute built entry and merges owners across compositions', async () => {
    const root = temporaryRoot();
    const plain = installedPackage(root, 'plain', { name: '@test/plain' });
    const pkg = installedPackage(root, 'plugin', mcpManifest('@test/plugin'));

    const candidates = await mcpPluginCandidates([
      composition('coding', [plain.entry, pkg.entry], 'tools'),
      composition('review', [pkg.entry]),
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.declaration).toMatchObject({ packageName: '@test/plugin', dist: './dist/mcp.mjs' });
    expect(candidates[0]?.module).toBe(path.join(pkg.directory, 'dist', 'mcp.mjs'));
    expect(candidates[0]?.owners).toEqual([
      { preset: 'coding', layer: 'tools' },
      { preset: 'review', layer: 'default' },
    ]);
  });

  it('refuses a built entry that resolves outside its package', async () => {
    const root = temporaryRoot();
    const pkg = installedPackage(root, 'plugin', mcpManifest('@test/plugin'));
    escapeBuiltEntry(root, pkg.directory, 'mcp.mjs');

    await expect(mcpPluginCandidates([composition('coding', [pkg.entry])])).rejects.toThrow(
      'MCP entry escapes package: @test/plugin',
    );
  });

  it('refuses one package name claimed by two directories', async () => {
    const root = temporaryRoot();
    const first = installedPackage(root, 'first', mcpManifest('@test/same'));
    const second = installedPackage(root, 'second', mcpManifest('@test/same'));

    await expect(mcpPluginCandidates([composition('coding', [first.entry, second.entry])])).rejects.toThrow(
      'Ambiguous MCP bundle package: @test/same',
    );
  });

  it('requires every composition to name its preset', async () => {
    await expect(mcpPluginCandidates([composition(undefined, [])])).rejects.toThrow(
      'An MCP bundle composition needs its preset',
    );
  });
});

describe('mcpPluginCandidates manifest validation', () => {
  const session = { entry: './src/plugin.mcp.ts', dist: './dist/mcp.mjs', scopes: ['session'] };

  it.each([
    ['a non-object poMcp block', { name: '@test/plugin', poMcp: ['session'] }, 'must be an object'],
    ['a null poMcp block', { name: '@test/plugin', poMcp: null }, 'must be an object'],
    ['a missing scopes list', { name: '@test/plugin', poMcp: { ...session, scopes: undefined } }, 'scopes'],
    ['a non-session scope', { name: '@test/plugin', poMcp: { ...session, scopes: ['repository'] } }, 'scopes'],
    ['a second scope', { name: '@test/plugin', poMcp: { ...session, scopes: ['session', 'session'] } }, 'scopes'],
    ['a missing package name', { poMcp: session }, 'has no name'],
    ['an empty package name', { name: '', poMcp: session }, 'has no name'],
    ['a non-string dist', { name: '@test/plugin', poMcp: { ...session, dist: 1 } }, 'poMcp dist in'],
    ['a bare dist path', { name: '@test/plugin', poMcp: { ...session, dist: 'dist/mcp.mjs' } }, 'poMcp dist in'],
    ['a dist path with ..', { name: '@test/plugin', poMcp: { ...session, dist: './../mcp.mjs' } }, 'poMcp dist in'],
    ['an entry outside ./', { name: '@test/plugin', poMcp: { ...session, entry: '/src/plugin.ts' } }, 'poMcp entry in'],
    ['a null ui block', { name: '@test/plugin', poMcp: { ...session, ui: null } }, 'Invalid MCP widget manifest'],
    [
      'ui widgets that are not a list',
      { name: '@test/plugin', poMcp: { ...session, ui: { dist: './dist/ui.mjs', widgets: '@test/plugin/a' } } },
      'Invalid MCP widget manifest',
    ],
    [
      'a non-string widget',
      { name: '@test/plugin', poMcp: { ...session, ui: { dist: './dist/ui.mjs', widgets: [1] } } },
      'Invalid MCP widget manifest',
    ],
    [
      "a widget outside the package's namespace",
      { name: '@test/plugin', poMcp: { ...session, ui: { dist: './dist/ui.mjs', widgets: ['@other/a'] } } },
      'Invalid MCP widget manifest',
    ],
    [
      'a duplicated widget',
      {
        name: '@test/plugin',
        poMcp: { ...session, ui: { dist: './dist/ui.mjs', widgets: ['@test/plugin/a', '@test/plugin/a'] } },
      },
      'Invalid MCP widget manifest',
    ],
    [
      'a ui dist outside ./',
      { name: '@test/plugin', poMcp: { ...session, ui: { dist: 'ui.mjs', widgets: ['@test/plugin/a'] } } },
      'poMcp ui.dist in',
    ],
  ])('refuses %s', async (_label, manifest, message) => {
    const root = temporaryRoot();
    const pkg = installedPackage(root, 'plugin', manifest);
    await expect(mcpPluginCandidates([composition('coding', [pkg.entry])])).rejects.toThrow(message);
  });

  it('keeps a valid widget declaration and records each owner once', async () => {
    const root = temporaryRoot();
    const pkg = installedPackage(root, 'plugin', {
      name: '@test/plugin',
      poMcp: { ...session, ui: { dist: './dist/ui.mjs', widgets: ['@test/plugin/read'] } },
    });

    const candidates = await mcpPluginCandidates([
      composition('coding', [pkg.entry], 'tools'),
      composition('coding', [pkg.entry], 'tools'),
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.declaration.ui).toEqual({ dist: './dist/ui.mjs', widgets: ['@test/plugin/read'] });
    expect(candidates[0]?.owners).toEqual([{ preset: 'coding', layer: 'tools' }]);
  });

  // Needs a temporary directory with no package manifest anywhere above it.
  it.skipIf(ancestorDeclaresPackage(fs.realpathSync(os.tmpdir())))(
    'refuses an activated entry that no package manifest owns',
    async () => {
      const root = temporaryRoot();
      const entry = path.join(root, 'loose.mjs');
      fs.writeFileSync(entry, 'export default () => undefined;');
      await expect(mcpPluginCandidates([composition('coding', [entry])])).rejects.toThrow(
        `No package manifest owns ${entry}`,
      );
    },
  );
});

function ancestorDeclaresPackage(start: string): boolean {
  for (let directory = start; ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, 'package.json'))) return true;
    if (path.dirname(directory) === directory) return false;
  }
}
