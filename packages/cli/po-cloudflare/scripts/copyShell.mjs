// Copies the built po-web shell into dist/assets, the Worker's static-asset directory (wrangler.jsonc `assets`).
// dist/web becomes the site root and dist/pwa is served under /pwa/, as po-web's own server lays them out.
// The composed and web-only packages' web plugins are built into /plugins/ (see buildPlugins.mjs).
// Source maps stay out of the upload. Run after `tsdown` (its clean step empties dist) and after po-web's build.
// With PO_BUNDLE_SIGNING_KEY or PO_BUNDLE_SIGNING_KEY_FILE set, the web shell and its plugins (not /pwa/, which
// po-web's service worker always fetches from the network) are signed and dist/assets/bundle-manifest.json written;
// see signShell.mjs.
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildComposition, writeCompositionManifest } from '../edgeBuild.ts';
import { buildPlugins, PLUGINS_PATH } from './buildPlugins.mjs';
import { revisionFrom, signingKeyFrom, signShell } from './signShell.mjs';

/** selfHost.ts `SELF_HOST_META`. Baked in so the signed index.html, served by the service worker, carries it. */
export const SELF_HOST_META = '<meta name="po-self-host" content="1">';

/** Lays out `web`, the built `plugins` when given, and `pwa` under `out`, marks the shell, and signs it when a key is given. */
export function copyShell({ web, out, signingKey, revision, plugins }) {
  for (const part of ['web', 'pwa'])
    if (!existsSync(join(web, part, part === 'web' ? 'index.html' : 'pwa.js')))
      throw new Error(`po-web is not built: ${join(web, part)} is missing. Build @agimon-ai/po-web first.`);
  rmSync(out, { recursive: true, force: true });
  const filter = (source) => !source.endsWith('.map');
  cpSync(join(web, 'web'), out, { recursive: true, filter });
  if (plugins !== undefined) cpSync(plugins, join(out, PLUGINS_PATH.slice(1)), { recursive: true, filter });
  const index = join(out, 'index.html');
  const html = readFileSync(index, 'utf8');
  if (!html.includes(SELF_HOST_META)) writeFileSync(index, html.replace('</head>', `${SELF_HOST_META}</head>`));
  const signed = signingKey === undefined ? undefined : signShell(out, signingKey, revision);
  cpSync(join(web, 'pwa'), join(out, 'pwa'), { recursive: true, filter });
  return signed;
}

/** Serve the matching personal Worker resources outside the signed shell. */
export function copyWorkerResources(resourceRoot, out) {
  for (const dir of ['po-locales', 'po-resources']) {
    const source = join(resourceRoot, dir);
    if (existsSync(source)) cpSync(source, join(out, dir), { recursive: true });
  }
}

// A parallel extension build can refresh generated files while tsdown bundles the Worker.
// Rebuild once from fresh inputs, never replace the Worker stamp with the shell's snapshot.
export async function matchingComposition(readWorker, readCurrent, rebuild) {
  for (let attempt = 0; ; attempt++) {
    const stamp = readWorker();
    const current = await readCurrent();
    if (stamp === JSON.stringify(current)) return current;
    const previous = JSON.parse(stamp).contentRevisions;
    const names = new Set([...Object.keys(previous), ...Object.keys(current.contentRevisions)]);
    const changed = [...names].filter((name) => previous[name] !== current.contentRevisions[name]);
    const reason = 'Worker composition changed: ' + (changed.join(', ') || 'plugin selection');
    if (attempt > 0) throw new Error(reason + '. Inputs still differ after rebuilding @agimon-ai/po-cloudflare.');
    console.warn(reason + '. Rebuilding the Worker once.');
    await rebuild();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(import.meta.dirname, '..');
  const out = join(root, 'dist/assets');
  const composition = await matchingComposition(
    () => readFileSync(join(root, 'dist/worker-composition.json'), 'utf8'),
    () => buildComposition(process.env.PO_PLUGIN_SELECTION, { personal: process.env.PO_CLOUDFLARE_PERSONAL === '1' }),
    async () => {
      const { build } = await import('tsdown');
      await build({ cwd: root });
    },
  );
  await buildShell({
    out,
    resourceRoot: join(root, 'dist'),
    composition,
    webRoot: resolve(root, '../../clients/po-web'),
    bundleModule: resolve(root, '../po-cli/dist/src/builders/web/bundle.mjs'),
    packageRoots: composition.webPackages.map((name) => realpathSync(join(root, 'node_modules', name))),
  });
}

export async function buildShell({ out, resourceRoot, composition, webRoot, bundleModule, packageRoots }) {
  const signingKey = signingKeyFrom(process.env);
  const plugins = mkdtempSync(join(tmpdir(), 'po-cloudflare-composition-'));
  let signed;
  try {
    const pluginIds = await buildPlugins({
      webRoot,
      bundleModule,
      packageRoots,
      target: plugins,
    });
    console.log(`Built ${pluginIds.length} web plugin(s): ${pluginIds.join(', ')}`);
    signed = copyShell({
      web: resolve(webRoot, 'dist'),
      out,
      signingKey,
      revision: signingKey === undefined ? 0 : revisionFrom(process.env),
      plugins,
    });
    if (resourceRoot) copyWorkerResources(resourceRoot, out);
    writeCompositionManifest(out, composition);
  } finally {
    rmSync(plugins, { recursive: true, force: true });
  }
  console.log(`po-web shell copied to ${out}`);
  if (signed === undefined) {
    console.warn(
      'WARNING: the shell is unsigned (no PO_BUNDLE_SIGNING_KEY or PO_BUNDLE_SIGNING_KEY_FILE). ' +
        'Browsers can sign in and use it, but /pair, /sw.js and the offline bundle stay off.',
    );
  } else {
    const { publicKey, manifest } = signed;
    console.log(`Signed ${manifest.assets.length} shell assets at revision ${manifest.revision}.`);
    console.log(`Bundle public key: ${publicKey}`);
    console.log(`Pair a browser (after signing in): https://<your-worker>/pair#s=${publicKey}&r=${manifest.revision}`);
  }
}
