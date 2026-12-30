import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import {
  assertDispensableEdge,
  bundledClientTemplates,
  runnerNativePackages,
  selectableDependencyAllowed,
} from './audit-workspace-boundary.mjs';

function record(name, kind, extraManifest = {}) {
  return { kind, manifest: { name, ...extraManifest } };
}

test('allows only the exact bundled templates for native and web clients', () => {
  const defaultTemplateSource = fs.readFileSync('packages/core/po-core/src/constants/template.ts', 'utf8');
  const defaultMatch = /DEFAULT_TEMPLATE_ID\s*=\s*'([^']+)'/u.exec(defaultTemplateSource);
  assert.ok(defaultMatch, 'DEFAULT_TEMPLATE_ID must be defined in po-core');
  const defaultTemplatePackage = `@agimon-ai/${defaultMatch[1]}`;

  assert.equal(defaultTemplatePackage, '@agimon-ai/po-template-elegant');
  assert.equal(selectableDependencyAllowed('@agimon-ai/po-native', defaultTemplatePackage), true);
  assert.equal(selectableDependencyAllowed('@agimon-ai/po-web', defaultTemplatePackage), true);

  assert.deepEqual([...(bundledClientTemplates.get('@agimon-ai/po-native') ?? [])].sort(), [
    '@agimon-ai/po-template-advanced',
    '@agimon-ai/po-template-elegant',
  ]);
  assert.deepEqual([...(bundledClientTemplates.get('@agimon-ai/po-web') ?? [])].sort(), [
    '@agimon-ai/po-template-advanced',
    '@agimon-ai/po-template-desktop',
    '@agimon-ai/po-template-elegant',
  ]);

  for (const target of bundledClientTemplates.get('@agimon-ai/po-native')) {
    assert.doesNotThrow(() =>
      assertDispensableEdge(
        record('@agimon-ai/po-native', 'client'),
        record(target, 'selectable'),
        'dependencies in package.json',
      ),
    );
  }
  for (const target of bundledClientTemplates.get('@agimon-ai/po-web')) {
    assert.doesNotThrow(() =>
      assertDispensableEdge(
        record('@agimon-ai/po-web', 'client'),
        record(target, 'selectable'),
        'dependencies in package.json',
      ),
    );
  }
});

test('does not grant blanket exemptions for other templates, clients, or package kinds', () => {
  assert.equal(selectableDependencyAllowed('@agimon-ai/po-native', '@agimon-ai/po-template-desktop'), false);
  assert.throws(
    () =>
      assertDispensableEdge(
        record('@agimon-ai/po-native', 'client'),
        record('@agimon-ai/po-template-desktop', 'selectable'),
        'dependencies in package.json',
      ),
    /@agimon-ai\/po-native must collaborate with selectable package @agimon-ai\/po-template-desktop/u,
  );

  for (const owner of ['@agimon-ai/po-native', '@agimon-ai/po-web']) {
    for (const target of ['@agimon-ai/po-template-3d', '@agimon-ai/po-backdrop-bamboo']) {
      assert.equal(selectableDependencyAllowed(owner, target), false);
      assert.throws(
        () =>
          assertDispensableEdge(record(owner, 'client'), record(target, 'selectable'), 'dependencies in package.json'),
        new RegExp(`${owner} must collaborate with selectable package ${target}`, 'u'),
      );
    }
  }

  for (const [owner, kind] of [
    ['@agimon-ai/po-identity', 'client'],
    ['@agimon-ai/po-config', 'foundation'],
    ['@agimon-ai/po-git', 'selectable'],
  ]) {
    for (const target of [
      '@agimon-ai/po-template-elegant',
      '@agimon-ai/po-template-advanced',
      '@agimon-ai/po-template-desktop',
    ]) {
      assert.equal(selectableDependencyAllowed(owner, target), false);
      assert.throws(
        () => assertDispensableEdge(record(owner, kind), record(target, 'selectable'), 'dependencies in package.json'),
        new RegExp(`${owner} must collaborate with selectable package ${target}`, 'u'),
      );
    }
  }

  assert.throws(
    () =>
      assertDispensableEdge(
        record('@agimon-ai/po-core', 'core'),
        record('@agimon-ai/po-template-elegant', 'selectable'),
        'dependencies in package.json',
      ),
    /@agimon-ai\/po-core must not depend on selectable package @agimon-ai\/po-template-elegant/u,
  );
});

test('exempts only the package.json dependencies of the source-shipped Cloudflare kit', () => {
  const kit = record('@agimon-ai/po-cloudflare-kit', 'core');
  const selectable = record('@agimon-ai/po-auth-server', 'selectable');
  const web = record('@agimon-ai/po-web', 'client');
  const manifest = 'dependencies in package.json';

  assert.doesNotThrow(() => assertDispensableEdge(kit, selectable, manifest));
  assert.doesNotThrow(() => assertDispensableEdge(kit, web, manifest));

  for (const target of [selectable, web]) {
    for (const source of ['src/index.ts', 'peerDependencies in package.json', 'optionalDependencies in package.json']) {
      assert.throws(() => assertDispensableEdge(kit, target, source), /po-cloudflare-kit must not depend on/u);
    }
    assert.throws(
      () => assertDispensableEdge(record('@agimon-ai/po-cloudflare', 'core'), target, manifest),
      /po-cloudflare must not depend on/u,
    );
  }
  assert.throws(
    () => assertDispensableEdge(kit, record('@agimon-ai/po-native', 'client'), manifest),
    /must not depend on client package @agimon-ai\/po-native/u,
  );
});

test('exempts only the two staged package.json dependencies of the runtime bundle', () => {
  const bundle = record('@agimon-ai/po-runtime-bundle', 'foundation');
  const runner = record('@agimon-ai/po-runner', 'selectable');
  const web = record('@agimon-ai/po-web', 'client');
  const manifest = 'dependencies in package.json';

  for (const target of [runner, web]) {
    assert.doesNotThrow(() => assertDispensableEdge(bundle, target, manifest));
    for (const source of ['src/index.ts', 'peerDependencies in package.json', 'optionalDependencies in package.json']) {
      assert.throws(() => assertDispensableEdge(bundle, target, source), /po-runtime-bundle must collaborate with/u);
    }
    assert.throws(
      () => assertDispensableEdge(record('@agimon-ai/po-config', 'foundation'), target, manifest),
      /po-config must collaborate with/u,
    );
  }
  for (const target of [record('@agimon-ai/po-auth-server', 'selectable'), record('@agimon-ai/po-native', 'client')]) {
    assert.throws(() => assertDispensableEdge(bundle, target, manifest), /po-runtime-bundle must collaborate with/u);
  }
});

test('exempts only the umbrella package.json dependency on the web client', () => {
  const umbrella = record('@agimon-ai/po', 'core');
  const web = record('@agimon-ai/po-web', 'client');
  const manifest = 'dependencies in package.json';

  assert.doesNotThrow(() => assertDispensableEdge(umbrella, web, manifest));
  assert.throws(() => assertDispensableEdge(umbrella, web, 'src/index.ts'), /po must not depend on client/u);
  assert.throws(
    () => assertDispensableEdge(umbrella, record('@agimon-ai/po-native', 'client'), manifest),
    /po must not depend on client/u,
  );
  assert.throws(
    () => assertDispensableEdge(record('@agimon-ai/po-cli', 'core'), web, manifest),
    /po-cli must not depend on client/u,
  );
});

test('preserves runner native payload allowlist and optional peer enforcement', () => {
  for (const target of runnerNativePackages) {
    assert.equal(selectableDependencyAllowed('@agimon-ai/po-runner', target), true);
    assert.equal(selectableDependencyAllowed('@agimon-ai/po-native', target), false);
    assert.equal(selectableDependencyAllowed('@agimon-ai/po-web', target), false);
  }

  const target = record('@agimon-ai/po-template-3d', 'selectable');
  assert.throws(
    () => assertDispensableEdge(record('@agimon-ai/po-git', 'selectable'), target, 'src/index.ts', true),
    /does not declare it as an optional peer dependency/u,
  );
  assert.doesNotThrow(() =>
    assertDispensableEdge(
      record('@agimon-ai/po-git', 'selectable', {
        peerDependencies: { '@agimon-ai/po-template-3d': 'workspace:*' },
        peerDependenciesMeta: { '@agimon-ai/po-template-3d': { optional: true } },
      }),
      target,
      'src/index.ts',
      true,
    ),
  );
});
