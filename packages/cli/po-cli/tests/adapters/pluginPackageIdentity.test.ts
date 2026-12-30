import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../../../../..', import.meta.url));
const ENTRY_KINDS = ['poServer', 'poWeb', 'poNative', 'poMcp'] as const;

interface PluginManifest {
  name: string;
  poServer?: { entry?: string };
  poWeb?: { entry?: string };
  poNative?: { entry?: string };
  poMcp?: { entry?: string };
}

/** Every workspace package directory under packages/ and layers/ (two levels deep) with its manifest. */
async function workspacePackages(): Promise<{ directory: string; manifest: PluginManifest }[]> {
  const found: { directory: string; manifest: PluginManifest }[] = [];
  for (const top of ['packages', 'layers']) {
    for (const group of await fs.readdir(path.join(repositoryRoot, top))) {
      const groupDirectory = path.join(repositoryRoot, top, group);
      for (const child of await fs.readdir(groupDirectory).catch(() => [])) {
        const directory = path.join(groupDirectory, child);
        const manifest = await fs
          .readFile(path.join(directory, 'package.json'), 'utf8')
          .then((text) => JSON.parse(text) as PluginManifest)
          .catch(() => undefined);
        if (manifest) found.push({ directory, manifest });
      }
    }
  }
  return found.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
}

/** The `name` a server entry passes to defineEffectServerPlugin, resolving a non-literal by importing it. */
async function serverPluginName(entry: string, source: string): Promise<string | undefined> {
  const call = source.slice(source.indexOf('defineEffectServerPlugin({'));
  const literal = /^\s{2}name:\s*['"]([^'"]+)['"]/m.exec(call);
  if (literal) return literal[1];
  const module = (await import(pathToFileURL(entry).href)) as { default?: { name?: unknown } };
  return typeof module.default?.name === 'string' ? module.default.name : undefined;
}

it('names every server plugin and client plugin after the package that ships it', { timeout: 120_000 }, async () => {
  const mismatches: string[] = [];
  let checked = 0;
  for (const { directory, manifest } of await workspacePackages()) {
    for (const kind of ENTRY_KINDS) {
      const entry = manifest[kind]?.entry;
      if (!entry) continue;
      const file = path.join(directory, entry);
      const source = await fs.readFile(file, 'utf8');
      checked += 1;
      // Client plugins state their owning package explicitly; it must be the package that ships them.
      for (const [, packageName] of source.matchAll(/packageName:\s*['"]([^'"]+)['"]/g))
        if (packageName !== manifest.name) mismatches.push(`${manifest.name} ${kind} packageName ${packageName}`);
      if (kind !== 'poServer' || !source.includes('defineEffectServerPlugin({')) continue;
      // A verified host import refuses a server plugin whose name differs from its package name.
      const name = await serverPluginName(file, source);
      if (name !== manifest.name) mismatches.push(`${manifest.name} poServer name ${String(name)}`);
    }
  }
  expect(checked).toBeGreaterThan(60);
  expect(mismatches).toEqual([]);
});
