// pnpm makes one copy of a package per distinct peer set. Two copies of po-agent or po-persist split their document
// tokens, Effect services and error classes between the edge composition and the po-core code it runs.
import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';

const installed = (packageDirectory: string, name: string): string =>
  fs.realpathSync(path.join(packageDirectory, `node_modules/${name}`));

// OAuth loader registration is module-local, so the provider owner must use the same pi-ai.
it('shares one pi-ai instance with po-core', () => {
  const cloudflare = path.resolve(import.meta.dirname, '..');
  const core = path.resolve(cloudflare, '../../core/po-core');
  expect(installed(cloudflare, '@earendil-works/pi-ai')).toBe(installed(core, '@earendil-works/pi-ai'));
});

it.each(['@agimon-ai/po-agent', '@agimon-ai/po-persist'])('shares one %s instance with po-core', (name) => {
  const cloudflare = path.resolve(import.meta.dirname, '..');
  expect(installed(cloudflare, name)).toBe(installed(path.resolve(cloudflare, '../../core/po-core'), name));
});

it('composes foundations, defaults, supported modes and admitted portable server layers', () => {
  const packagesRoot = path.resolve(import.meta.dirname, '../../..');
  const expected = fs.globSync('{foundations,default,modes}/*/package.json', { cwd: packagesRoot }).flatMap((file) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(packagesRoot, file), 'utf8')) as {
      name: string;
      poServer?: unknown;
    };
    // Cloud uses federation instead of the remote gateway and does not load host-side lint plugins.
    return manifest.poServer === undefined ||
      [
        '@agimon-ai/po-computer-use',
        '@agimon-ai/po-lint',
        '@agimon-ai/po-pi-extension',
        '@agimon-ai/po-registry', // Local host registry storage.
        '@agimon-ai/po-remote',
      ].includes(manifest.name)
      ? []
      : [manifest.name];
  });
  expect([...COMPOSED_PACKAGES].sort()).toEqual(
    [
      ...expected,
      '@agimon-ai/po-model-guidance',
      '@agimon-ai/po-user-feedback',
      '@agimon-ai/po-image-gen',
      '@agimon-ai/po-style-system',
      '@agimon-ai/po-task',
      '@agimon-ai/po-routine',
      '@agimon-ai/po-team',
      '@agimon-ai/po-browse',
      '@agimon-ai/po-workflow',
      '@agimon-ai/po-calendar',
      '@agimon-ai/po-web-search',
      // Its WASM engine runs in its own Worker; sessions reach it through PO_SPREADSHEETS.
      '@agimon-ai/po-spreadsheet',
      '@agimon-ai/po-lang-vi',
      '@agimon-ai/po-lang-zh',
    ].sort(),
  );
});

it('never composes the Node-only remote access gateway', () => {
  expect(COMPOSED_PACKAGES).not.toContain('@agimon-ai/po-remote');
});

it('never composes or depends on the Node-only Pi extension host', () => {
  const name = '@agimon-ai/po-pi-extension';
  expect(COMPOSED_PACKAGES).not.toContain(name);
  const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')) as Record<
    string,
    Record<string, string> | undefined
  >;
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])
    expect(manifest[section]?.[name], section).toBeUndefined();
});

it('declares every composed package as a direct workspace dependency for builds and web plugins', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
    devDependencies: Record<string, string>;
  };
  for (const packageName of [...COMPOSED_PACKAGES, ...WEB_ONLY_PACKAGES]) {
    expect(manifest.devDependencies[packageName], packageName).toBe('workspace:*');
  }
});

it('declares the packages the generated host entry imports', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
    devDependencies: Record<string, string>;
  };
  for (const packageName of ['@agimon-ai/po-build', '@agimon-ai/po-transport'])
    expect(manifest.devDependencies[packageName], packageName).toBe('workspace:*');
});
