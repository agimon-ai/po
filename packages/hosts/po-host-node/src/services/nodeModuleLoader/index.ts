import { realpathSync, statSync } from 'node:fs';
import Module, { builtinModules, createRequire, isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { PoModuleLoaderService } from '@agimon-ai/po-contract';

// Bun lacks Module.findPackageJSON. Resolve only package imports and stay inside the resolved package.
function dependencyManifest(specifier: string, parent: URL): string | undefined {
  const name = specifier.match(/^(@[\w.-]+\/[\w-][\w.-]*|[\w-][\w.-]*)(?:\/|$)/u)?.[1];
  if (!name || isBuiltin(specifier)) return undefined;
  const loader = createRequire(parent);
  const entry = realpathSync(loader.resolve(specifier));
  for (const directory of loader.resolve.paths(name) ?? []) {
    const manifest = join(directory, name, 'package.json');
    if (!statSync(manifest, { throwIfNoEntry: false })?.isFile()) continue;
    const root = realpathSync(join(directory, name));
    if (entry.startsWith(root + sep)) return manifest;
  }
  return undefined;
}

export type AdmitModule = (canonicalPath: string) => boolean;

export function localModule(url: URL, admit?: AdmitModule): URL {
  if (url.protocol !== 'file:' || url.host) throw new Error('Expected a local file URL');
  const path = realpathSync(fileURLToPath(url));
  if (admit && !admit(path)) throw new Error('Module not admitted by host');
  const canonical = pathToFileURL(path);
  canonical.search = url.search;
  canonical.hash = url.hash;
  return canonical;
}

export function nodeModuleLoader(admit?: AdmitModule): PoModuleLoaderService {
  function resolve(specifier: string, parent: URL) {
    const path = createRequire(parent).resolve(specifier);
    if (isBuiltin(path)) return path;
    if (!isAbsolute(path)) throw new Error('Expected a resolved module path');
    return fileURLToPath(localModule(pathToFileURL(path), admit));
  }
  return {
    builtinModules,
    findPackageJSON(specifier, parent) {
      const manifest =
        typeof Module.findPackageJSON === 'function'
          ? Module.findPackageJSON(specifier, parent)
          : dependencyManifest(specifier, parent);
      if (manifest !== undefined && admit) localModule(pathToFileURL(manifest), admit);
      return manifest;
    },
    isBuiltin,
    resolve,
    createRequire(parent) {
      const load = createRequire(parent);
      return (specifier, decode, options) => {
        const path = resolve(specifier, parent);
        if (isBuiltin(path)) throw new Error('Expected a local module');
        if (options?.fresh) {
          const dir = dirname(path);
          const directory = dir.endsWith(sep) ? dir : `${dir}${sep}`;
          for (const key of Object.keys(load.cache)) {
            if (!key.startsWith(directory)) continue;
            if (admit) {
              let canonicalKey: string;
              try {
                canonicalKey = realpathSync(key);
              } catch {
                continue;
              }
              if (!admit(canonicalKey)) continue;
            }
            delete load.cache[key];
          }
        }
        return decode(load(path));
      };
    },
    async importLocal(url, decode) {
      return decode(await import(localModule(url, admit).href));
    },
  };
}
