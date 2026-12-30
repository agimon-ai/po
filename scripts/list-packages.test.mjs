import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { listPublicPackages } from './list-packages.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const alphaProjects = JSON.parse(fs.readFileSync(new URL('../nx.json', import.meta.url), 'utf8')).release.groups.alpha
  .projects;

await test('includes browse-tool in alpha versioning and CI publication', () => {
  const packages = listPublicPackages(root);
  const browse = packages.find(({ manifest }) => manifest.name === '@agimon-ai/po-browse-tool');
  assert.ok(browse, 'browse-tool must be in the CI publication inventory');
  assert.equal(browse.manifest.publishConfig.access, 'public');

  assert.ok(alphaProjects.includes(browse.manifest.name), 'browse-tool must be versioned by the alpha release');
  assert.deepEqual(
    alphaProjects.toSorted((left, right) => left.localeCompare(right)),
    packages.map(({ manifest }) => manifest.name).toSorted((left, right) => left.localeCompare(right)),
  );
});

for (const name of [
  '@agimon-ai/po-backdrop-bamboo',
  '@agimon-ai/po-cloudflare-kit',
  '@agimon-ai/po-runtime-bundle',
  '@agimon-ai/po-db',
  '@agimon-ai/po-db-postgres',
  '@agimon-ai/po-db-sqlite',
  '@agimon-ai/po-di',
  '@agimon-ai/po-image-gen',
  '@agimon-ai/po-web-search',
  '@agimon-ai/po-native',
  '@agimon-ai/po-expo-signing',
]) {
  await test(`${name} is public and selected for alpha versioning`, () => {
    assert.ok(listPublicPackages(root).some(({ manifest }) => manifest.name === name));
    assert.ok(alphaProjects.includes(name), `${name} must not be silently skipped by Nx publication`);
  });
}

await test('excludes sandbox runtime archives from alpha and npm publication', () => {
  const names = [...alphaProjects, ...listPublicPackages(root).map(({ manifest }) => manifest.name)];
  assert.deepEqual(
    names.filter((name) => name.startsWith('@agimon-ai/po-container-runtime-')),
    [],
  );
});

await test('public inventory matches 124 alpha projects and excludes internal/private-app packages', () => {
  const packages = listPublicPackages(root);
  assert.equal(packages.length, 124, `Expected 124 public packages, found ${packages.length}`);
  assert.equal(alphaProjects.length, 124, `Expected 124 alpha release projects, found ${alphaProjects.length}`);
  for (const { directory, manifest } of packages) {
    assert.ok(!directory.replaceAll('\\', '/').includes('/internal/'), `${manifest.name} must not come from internal/`);
    const projectPath = `${directory}/project.json`;
    if (fs.existsSync(projectPath)) {
      const project = JSON.parse(fs.readFileSync(projectPath, 'utf8'));
      assert.ok(
        !(project.tags ?? []).includes('private-app'),
        `${manifest.name} is tagged private-app and must not enter public inventory`,
      );
    }
  }
});

await test('internal apps, packages, and tests stay private and out of npm releases', () => {
  const publishedNames = new Set(listPublicPackages(root).map(({ manifest }) => manifest.name));
  const internalRoot = new URL('../internal/', import.meta.url);
  const files = [];
  if (fs.existsSync(internalRoot)) {
    const skip = new Set([
      'node_modules',
      'dist',
      'build',
      'release',
      'release-test',
      '.wrangler',
      'ios',
      'android',
      'fixtures',
    ]);
    const collect = (relativeDirectory) => {
      for (const entry of fs.readdirSync(new URL(`../${relativeDirectory}/`, import.meta.url), {
        withFileTypes: true,
      })) {
        if (skip.has(entry.name) || entry.name.startsWith('.')) continue;
        const next = `${relativeDirectory}/${entry.name}`;
        if (entry.isDirectory()) collect(next);
        else if (entry.name === 'package.json') files.push(next);
      }
    };
    collect('internal');
    assert.ok(files.length > 0, 'expected private package manifests');
  }
  for (const file of files) {
    const manifest = JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
    assert.equal(manifest.private, true, `${file} must explicitly prohibit npm publication`);
    assert.equal(manifest.publishConfig, undefined, `${file} must not enable publication`);
    assert.ok(!alphaProjects.includes(manifest.name), `${file} must not join alpha versioning`);
    assert.ok(!publishedNames.has(manifest.name), `${file} must not enter the publication inventory`);
    const projectFile = new URL(`../${file.replace('package.json', 'project.json')}`, import.meta.url);
    const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
    assert.ok(project.tags.includes('private-app'), `${file} must stay excluded from public build and release checks`);
  }
  const scripts = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
  for (const target of ['build', 'test', 'test:system', 'typecheck', 'lint']) {
    assert.ok(
      scripts[target].includes('--exclude=tag:private-app'),
      `${target} must not gate public releases on private apps`,
    );
  }
});
