import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import {
  packageContentRevision,
  packageFileContentHash,
  verifiedPackageSourceRevision,
  type RuntimePackageContent,
} from '../../../src/services/packageContentRevision';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function graph() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-content-'));
  roots.push(root);
  const files = createNodePlatform().env(root);
  const packages = new Map<string, RuntimePackageContent>();
  const add = (name: string, dependencies: Record<string, string> = {}, version = '1.0.0') => {
    const directory = path.join(root, name.replaceAll('/', '_'));
    fs.mkdirSync(path.join(directory, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, version, dependencies, files: ['dist'], devDependencies: { 'missing-dev': '*' } }),
    );
    fs.writeFileSync(path.join(directory, 'dist/index.mjs'), 'export default 1;');
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'src/index.ts'), 'export default 1;');
    writeContentProvenance(directory);
    const payload = {
      root: directory,
      ...(name.startsWith('@agimon-ai/po-') ? { files: ['package.json', 'dist/index.mjs'] } : {}),
    };
    packages.set(name, payload);
    return payload;
  };
  add('@agimon-ai/po-root', { '@agimon-ai/po-config': 'workspace:*', published: '^2' });
  add('@agimon-ai/po-config', { '@agimon-ai/po-profile': 'workspace:*' });
  add('@agimon-ai/po-profile', { '@agimon-ai/po-core': 'workspace:*' });
  add('@agimon-ai/po-core', { '@agimon-ai/po-config': 'workspace:*' }); // Cycle.
  add('published', {}, '2.3.4');
  const revision = () =>
    packageContentRevision({
      files,
      root: packages.get('@agimon-ai/po-root')!,
      resolveDependency: async (name) => packages.get(name) ?? null,
    });
  return { files, packages, revision, add };
}

describe('package runtime content revision', () => {
  it('is path-free and deterministic with cycles and actual published versions', async () => {
    const left = graph();
    const right = graph();
    const revision = await left.revision();
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(await right.revision()).toBe(revision);
    const sourcePayload = (payload: RuntimePackageContent): RuntimePackageContent =>
      payload.files ? { root: payload.root, source: true } : payload;
    expect(
      await packageContentRevision({
        files: left.files,
        root: sourcePayload(left.packages.get('@agimon-ai/po-root')!),
        resolveDependency: async (name) => {
          const payload = left.packages.get(name);
          return payload ? sourcePayload(payload) : null;
        },
      }),
    ).toBe(revision);
    expect(await left.revision()).toBe(revision);
    right.add('published', {}, '2.3.5');
    expect(await right.revision()).not.toBe(revision);
  });

  it('covers transitive config/profile/core implementation and fails closed for missing Po or required dependencies', async () => {
    const fixture = graph();
    const before = await fixture.revision();
    const core = fixture.packages.get('@agimon-ai/po-core')!;
    fs.writeFileSync(path.join(core.root, 'dist/index.mjs'), 'export default 2;');
    expect(before).not.toBeNull();
    expect(await fixture.revision()).toBeNull();
    fs.writeFileSync(path.join(core.root, 'dist/index.mjs'), 'export default 1;');
    expect(await fixture.revision()).toBe(before);
    fixture.packages.set('@agimon-ai/po-core', { root: core.root });
    expect(await fixture.revision()).toBeNull();
    fixture.packages.set('@agimon-ai/po-core', core);
    fixture.packages.delete('published');
    expect(await fixture.revision()).toBeNull();
  });

  it('verifies Node-emitted provenance against source including edge variants and rejects stale source', async () => {
    const fixture = graph();
    const core = fixture.packages.get('@agimon-ai/po-core')!;
    const output = await verifiedPackageSourceRevision(core, fixture.files);
    expect(output).toMatch(/^[a-f0-9]{32}$/);
    expect(await verifiedPackageSourceRevision({ root: core.root, source: true }, fixture.files)).toBe(output);
    const manifestPath = path.join(core.root, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.dependencies['@agimon-ai/po-config'] = '1.0.0';
    manifest.devDependencies['missing-dev'] = 'changed-dev-only';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(await verifiedPackageSourceRevision(core, fixture.files)).toBe(output);
    expect(await verifiedPackageSourceRevision({ root: core.root, source: true }, fixture.files)).toBe(output);
    fs.writeFileSync(path.join(core.root, 'src/index.edge.ts'), 'export default 2;');
    expect(await verifiedPackageSourceRevision({ root: core.root, source: true }, fixture.files)).toBeNull();
    writeContentProvenance(core.root);
    const updated = await verifiedPackageSourceRevision({ root: core.root, source: true }, fixture.files);
    expect(updated).not.toBe(output);
    expect(await verifiedPackageSourceRevision(core, fixture.files)).toBe(updated);
  });

  it('projects exactly the eight native payloads as platform requirements across Node and Cloud', async () => {
    const left = graph();
    const right = graph();
    const names = ['rmux', 'rtk'].flatMap((tool) =>
      ['darwin', 'linux'].flatMap((os) => ['arm64', 'x64'].map((cpu) => `@agimon-ai/po-runner-${tool}-${os}-${cpu}`)),
    );
    const dependencies = {
      '@agimon-ai/po-config': 'workspace:*',
      published: '^2',
      ...Object.fromEntries(names.map((name) => [name, '^1.0.0'])),
    };
    left.add('@agimon-ai/po-root', dependencies);
    right.add('@agimon-ai/po-root', dependencies);
    // Different installed target payloads and versions are not shared implementation inputs.
    left.add(names[0]!, { 'unavailable-native-only': '*' }, '1.0.1');
    right.add(names[7]!, {}, '1.9.0');
    const revision = await left.revision();
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    expect(
      await packageContentRevision({
        files: right.files,
        root: { root: right.packages.get('@agimon-ai/po-root')!.root, source: true },
        resolveDependency: async (name) => {
          const payload = right.packages.get(name);
          return payload?.files ? { root: payload.root, source: true } : (payload ?? null);
        },
      }),
    ).toBe(revision);
    right.add('@agimon-ai/po-root', { ...dependencies, [names[0]!]: '^2.0.0' });
    expect(await right.revision()).not.toBe(revision);
    right.add('@agimon-ai/po-root', { ...dependencies, '@agimon-ai/po-runner-rmux-linux-riscv64': '^1' });
    expect(await right.revision()).toBeNull(); // No prefix-wide platform exemption.
  });

  it('retains native requirements through publication workspace-range rewrites', async () => {
    const fixture = graph();
    const root = fixture.packages.get('@agimon-ai/po-root')!.root;
    const name = '@agimon-ai/po-runner-rmux-linux-x64';
    const manifestPath = path.join(root, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.optionalDependencies = { [name]: 'workspace:*' };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const native = path.join(root, 'node_modules', name);
    fs.mkdirSync(native, { recursive: true });
    fs.writeFileSync(path.join(native, 'package.json'), JSON.stringify({ name, version: '9.8.7' }));
    writeContentProvenance(root);
    const before = await fixture.revision();
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    manifest.optionalDependencies[name] = '9.8.7';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(await fixture.revision()).toBe(before);
    manifest.optionalDependencies[name] = '9.8.8';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(await fixture.revision()).toBeNull();
  });

  it('normalizes package-relative separators in the shared snapshot recipe', async () => {
    const fixture = graph();
    const root = fixture.packages.get('@agimon-ai/po-core')!.root;
    expect(await packageFileContentHash(root, ['dist/index.mjs', 'package.json'], fixture.files)).toBe(
      await packageFileContentHash(root, ['package.json', 'dist\\index.mjs'], fixture.files),
    );
  });
});
