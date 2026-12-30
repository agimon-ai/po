import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { verifiedArchiveFiles } from '@agimon-ai/po-core/verifiedArchive';
import { afterEach, expect, it } from 'vitest';

const { signCatalogArchives } = createRequire(import.meta.url)('../../scripts/signHubBinaries.cjs') as {
  signCatalogArchives: (directory: string, sign: (binary: string) => void) => number;
};
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function catalogFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-sign-test-'));
  roots.push(root);
  const catalog = path.join(root, 'catalog');
  const source = path.join(root, 'source');
  const packageRoot = path.join(source, 'package');
  fs.mkdirSync(catalog);
  fs.mkdirSync(path.join(packageRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), '{"name":"native-fixture","version":"1.0.0"}');
  const textArchive = path.join(catalog, 'text.tgz');
  execFileSync('tar', ['-czf', textArchive, '-C', source, 'package']);
  const executable = path.join(packageRoot, 'bin', 'helper');
  fs.writeFileSync(executable, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), { mode: 0o755 });
  fs.symlinkSync('bin/helper', path.join(packageRoot, 'helper-link'));
  const archive = path.join(catalog, 'native.tgz');
  execFileSync('tar', ['-czf', archive, '-C', source, 'package']);
  fs.writeFileSync(path.join(catalog, 'index.json'), '{"packages":{"native-fixture":{"archive":"native.tgz"}}}');
  return { root, source, catalog, executable, archive, textArchive };
}

it('signs archived Mach-O payloads without changing source files, metadata or text-only archives', () => {
  const fixture = catalogFixture();
  const original = fs.readFileSync(fixture.executable);
  const text = fs.readFileSync(fixture.textArchive);
  const index = fs.readFileSync(path.join(fixture.catalog, 'index.json'));
  expect(
    signCatalogArchives(fixture.catalog, (binary) => {
      expect(binary.startsWith(`${fixture.catalog}${path.sep}.sign-`)).toBe(true);
      fs.appendFileSync(binary, 'signed');
    }),
  ).toBe(1);
  const extracted = path.join(fixture.root, 'extracted');
  fs.mkdirSync(extracted);
  execFileSync('tar', ['-xzf', fixture.archive, '-C', extracted]);
  const binary = path.join(extracted, 'package', 'bin', 'helper');
  expect(fs.readFileSync(binary)).toEqual(Buffer.concat([original, Buffer.from('signed')]));
  expect(fs.statSync(binary).mode & 0o777).toBe(0o755);
  expect(fs.readlinkSync(path.join(extracted, 'package', 'helper-link'))).toBe('bin/helper');
  expect(fs.readFileSync(path.join(extracted, 'package', 'package.json'))).toEqual(
    fs.readFileSync(path.join(fixture.source, 'package', 'package.json')),
  );
  expect(fs.readFileSync(fixture.executable)).toEqual(original);
  expect(fs.readFileSync(fixture.textArchive)).toEqual(text);
  expect(fs.readFileSync(path.join(fixture.catalog, 'index.json'))).toEqual(index);
  expect(fs.readdirSync(fixture.catalog).sort()).toEqual(['index.json', 'native.tgz', 'text.tgz']);
});

it('preserves the archive and removes temporary extraction when signing fails', () => {
  const fixture = catalogFixture();
  const original = fs.readFileSync(fixture.archive);
  const originalPin = `sha512-${crypto.createHash('sha512').update(original).digest('base64')}`;
  const indexPath = path.join(fixture.catalog, 'index.json');
  fs.writeFileSync(
    indexPath,
    JSON.stringify({
      version: 1,
      packages: { 'native-fixture': { archive: 'native.tgz', version: '1.0.0', dependencies: [] } },
      pluginCatalog: {
        packageTiers: {},
        layers: [{ id: 'native', packages: [{ name: 'native-fixture', version: '1.0.0', integrity: originalPin }] }],
      },
    }),
  );
  expect(() =>
    signCatalogArchives(fixture.catalog, (binary) => {
      fs.appendFileSync(binary, 'partial-signature');
      throw new Error('signing failed');
    }),
  ).toThrow('signing failed');
  expect(fs.readFileSync(fixture.archive)).toEqual(original);
  const indexAfter = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
    pluginCatalog: { layers: { packages: { integrity: string }[] }[] };
  };
  expect(indexAfter.pluginCatalog.layers[0]!.packages[0]!.integrity).toBe(originalPin);
  expect(fs.readdirSync(fixture.catalog).sort()).toEqual(['index.json', 'native.tgz', 'text.tgz']);
});

it('refreshes curated SHA-512 pins for repacked archives, preserves untouched pins, and passes archive verification', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-sign-pins-'));
  roots.push(root);
  const catalog = path.join(root, 'catalog');
  const textSrc = path.join(root, 'text-src');
  const nativeSrc = path.join(root, 'native-src');
  fs.mkdirSync(catalog, { recursive: true });
  fs.mkdirSync(path.join(textSrc, 'package'), { recursive: true });
  fs.mkdirSync(path.join(nativeSrc, 'package', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(textSrc, 'package', 'package.json'), '{"name":"@agimon-ai/po-text","version":"1.0.0"}');
  fs.writeFileSync(
    path.join(nativeSrc, 'package', 'package.json'),
    '{"name":"@agimon-ai/po-native","version":"1.0.0"}',
  );
  fs.writeFileSync(path.join(nativeSrc, 'package', 'bin', 'helper'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), {
    mode: 0o755,
  });
  const textArchive = path.join(catalog, 'text.tgz');
  const nativeArchive = path.join(catalog, 'native.tgz');
  execFileSync('tar', ['--no-xattrs', '-czf', textArchive, '-C', textSrc, 'package']);
  execFileSync('tar', ['--no-xattrs', '-czf', nativeArchive, '-C', nativeSrc, 'package']);

  const sha512 = (filePath: string) =>
    `sha512-${crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64')}`;
  const textPinBefore = sha512(textArchive);
  const nativePinBefore = sha512(nativeArchive);
  const indexPath = path.join(catalog, 'index.json');
  fs.writeFileSync(
    indexPath,
    JSON.stringify(
      {
        version: 1,
        packages: {
          '@agimon-ai/po-text': { archive: 'text.tgz', version: '1.0.0', dependencies: [] },
          '@agimon-ai/po-native': { archive: 'native.tgz', version: '1.0.0', dependencies: [] },
        },
        pluginCatalog: {
          packageTiers: {},
          layers: [
            { id: 'text', packages: [{ name: '@agimon-ai/po-text', version: '1.0.0', integrity: textPinBefore }] },
            {
              id: 'native',
              packages: [{ name: '@agimon-ai/po-native', version: '1.0.0', integrity: nativePinBefore }],
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  expect(
    signCatalogArchives(catalog, (binary) => {
      fs.appendFileSync(binary, 'signed');
    }),
  ).toBe(1);

  const updated = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
    pluginCatalog: { layers: { id: string; packages: { integrity: string }[] }[] };
  };
  const textPinAfter = updated.pluginCatalog.layers.find((l) => l.id === 'text')!.packages[0]!.integrity;
  const nativePinAfter = updated.pluginCatalog.layers.find((l) => l.id === 'native')!.packages[0]!.integrity;
  expect(textPinAfter).toBe(textPinBefore);
  expect(nativePinAfter).not.toBe(nativePinBefore);
  expect(nativePinAfter).toBe(sha512(nativeArchive));

  const verified = await verifiedArchiveFiles(new Uint8Array(fs.readFileSync(nativeArchive)), nativePinAfter);
  expect(verified.has('package.json')).toBe(true);
  expect(verified.has('bin/helper')).toBe(true);
});
