import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import manifest from '../../package.json';
import { cliHost } from '../../src/bin/hostBootstrap';
import { HARNESS_VERSION, printVersion } from '../../src/cli/version';

afterEach(() => vi.restoreAllMocks());
function output(json: boolean) {
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  printVersion(json);
  const text = write.mock.calls.map(([chunk]) => String(chunk)).join('');
  write.mockRestore();
  return text;
}
it('reports direct invocation and missing optional packages', () => {
  vi.spyOn(cliHost, 'runtime', 'get').mockReturnValue({
    ...cliHost.runtime,
    environment: {
      PO_WEB_PACKAGE_ROOT: '/missing',
      PO_CHECKOUT_PACKAGES: JSON.stringify({ '@agimon-ai/po-runner': '/missing' }),
    },
  });
  expect(HARNESS_VERSION).toBe(manifest.version);
  expect(JSON.parse(output(true)).packages).toEqual({
    '@agimon-ai/po': null,
    '@agimon-ai/po-cli': manifest.version,
    '@agimon-ai/po-web': null,
    '@agimon-ai/po-runner': null,
  });
  const text = output(false);
  expect(text).toContain('not invoked via wrapper');
  expect(text).toContain('not installed');
});
it('reports divergent versions and only public runtime fields', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'po-version-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const runner = join(root, 'node_modules/@agimon-ai/po-runner');
  mkdirSync(runner, { recursive: true });
  writeFileSync(join(runner, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-runner', version: '3.0.0' }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.spyOn(cliHost, 'runtime', 'get').mockReturnValue({
    ...cliHost.runtime,
    environment: {
      PO_DISTRIBUTION_VERSION: '1.0.0',
      PO_HOME: root,
      PO_ENVIRONMENT: 'dev',
      PO_CHECKOUT_ROOT: root,
      PO_WEB_PACKAGE_ROOT: root,
      API_TOKEN: 'hidden',
    },
  });
  expect(JSON.parse(output(true))).toEqual({
    packages: {
      '@agimon-ai/po': '1.0.0',
      '@agimon-ai/po-cli': manifest.version,
      '@agimon-ai/po-web': '2.0.0',
      '@agimon-ai/po-runner': '3.0.0',
    },
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    environment: 'dev',
    home: root,
    checkout: root,
  });
});

it('honors checkout pins over inherited web roots for matching versions', () => {
  const root = join(import.meta.dirname, '../..');
  vi.spyOn(cliHost, 'runtime', 'get').mockReturnValue({
    ...cliHost.runtime,
    environment: {
      PO_DISTRIBUTION_VERSION: manifest.version,
      PO_WEB_PACKAGE_ROOT: '/missing',
      PO_CHECKOUT_PACKAGES: JSON.stringify({ '@agimon-ai/po-web': root, '@agimon-ai/po-runner': root }),
    },
  });
  expect(Object.values(JSON.parse(output(true)).packages)).toEqual(Array(4).fill(manifest.version));
});
