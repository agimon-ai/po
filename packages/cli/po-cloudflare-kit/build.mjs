import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'tsdown';

import { commonDigest } from './commonContentDigest.mjs';
import {
  buildComposition,
  edgeInputOptions,
  verifyCompositionManifest,
} from './dist/packages/cli/po-cloudflare/edgeBuild.mjs';
import { buildShell } from './dist/packages/cli/po-cloudflare/scripts/copyShell.mjs';
import { checkVersions } from './versions.mjs';
/**
 * The shared sign-in engine bundles CommonJS SAML dependencies that `require` Node builtins. workerd has the ESM
 * builtins but no ambient require, so each literal builtin require becomes an import (as po-cloudflare's edge build
 * does).
 */
const builtinRequires = {
  name: 'po-cloud-builtin-requires',
  renderChunk(code) {
    const imports = new Map();
    const rewritten = code.replace(/__require\("(?:node:)?([a-z_/]+)"\)/g, (match, name) => {
      if (!builtinModules.includes(name)) return match;
      const local = imports.get(name) ?? `__poCloudBuiltin${imports.size}`;
      imports.set(name, local);
      return local;
    });
    if (!imports.size) return undefined;
    const header = [...imports].map(([name, local]) => `import * as ${local} from "node:${name}";`).join('\n');
    return { code: `${header}\n${rewritten}`, map: null };
  },
};

export async function buildCloudflare({
  root,
  stage,
  config: staging,
  entries,
  browserEntries,
  publicAssets = {},
  plugins = [],
}) {
  root = path.resolve(root);
  plugins = plugins.map((dir) => fs.realpathSync(path.resolve(root, dir)));
  const installedRoots = checkVersions(root, plugins);
  // Rolldown treats nested packages under node_modules as one dependency, losing
  // their individual sideEffects declarations. Build from a disposable source tree.
  const source = path.join(import.meta.dirname, 'dist');
  using scratch = source.split(path.sep).includes('node_modules')
    ? fs.mkdtempDisposableSync(path.join(root, '.po-cloudflare-'))
    : undefined;
  if (scratch) fs.cpSync(source, scratch.path, { recursive: true });
  const options = { sourceRoot: scratch?.path ?? source, plugins, installedRoots };
  const composition = await buildComposition(process.env.PO_PLUGIN_SELECTION, options);
  const localeAssets = new Map();
  const edge = edgeInputOptions(composition.webPackages, localeAssets, options);
  await build({
    cwd: root,
    config: false,
    entry: entries,
    outDir: 'dist',
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    dts: false,
    clean: true,
    deps: { alwaysBundle: [/.*/] },
    // Wrangler minifies the upload, so JSDoc never ships; dropping it here keeps the size budgets on real code.
    outputOptions: { entryFileNames: '[name].js', comments: { jsdoc: false } },
    // Keep imported constants shared: inlining repeats the public suffix trie in each lookup.
    inputOptions: { ...edge.inputOptions, optimization: { inlineConst: false } },
    plugins: [...edge.plugins, builtinRequires],
  });
  const copiedAssets = path.join(root, 'dist/assets');

  const roots = new Map(installedRoots);
  for (const dir of plugins) roots.set(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name, dir);
  await buildShell({
    out: copiedAssets,
    composition,
    webRoot: roots.get('@agimon-ai/po-web'),
    packageRoots: composition.webPackages.map((name) => roots.get(name)),
  });
  const compositionDigest = verifyCompositionManifest(
    copiedAssets,
    await buildComposition(process.env.PO_PLUGIN_SELECTION, options),
  );
  // Local workerd uses the combined assets binding. The deployed Objects Worker needs only locale files.
  for (const directory of [copiedAssets, path.join(root, 'dist/object-assets')]) {
    const target = path.join(directory, 'po-locales');
    fs.mkdirSync(target, { recursive: true });
    for (const [file, body] of localeAssets) fs.writeFileSync(path.join(target, file), body);
  }

  for (const [name, file] of Object.entries(publicAssets)) {
    const target = path.resolve(copiedAssets, name);
    if (!target.startsWith(copiedAssets + path.sep)) throw new Error('Invalid public asset path: ' + name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
  }
  if (browserEntries)
    await build({
      cwd: root,
      config: false,
      entry: browserEntries,
      outDir: 'dist/assets',
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      deps: { alwaysBundle: [/.*/] },
      dts: false,
      clean: false,
      outputOptions: { entryFileNames: '[name].js' },
    });

  const dockerfilePath = fileURLToPath(import.meta.resolve('@agimon-ai/po-cloudflare-kit/container/Dockerfile'));
  const { routes, assets: webApp, ...objects } = staging;
  const absolute = (file) => path.resolve(root, file);
  const resolveContainerDockerfile = (file) =>
    file === '@agimon-ai/po-cloudflare-kit/container/Dockerfile' ? dockerfilePath : absolute(file);
  const spreadsheets = `${staging.name}-spreadsheets`;
  const pinnedContainerImage = process.env.PO_SESSION_CONTAINER_IMAGE_REF?.trim();
  if (pinnedContainerImage && !/@sha256:[a-f0-9]{64}$/u.test(pinnedContainerImage)) {
    throw new Error(`PO_SESSION_CONTAINER_IMAGE_REF must be pinned by @sha256 digest: ${pinnedContainerImage}`);
  }
  const deployConfigs = {
    spreadsheets: {
      name: spreadsheets,
      account_id: staging.account_id,
      main: absolute('dist/spreadsheets.js'),
      minify: staging.minify,
      compatibility_date: staging.compatibility_date,
      compatibility_flags: staging.compatibility_flags,
      workers_dev: false,
      observability: staging.observability,
      durable_objects: { bindings: [{ name: 'PO_SPREADSHEETS', class_name: 'SpreadsheetEngineObject' }] },
      // Workbooks live in memory only; SQLite is just the class's required storage backend.
      migrations: [{ tag: 'v1', new_sqlite_classes: ['SpreadsheetEngineObject'] }],
    },
    objects: {
      ...objects,
      main: absolute('dist/objects.js'),
      assets: { directory: absolute('dist/object-assets'), binding: 'ASSETS', run_worker_first: true },
      durable_objects: {
        bindings: [
          ...objects.durable_objects.bindings,
          { name: 'PO_SPREADSHEETS', class_name: 'SpreadsheetEngineObject', script_name: spreadsheets },
        ],
      },
      containers: objects.containers?.map((container) => ({
        ...container,
        images: Object.fromEntries(
          Object.entries(container.images ?? {}).map(([name, image]) => [
            name,
            pinnedContainerImage
              ? { image: pinnedContainerImage }
              : { ...image, dockerfile: resolveContainerDockerfile(image.dockerfile) },
          ]),
        ),
      })),
    },
    gateway: {
      name: `${staging.name}-gateway`,
      account_id: staging.account_id,
      keep_vars: staging.keep_vars,
      main: absolute('dist/gateway.js'),
      minify: staging.minify,
      compatibility_date: staging.compatibility_date,
      compatibility_flags: staging.compatibility_flags,
      vars: staging.vars,
      routes,
      observability: staging.observability,
      assets: { ...webApp, directory: absolute('dist/assets') },
      r2_buckets: staging.r2_buckets,
      durable_objects: {
        bindings: staging.durable_objects.bindings.map((binding) => ({ script_name: staging.name, ...binding })),
      },
    },
  };
  for (const [name, config] of Object.entries(deployConfigs))
    fs.writeFileSync(path.join(root, `dist/wrangler.${name}.json`), `${JSON.stringify(config, null, 2)}\n`);

  const distRoot = path.join(root, 'dist');

  const containerIdentity = pinnedContainerImage
    ? { kind: 'oci-digest', image: pinnedContainerImage }
    : {
        kind: 'dockerfile',
        sha256: createHash('sha256').update(fs.readFileSync(dockerfilePath)).digest('hex'),
      };
  const commonContentDigest = commonDigest(distRoot, compositionDigest, containerIdentity);
  const normalizedConfigs = Object.fromEntries(
    Object.entries(deployConfigs).map(([name, config]) => [
      name,
      JSON.parse(JSON.stringify(config).replaceAll(JSON.stringify(root).slice(1, -1), '<cloud-root>')),
    ]),
  );
  const deployInputDigest = createHash('sha256')
    .update(commonContentDigest)
    .update('\0')
    .update(JSON.stringify(normalizedConfigs))
    .digest('hex');
  fs.writeFileSync(
    path.join(distRoot, 'deploy-manifest.json'),
    `${JSON.stringify(
      {
        version: 1,
        stage,
        accountId: staging.account_id,
        workers: {
          spreadsheets: deployConfigs.spreadsheets.name,
          objects: deployConfigs.objects.name,
          gateway: deployConfigs.gateway.name,
        },
        container: containerIdentity,
        compositionDigest,
        commonContentDigest,
        deployInputDigest,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `Built Po Cloud Workers for ${stage} (common=${commonContentDigest.slice(0, 12)}, deploy=${deployInputDigest.slice(0, 12)}).`,
  );
}
