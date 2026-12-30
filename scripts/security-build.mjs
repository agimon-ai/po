// node scripts/security-build.mjs (Node 24, after pnpm build). Analysis only, not deployable.
// Unpruned plugin roots include host-only code, so this build omits the Worker deployment gate.
// Runtime-installed plugins and computed imports are not enumerated. Third-party dependencies
// remain external; URL assets and CSS are not processed by the browser shell's Vite pipeline.
import { globSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { edgeInputOptions, workspaceSources } from '../packages/cli/po-cloudflare/edgeBuild.ts';
import {
  COMPOSED_PACKAGES,
  WEB_ONLY_PACKAGES,
} from '../packages/cli/po-cloudflare/src/composition/composedPackages.ts';
import { poHostPlugin } from '../packages/core/po-build/dist/rolldown.mjs';

const require = createRequire(import.meta.url);
const { rolldown } = await import(createRequire(require.resolve('tsdown')).resolve('rolldown'));
const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, '.tmp/security-build');
const node = { cli: 'packages/cli/po-cli/src/bin/cli.ts' };
const browser = { main: 'packages/clients/po-web/src/web/main.tsx' };
const cloudflare = { worker: 'packages/cli/po-cloudflare/src/bin/worker.ts' };
for (const file of globSync('{packages,layers}/*/*/package.json', { cwd: root })) {
  const { name, poServer, poWeb } = JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  const key = 'plugins/' + name.split('/').at(-1);
  const dir = path.dirname(file);
  if (poServer?.entry) {
    node[key] = path.join(dir, poServer.entry);
    if (COMPOSED_PACKAGES.includes(name)) cloudflare[key] = node[key];
  }
  if (poWeb?.client) browser[key] = path.join(dir, 'generated/web.ts');
}

rmSync(output, { recursive: true, force: true });
for (const [target, input] of Object.entries({ node, browser, cloudflare })) {
  const edge = target === 'cloudflare' && edgeInputOptions([...COMPOSED_PACKAGES, ...WEB_ONLY_PACKAGES]);
  const bundle = await rolldown({
    cwd: root,
    input,
    platform: edge ? 'neutral' : target,
    treeshake: false,
    external: /[?&]url$|^(?![./]|@agimon-ai[/]|packages[/]|layers[/]|virtual:)/,
    moduleTypes: { '.css': 'empty' },
    ...edge.inputOptions,
    plugins: edge
      ? edge.plugins.filter((plugin) => plugin.name !== 'po-edge-gate')
      : [target === 'node' && poHostPlugin({ target }), workspaceSources()],
  });
  try {
    await bundle.write({ dir: path.join(output, target), format: 'esm', minify: false, sourcemap: true });
    console.log(target, Object.keys(input).length, 'entries');
  } finally {
    await bundle.close();
  }
}
