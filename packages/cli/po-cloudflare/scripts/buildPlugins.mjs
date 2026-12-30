// Builds the web plugins of the composed packages (those whose package.json declares `poWeb`) with the bundler
// `po sync` uses, plus one static composition file, so the self-hosted shell mounts them as a local hub's would.
// copyShell.mjs lays the result out under dist/assets/plugins/ before signing, so a signed shell covers it too.
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { mountAssetPaths, mountStylePaths } from '@agimon-ai/po-contract/webCompositions';
import { aggregateLocale } from '@agimon-ai/po-core/locale';

/** Where the plugin files sit in the Worker's assets. po-web's self-host runtime reads the composition there. */
export const PLUGINS_PATH = '/plugins';
export const COMPOSITIONS_FILE = 'compositions.json';

/**
 * One composition per mount scope, shaped like a hub's. Every scope names every slot, as a local host does for
 * globally installed packages; each plugin's own `scopes` then picks where it starts.
 */
export function staticCompositions(build, channels, manifests = new Map()) {
  const slots = build.plugins.map((plugin) => plugin.slot);
  const slotOwnership = Object.fromEntries(
    build.plugins.flatMap((plugin) => {
      const manifest = manifests.get(plugin.packageDir);
      return manifest?.name
        ? [
            [
              plugin.slot,
              {
                packageName: manifest.name,
                assetPaths: mountAssetPaths(build, [plugin.slot]),
                stylePaths: mountStylePaths(build, [plugin.slot]),
                channels: manifest.poWeb?.channels ?? [],
              },
            ],
          ]
        : [];
    }),
  );
  // File names are content-hashed; ownership also affects which contributions a page mounts.
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        build.plugins.map(({ slot, entry, files, css }) => [slot, entry, files, css]),
        build.pluginStyles,
        ...(Object.keys(slotOwnership).length > 0 ? [slotOwnership] : []),
      ]),
    )
    .digest('hex');
  const composition = (scope) => ({
    id,
    scope,
    revision: 1,
    manifestUrl: `${PLUGINS_PATH}/${COMPOSITIONS_FILE}`,
    rawAssetBaseUrl: PLUGINS_PATH,
    verifiedAssetBaseUrl: PLUGINS_PATH,
    pluginEntries: build.plugins.map((plugin) => [plugin.slot, `/${plugin.entry}`]),
    assetPaths: mountAssetPaths(build, slots),
    stylePaths: mountStylePaths(build, slots),
    channels: [...channels],
    plugins: slots,
    ...(Object.keys(slotOwnership).length > 0 ? { slotOwnership } : {}),
  });
  return { host: composition('host'), workspace: composition('workspace'), session: composition('session') };
}

/** Builds the plugins of `packageRoots` into `target` and writes the composition beside them. Returns the plugin ids. */
export async function buildPlugins({ webRoot, bundleModule, packageRoots, target }) {
  const { bundleCockpitWeb } = await import(
    bundleModule ? pathToFileURL(bundleModule).href : '@agimon-ai/po-cli/webBuilder'
  );
  const work = mkdtempSync(join(tmpdir(), 'po-cloudflare-plugins-'));
  try {
    const build = await bundleCockpitWeb({
      hostRoot: webRoot,
      pluginRoots: packageRoots,
      outDir: work,
      onNotice: (message) => console.log(message),
    });
    cpSync(build.pluginsDir, target, { recursive: true, filter: (source) => !source.endsWith('.map') });
    // Vite's build manifest names local paths, and the placeholder page would shadow the shell's SPA fallback.
    for (const file of ['manifest.json', 'index.html']) rmSync(join(target, file), { force: true });
    const manifests = new Map(
      packageRoots.map((root) => [root, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))]),
    );
    const channels = new Set([...manifests.values()].flatMap((manifest) => manifest.poWeb?.channels ?? []));
    const compositions = staticCompositions(build, channels, manifests);
    const localePacks = Object.fromEntries(
      [...manifests.values()].flatMap(({ name, poLocale }) => (poLocale === undefined ? [] : [[name, poLocale]])),
    );
    // The prebuilt shell includes these packages even when they do not contribute plugin slots.
    const resolveShellPackage = createRequire(join(webRoot, 'package.json')).resolve;
    const catalogRoots = new Map(manifests);
    for (const name of [
      '@agimon-ai/po-core',
      '@agimon-ai/po-identity',
      '@agimon-ai/po-web-components',
      '@agimon-ai/po-web-dashboard',
    ]) {
      const file = resolveShellPackage(`${name}/package.json`);
      catalogRoots.set(dirname(file), JSON.parse(readFileSync(file, 'utf8')));
    }
    catalogRoots.set(webRoot, JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')));
    const readCatalog = (root, tag) => {
      try {
        return readFileSync(join(root, 'locales', `${tag}.json`), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }
    };
    const tags = [...new Set(Object.values(localePacks))];
    // Validate conflicts before publication. Keep ownership so activation can subtract disabled packages.
    for (const tag of tags) await aggregateLocale([...catalogRoots.keys()], tag, readCatalog);
    const packageLocales = Object.fromEntries(
      [...catalogRoots].flatMap(([root, { name }]) => {
        const catalogs = Object.fromEntries(
          tags.flatMap((tag) => {
            const text = readCatalog(root, tag);
            return text === undefined ? [] : [[tag, JSON.parse(text)]];
          }),
        );
        return Object.keys(catalogs).length === 0 ? [] : [[name, catalogs]];
      }),
    );
    writeFileSync(join(target, COMPOSITIONS_FILE), JSON.stringify({ ...compositions, localePacks, packageLocales }));
    return build.pluginIds;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
