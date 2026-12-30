import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { BabelCore, TransformResult, UnistylesBabelPlugin } from './type';

/** The authored source root, package-relative. Unistyles resolves it against Babel's root. */
const SOURCE_ROOT = 'src';
const BABEL_CORE = '@babel/core';
const UNISTYLES_PLUGIN = 'react-native-unistyles/plugin';
/** Both specifiers the Unistyles rewrite reacts to contain this, so a file without it has nothing to rewrite. */
const REACT_NATIVE_MARKER = 'react-native';
const TRANSFORMED_EXTENSIONS: readonly string[] = ['.ts', '.tsx'];

interface LoadedBabel {
  readonly babel: BabelCore;
  readonly plugin: unknown;
}

/**
 * Loads Babel and the Unistyles plugin from the extension package, not from po-build.
 *
 * po-build stays free of both: only a package that ships `.native` files pays
 * for them, and the copy it resolves is the one its own lockfile pinned.
 */
function loadBabel(packageDir: string): LoadedBabel {
  const requireFromPackage = createRequire(path.join(packageDir, 'package.json'));
  try {
    const babel = requireFromPackage(BABEL_CORE) as BabelCore;
    const loaded = requireFromPackage(UNISTYLES_PLUGIN) as unknown;
    const plugin =
      typeof loaded === 'function' ? loaded : (loaded as { default?: unknown } | null | undefined)?.default;
    if (typeof plugin !== 'function') throw new Error(`${UNISTYLES_PLUGIN} does not export a Babel plugin`);
    return { babel, plugin };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[po-build] The native build needs ${BABEL_CORE} and react-native-unistyles, resolved from ${packageDir}. ` +
        `Add both to that package's devDependencies. ${reason}`,
    );
  }
}

/** The file a module id names, or undefined for a virtual module. */
function fileOf(id: string): string | undefined {
  if (id.startsWith('\0')) return undefined;
  const queryAt = id.indexOf('?');
  return queryAt < 0 ? id : id.slice(0, queryAt);
}

/** Whether a file is authored TypeScript under the package's own `src`. */
function isAuthoredSource(file: string, sourceDir: string): boolean {
  if (file.endsWith('.d.ts') || !TRANSFORMED_EXTENSIONS.includes(path.extname(file))) return false;
  const relative = path.relative(sourceDir, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Runs the Unistyles Babel rewrite over a package's native source before rolldown bundles it.
 *
 * Unistyles finds `StyleSheet.create` and swaps React Native components for its
 * own at build time, which is what lets a theme change restyle without a React
 * render. Metro would run this for an app; a composition is bundled by
 * rolldown instead, so the rewrite runs here, in the transform hook, while the
 * source is still ESM.
 *
 * Only `.ts` and `.tsx` files under `<packageDir>/src` are touched. The TypeScript and JSX
 * syntax is parsed and printed back unchanged, and rolldown strips it after.
 */
export function unistylesBabel(packageDir: string): UnistylesBabelPlugin {
  // Real paths on both sides: rolldown hands the transform resolved ids, and
  // Unistyles matches the filename against `<root>/src` as a plain substring.
  let canonicalRoot: Promise<string> | undefined;
  let loaded: LoadedBabel | undefined;

  return {
    name: 'po-unistyles-babel',
    async transform(code: string, id: string): Promise<TransformResult | undefined> {
      const file = fileOf(id);
      if (file === undefined || !code.includes(REACT_NATIVE_MARKER)) return undefined;
      const root = await (canonicalRoot ??= fs.realpath(packageDir));
      if (!isAuthoredSource(file, path.join(root, SOURCE_ROOT))) return undefined;

      loaded ??= loadBabel(root);
      const result = await loaded.babel.transformAsync(code, {
        filename: file,
        cwd: root,
        root,
        babelrc: false,
        configFile: false,
        sourceMaps: true,
        parserOpts: { plugins: ['typescript', 'jsx'] },
        plugins: [[loaded.plugin, { root: SOURCE_ROOT }]],
      });
      if (typeof result?.code !== 'string') return undefined;
      return { code: result.code, map: result.map ?? null };
    },
  };
}
