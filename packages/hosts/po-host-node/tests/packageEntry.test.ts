import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { consumerPackageEntries, consumerPackageEntry, packageEntry } from '../src/services/moduleResolution';

describe('host package entry resolution', () => {
  it.each([
    { main: 'dist/index.js' },
    { module: 'dist/index.js' },
    { exports: { '.': { import: './dist/index.js' } } },
    { exports: { import: './dist/index.js' } },
  ])('resolves a declared root entry and canonicalizes its dependency location: %j', (fields) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-host-entry-'));
    try {
      const host = path.join(root, 'host');
      const dependency = path.join(root, 'store', 'package');
      fs.mkdirSync(path.join(dependency, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(host, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dependency, 'package.json'), JSON.stringify({ name: 'host-runtime', ...fields }));
      fs.writeFileSync(path.join(dependency, 'dist/index.js'), 'export const value = 1;');
      fs.symlinkSync(dependency, path.join(host, 'node_modules/host-runtime'), 'dir');
      expect(packageEntry('host-runtime', pathToFileURL(path.join(host, 'entry.mjs')).href)).toBe(
        fs.realpathSync(path.join(dependency, 'dist/index.js')),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('consumer package resolution from the shared runtime', () => {
  it('resolves a declared runtime package from the Po home the caller names', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-home-'));
    try {
      const consumer = path.join(root, 'consumer');
      const poHome = path.join(root, 'po-home');
      const runtime = path.join(poHome, 'runtime');
      const installed = path.join(runtime, 'node_modules', '@scope', 'declared');
      fs.mkdirSync(consumer, { recursive: true });
      fs.mkdirSync(installed, { recursive: true });
      fs.writeFileSync(
        path.join(runtime, 'package.json'),
        JSON.stringify({ dependencies: { '@scope/declared': '*' } }),
      );
      fs.writeFileSync(
        path.join(installed, 'package.json'),
        JSON.stringify({ name: '@scope/declared', main: 'index.mjs' }),
      );
      fs.writeFileSync(path.join(installed, 'index.mjs'), 'export const value = 1;');

      expect(consumerPackageEntry('@scope/declared', consumer, { PO_HOME: poHome })).toBe(
        path.join(installed, 'index.mjs'),
      );
      expect(consumerPackageEntry('@scope/declared', consumer, { PO_HOME: path.join(root, 'other-home') })).toBe(
        undefined,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('checkout test package resolution', () => {
  it('prefers mapped packages over published copies, preserves third parties, and never falls back for an unbuilt local export', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-checkout-resolution-'));
    try {
      const local = path.join(root, 'checkout', 'feature');
      const consumer = path.join(root, 'elsewhere');
      const published = path.join(consumer, 'node_modules', 'feature');
      const thirdParty = path.join(consumer, 'node_modules', 'third-party');
      for (const directory of [local, published, thirdParty]) {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(
          path.join(directory, 'package.json'),
          JSON.stringify({
            main: 'index.mjs',
            pi: { extensions: ['index.mjs'] },
            exports: { './server': './index.mjs', './unbuilt': './missing.mjs' },
          }),
        );
        fs.writeFileSync(path.join(directory, 'index.mjs'), 'export {};');
      }
      fs.writeFileSync(path.join(published, 'missing.mjs'), 'export {};');
      const environment = { PO_CHECKOUT_PACKAGES: JSON.stringify({ feature: local }) };
      expect(consumerPackageEntry('feature/server', consumer, environment)).toBe(path.join(local, 'index.mjs'));
      expect(consumerPackageEntries('feature', consumer, environment)).toEqual([path.join(local, 'index.mjs')]);
      expect(consumerPackageEntry('feature/unbuilt', consumer, environment)).toBeUndefined();
      expect(consumerPackageEntry('third-party', consumer, environment)).toBe(path.join(thirdParty, 'index.mjs'));
      expect(consumerPackageEntry('feature', consumer, {})).toBe(path.join(published, 'index.mjs'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
