import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  checkoutPackageEntry,
  consumerPackageEntry,
  localEntries,
  optionalPackageEntry,
  checkoutPackageRoot,
} from '../src/services/moduleResolution';

let root: string;
let checkout: string;
let environment: NodeJS.ProcessEnv;
function writePackage(directory: string, name: string): string {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, main: './index.js' }));
  fs.writeFileSync(path.join(directory, 'index.js'), 'export {};');
  return directory;
}
function link(name: string, target: string): void {
  const destination = path.join(checkout, 'node_modules', name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.symlinkSync(target, destination);
}
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-resolution-boundary-')));
  checkout = path.join(root, 'checkout');
  writePackage(path.join(checkout, 'packages/cli/po-cli'), '@agimon-ai/po-cli');
  fs.writeFileSync(path.join(checkout, 'pnpm-workspace.yaml'), 'packages: []');
  environment = { PO_HOME: path.join(root, 'stable') };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('resolves selected Desktop CLI dependencies after relocation without admitting transitive packages', () => {
  const name = '@agimon-ai/po-feature';
  const install = path.join(root, 'relocated');
  const cli = path.join(install, 'node_modules/@agimon-ai/po-cli');
  fs.mkdirSync(cli, { recursive: true });
  fs.writeFileSync(path.join(cli, 'package.json'), JSON.stringify({ dependencies: { [name]: '*' } }));
  const feature = writePackage(path.join(install, 'node_modules', name), name);
  writePackage(path.join(install, 'node_modules/transitive'), 'transitive');
  const env = {
    ...environment,
    PO_DISTRIBUTION: 'desktop',
    PO_PACKAGE_ROOT: cli,
    PO_DESKTOP_PREBUILT: path.join(install, 'prebuilt/.po'),
  };
  expect(consumerPackageEntry(name, checkout, env)).toBe(path.join(feature, 'index.js'));
  expect(consumerPackageEntry('transitive', checkout, env)).toBeUndefined();
  expect(consumerPackageEntry(name, checkout, { ...env, PO_PACKAGE_ROOT: checkout })).toBeUndefined();
  const local = writePackage(path.join(checkout, 'node_modules', name), name);
  expect(consumerPackageEntry(name, checkout, env)).toBe(path.join(local, 'index.js'));
});

it.each(['packages/default/po-feature', 'layers/agent/po-feature'])(
  'rejects implicit owned checkout package %s, then uses declared runtime',
  (relative) => {
    const name = '@agimon-ai/po-feature';
    const local = writePackage(path.join(checkout, relative), name);
    link(name, local);
    expect(consumerPackageEntry(name, checkout, environment)).toBeUndefined();
    const runtime = writePackage(path.join(environment.PO_HOME!, 'runtime/node_modules', name), name);
    fs.writeFileSync(
      path.join(environment.PO_HOME!, 'runtime/package.json'),
      JSON.stringify({ dependencies: { [name]: '*' } }),
    );
    expect(consumerPackageEntry(name, checkout, environment)).toBe(path.join(runtime, 'index.js'));
    fs.writeFileSync(path.join(environment.PO_HOME!, 'runtime/package.json'), JSON.stringify({ dependencies: {} }));
    expect(consumerPackageEntry(name, checkout, environment)).toBeUndefined();
    expect(localEntries(local, checkout)).toEqual([path.join(local, 'index.js')]);
  },
);
it.each(['packages/default/po-feature', 'layers/agent/po-feature'])(
  'rejects implicit checkout package %s linked through the shared runtime',
  (relative) => {
    const name = '@agimon-ai/po-feature';
    const local = writePackage(path.join(checkout, relative), name);
    const runtime = path.join(environment.PO_HOME!, 'runtime');
    const destination = path.join(runtime, 'node_modules', name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(local, destination);
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ dependencies: { [name]: '*' } }));

    expect(consumerPackageEntry(name, checkout, environment)).toBeUndefined();
    fs.writeFileSync(path.join(local, 'index.js'), 'export const rebuilt = true;');
    expect(consumerPackageEntry(name, checkout, environment)).toBeUndefined();
    expect(localEntries(local, checkout)).toEqual([path.join(local, 'index.js')]);

    const testEnvironment = { ...environment, PO_CHECKOUT_PACKAGES: JSON.stringify({ [name]: local }) };
    expect(consumerPackageEntry(name, checkout, testEnvironment)).toBe(path.join(local, 'index.js'));
  },
);
it('leaves third-party consumer packages unchanged even inside a checkout', () => {
  const local = writePackage(path.join(checkout, 'packages/vendor/third-party'), 'third-party');
  link('third-party', local);
  expect(consumerPackageEntry('third-party', checkout, environment)).toBe(
    path.join(checkout, 'node_modules/third-party/index.js'),
  );
});
it('does not mistake an ordinary workspace for a Po checkout', () => {
  fs.rmSync(path.join(checkout, 'pnpm-workspace.yaml'));
  const local = writePackage(path.join(checkout, 'packages/default/po-feature'), '@agimon-ai/po-feature');
  link('@agimon-ai/po-feature', local);
  expect(consumerPackageEntry('@agimon-ai/po-feature', checkout, environment)).toBeDefined();
});
it('preserves the lightweight synthetic checkoutPackageRoot contract', () => {
  const env = { PO_CHECKOUT_PACKAGES: JSON.stringify({ '@agimon-ai/po-feature': '/synthetic/package' }) };
  expect(checkoutPackageRoot('@agimon-ai/po-feature', env)).toBe('/synthetic/package');
  expect(consumerPackageEntry('@agimon-ai/po-feature', checkout, env)).toBeUndefined();
});
it('lets a module running from the checkout resolve its own checkout closure', () => {
  const name = '@agimon-ai/po-feature';
  const local = writePackage(path.join(checkout, 'packages/foundations/po-feature'), name);
  const cliOrigin = `file://${path.join(checkout, 'packages/cli/po-cli/dist/bin/cli.mjs')}`;
  const linkFrom = (owner: string): void => {
    const destination = path.join(owner, 'node_modules', name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(local, destination);
  };
  linkFrom(path.join(checkout, 'packages/cli/po-cli'));
  expect(checkoutPackageEntry(name, cliOrigin)).toBe(path.join(local, 'index.js'));
  // Ordinary resolution keeps the checkout gate, so consumers stay ahead of it. It reads process.env,
  // and a shell inside a Po test home carries PO_CHECKOUT_PACKAGES, which lifts the gate.
  vi.stubEnv('PO_CHECKOUT_PACKAGES', undefined);
  expect(optionalPackageEntry(name, cliOrigin)).toBeUndefined();

  // An installed Po outside the checkout still never loads it through a link.
  const installed = writePackage(path.join(root, 'install/node_modules/@agimon-ai/po-cli'), '@agimon-ai/po-cli');
  linkFrom(installed);
  expect(checkoutPackageEntry(name, `file://${path.join(installed, 'dist/bin/cli.mjs')}`)).toBeUndefined();
});
