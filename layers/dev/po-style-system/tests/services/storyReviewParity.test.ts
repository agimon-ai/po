import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { resolveStoryReviewContext } from '../../src/services/storyReviewContext';
import { StyleSystemCatalogService } from '../../src/services/styleSystemCatalog';
import { nodeStyleSystemHost } from '../helpers/nodeHost';

const readOnly = { realpath: fs.realpath, readFile: fs.readFile, lstat: fs.lstat, readdir: fs.readdir };

it('tracks workspace package providers for isolated native-ui reviews and host registries for branded reviews', async ({
  onTestFinished,
}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-native-review-'));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  async function write(name: string, content: string) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  const library = 'packages/frontend/native-ui';
  const host = 'products/pubroo/apps/pubroo-native-app';
  const storyPath = library + '/Probe.stories.tsx';
  await write(
    'style-system.config.yaml',
    [
      'root: true',
      'defaults: {type: tailwind}',
      'presets:',
      '  native-ui-package: {bundler: vite-react-native, themeProvider: "@agimonai/native-ui"}',
      '  native-app: {bundler: vite-react-native, unistylesConfig: unistyles.ts}',
    ].join('\n'),
  );
  await write(library + '/style-system.config.yaml', 'extends: native-ui-package');
  await write(library + '/project.json', '{"projectType":"library"}');
  await write(storyPath, "export default {title:'Probe'}; export const Playground={};");
  await write(host + '/style-system.config.yaml', 'extends: native-app');
  await write(host + '/project.json', '{"projectType":"application"}');
  await write(
    host + '/unistyles.ts',
    "import { buildThemeRegistry } from '@example/frontend-native-ui/unistyles/configure';",
  );
  await write(
    library + '/package.json',
    JSON.stringify({
      name: '@example/frontend-native-ui',
      exports: { './unistyles/configure': './dist/unistyles/configure.mjs' },
    }),
  );
  const registry = library + '/dist/unistyles/configure.mjs';
  await write(registry, 'export const buildThemeRegistry = () => ({});');
  const service = new StyleSystemCatalogService(root, readOnly, undefined, { host: nodeStyleSystemHost });
  async function resolve(appPath: string) {
    const result = await resolveStoryReviewContext(
      root,
      readOnly,
      await service.read({ refresh: true }),
      {
        storyPath,
        appPath,
      },
      path,
    );
    if (result.status !== 'ready') throw Error(result.warning);
    return result.context;
  }
  // The preset's legacy package name does not authorize a similarly named workspace package.
  expect((await resolve(library)).themeVerification).toBe('unverified');
  const branded = await resolve(host);
  expect(branded.fileDigests[registry]).toBeDefined();
  expect(branded.platform).toBe('native-rnw');
  await write('packages/provider/package.json', '{"name":"@agimonai/native-ui","main":"./index.mjs"}');
  const provider = 'packages/provider/index.mjs';
  await write(provider, 'export default null;');
  const isolated = await resolve(library);
  expect(isolated.fileDigests[provider]).toBeDefined();
  expect(isolated.themeVerification).toBe('verified');
  await write(provider, 'export default () => null;');
  expect((await resolve(library)).renderContextFingerprint).not.toBe(isolated.renderContextFingerprint);
  expect((await resolve(host)).renderContextFingerprint).toBe(branded.renderContextFingerprint);
});
