import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { catalogPackages, writePackageCatalog } from '../../../../../scripts/po-package-catalog.mjs';
import {
  FORBIDDEN_PACK_CONTENT,
  PACKAGE_MATRIX,
  PACKED_TOOLING_PACKAGES,
  packageRootFor,
  REPOSITORY_ROOT,
  RESOURCES_BY_PACKAGE,
  RMUX_TARGETS,
  RTK_TARGETS,
  NATIVE_PACKAGE_ENTRIES,
  NATIVE_CONTRIBUTION_ENTRIES,
} from './packageMatrix';
import {
  createConsumerRoot,
  createTemporaryRoot,
  installedPackageRoot,
  installLocalPackages,
  exportedFileTargets,
  filesOutsideAllowlist,
  listPackageFiles,
  type PackedPackage,
  packageManifestText,
  packageRootIsInRepository,
  packageText,
  packPackageMatrix,
  packWorkspacePackage,
  runCommand,
  unsafePackedContent,
} from './packHelpers';
import { verifyPackedCodemodeFanout } from './support/codemodeFanout';
import { startScriptedModel, type ModelRequest } from './support/scriptedModel';
// Packed tarball checks plus an isolated standalone MCP runtime smoke test.
// Covers a cold closure install (up to five minutes on a slow registry) plus the scenario that follows it.
const SYSTEM_HOOK_TIMEOUT_MS = 480_000;
const REQUIRED_PO_PACKAGE_KEYWORDS = ['ai', 'coding-agent', 'developer-tools', 'po'];
const SYSTEM_CONFIG_PATH = path.join(REPOSITORY_ROOT, 'packages/cli/po-cli/vitest.system.config.ts');
const PACKAGE_MANIFEST_PATH = path.join(REPOSITORY_ROOT, 'packages/cli/po-cli/package.json');
const RELEASE_PREPARE_WORKFLOW_PATH = path.join(REPOSITORY_ROOT, '.github/workflows/release-prepare.yml');
const RELEASE_WORKFLOW_PATH = path.join(REPOSITORY_ROOT, '.github/workflows/release-publish.yml');
const PACKAGE_CATALOG_FILE = 'dist/catalog/index.json';
const CATALOG_PIN_STEP = '- name: Verify every Po package catalogue pin resolves on the registry';
const nativePackageSet = new Set(NATIVE_PACKAGE_ENTRIES.map((entry) => entry.name));
const PACKAGE_COMPATIBILITY_BASELINE = JSON.parse(
  fs.readFileSync(new URL('../fixtures/packageCompatibility.json', import.meta.url), 'utf8'),
) as Record<
  string,
  { exports: Record<string, string>; exportTargets: unknown; bin: Record<string, string>; migrationPrefixes?: string[] }
>;
const ownsMigrations = (name: string) =>
  name === '@agimon-ai/po-cli' ||
  name === '@agimon-ai/po-registry' ||
  !!PACKAGE_COMPATIBILITY_BASELINE[name]?.migrationPrefixes;
const EXPORT_CONDITION_CODES: Readonly<Record<string, string>> = {
  types: 't',
  import: 'i',
  require: 'r',
  default: 'd',
};
const BROWSE_TOOL_PACKAGE = '@agimon-ai/po-browse-tool';
const BROWSE_EXTENSION_ASSETS = [
  'dist/extension/background.js',
  'dist/extension/content.js',
  'dist/extension/manifest.json',
  'dist/extension/offscreen.html',
  'dist/extension/offscreen.js',
  'dist/extension/popup.html',
  'dist/extension/popup.js',
  'dist/extension/recorder.html',
  'dist/extension/recorder.js',
] as const;
const BROWSE_CLI_ARTIFACT_PATTERN =
  /(?:^|\/)(?:cli|chrome-serve|custom-tools|docker-build-cft|exec|http-serve|mcp-serve|status|stop)(?:[-.].*)?\.(?:cjs|mjs|cts|mts|map)$/u;

function packedExportTargetExists(root: string, files: readonly string[], target: string): boolean {
  const wildcard = target.indexOf('*');
  if (wildcard < 0) return fs.existsSync(path.join(root, target));
  const prefix = target.slice(2, wildcard);
  const suffix = target.slice(wildcard + 1);
  return files.some(
    (file) => file.length > prefix.length + suffix.length && file.startsWith(prefix) && file.endsWith(suffix),
  );
}

let packRoot: string;
let packedPackages: ReadonlyMap<string, PackedPackage>;
const runtimeRoots: string[] = [];

function exportConditions(exportsValue: unknown): Record<string, string> {
  if (!exportsValue || typeof exportsValue !== 'object' || Array.isArray(exportsValue)) return {};
  return Object.fromEntries(
    Object.entries(exportsValue).map(([subpath, target]) => [
      subpath,
      typeof target === 'string'
        ? 'esm'
        : Object.keys(target as Record<string, unknown>)
            .map((condition) => EXPORT_CONDITION_CODES[condition] ?? condition)
            .join(''),
    ]),
  );
}

function packed(name: string): PackedPackage {
  const result = packedPackages.get(name);
  if (!result) throw new Error(`Package ${name} was not packed`);
  return result;
}

function packedWorkspaceClosure(name: string): ReadonlyMap<string, PackedPackage> {
  const names = new Set<string>([name]);
  for (const current of names) {
    const manifest = packed(current).sourceManifest;
    const dependencies = {
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    };
    for (const [dependency, version] of Object.entries(dependencies)) {
      if (version.startsWith('workspace:') && packedPackages.has(dependency)) names.add(dependency);
    }
  }
  return new Map([...names].map((current) => [current, packed(current)]));
}

/** Local-plugin probes use their installed closure, not the unpublished release's default layers. */
function localPluginCatalog(consumerRoot: string): string | undefined {
  const bundled = path.join(installedPackageRoot(consumerRoot, '@agimon-ai/po-cli'), PACKAGE_CATALOG_FILE);
  if (!fs.existsSync(bundled)) return undefined;
  const catalog = JSON.parse(fs.readFileSync(bundled, 'utf8'));
  const fixture = path.join(consumerRoot, 'local-plugin-catalog.json');
  fs.writeFileSync(fixture, JSON.stringify({ ...catalog, install: [] }));
  return fixture;
}
function readPackageScripts(): Record<string, string> {
  const manifest = JSON.parse(fs.readFileSync(PACKAGE_MANIFEST_PATH, 'utf8')) as {
    scripts?: Record<string, string>;
  };
  return manifest.scripts ?? {};
}

function readPrepareWorkflow(): string {
  return fs.readFileSync(RELEASE_PREPARE_WORKFLOW_PATH, 'utf8');
}

function readReleaseWorkflow(): string {
  return fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
}

function releaseStepScript(step: string, workflow = readReleaseWorkflow()): string {
  const start = workflow.indexOf(`      ${step}\n`);
  expect(start, step).toBeGreaterThanOrEqual(0);
  const block = workflow.slice(start).split('\n      - name:')[0]!;
  const run = '        run: |\n';
  expect(block).toContain(run);
  return block.slice(block.indexOf(run) + run.length).replace(/^          /gm, '');
}

/** The relative file a packed export map names for one subpath and condition. */
function packedExportTarget(name: string, subpath: string, condition: string): string {
  const target = (packed(name).packedManifest.exports as Record<string, unknown> | undefined)?.[subpath];
  const relative =
    typeof target === 'string'
      ? condition === 'import'
        ? target
        : undefined
      : target && typeof target === 'object' && !Array.isArray(target)
        ? (target as Record<string, unknown>)[condition]
        : undefined;
  if (typeof relative !== 'string') throw new Error(`Package ${name} has no ${condition} target for ${subpath}`);
  return relative;
}

beforeAll(async () => {
  packRoot = createTemporaryRoot('dp-pack-');
  packedPackages = await packPackageMatrix(packRoot);
}, SYSTEM_HOOK_TIMEOUT_MS);

afterEach(() => {
  for (const root of runtimeRoots.splice(0)) {
    const home = path.join(root, 'home');
    // The server probes can fail before their startup try/finally.
    if (/^po-packed-(?:recovery|onboarding|web)-/u.test(path.basename(root)) && fs.existsSync(home)) {
      const require = createRequire(path.join(root, 'package.json'));
      const cli = createRequire(require.resolve('@agimon-ai/po-cli/package.json')).resolve('@agimon-ai/po-logsink/cli');
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('PO_') && !key.startsWith('LOG_SINK_')),
      );
      try {
        execFileSync(process.execPath, [cli, 'stop', '--global'], {
          cwd: home,
          env: { ...environment, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, '.po', 'agent') },
          timeout: 15_000,
          stdio: 'pipe',
        });
      } catch (error) {
        // Only the fallback cleanup can find the registry already closed by the probe.
        if (!(error instanceof Error && 'stderr' in error && String(error.stderr).includes('PO_SERVER_UNAVAILABLE')))
          throw error;
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

afterAll(() => {
  fs.rmSync(packRoot, { recursive: true, force: true });
}, SYSTEM_HOOK_TIMEOUT_MS);

describe('packed package identity and closure', () => {
  it('permits bare JavaScript scope prefixes but still rejects unresolved dependency specifiers', () => {
    const root = createTemporaryRoot('dp-content-');
    runtimeRoots.push(root);
    const candidate = { ...packed('@agimon-ai/po-web-dashboard'), unpackedRoot: root };
    const source = path.join(root, 'entry.mjs');
    fs.writeFileSync(
      source,
      `export const scope = "workspace:"; export const other = 'workspace:'; const target = "workspace:*"; export const isLink = v => v.startsWith("link:");`,
    );
    expect(unsafePackedContent(candidate)).toEqual([]);
    fs.writeFileSync(source, `export const dependencies = { "@scope/fixture": "workspace:*" };`);
    expect(unsafePackedContent(candidate)).toEqual(['@agimon-ai/po-web-dashboard:entry.mjs:"workspace:']);
    fs.writeFileSync(source, `export const dependencies = {fixture:'workspace:^'};`);
    expect(unsafePackedContent(candidate)).toEqual(["@agimon-ai/po-web-dashboard:entry.mjs:'workspace:"]);
    fs.writeFileSync(source, `export const dependencies = { fixture: "link:../fixture" };`);
    expect(unsafePackedContent(candidate)).toEqual(['@agimon-ai/po-web-dashboard:entry.mjs:"link:']);
    fs.writeFileSync(source, `export const dependencies = { fixture: "workspace:*" };`);
    fs.writeFileSync(path.join(root, 'package.json'), '{"dependencies":{"fixture":"workspace:"}}');
    expect(unsafePackedContent(candidate)).toEqual([
      '@agimon-ai/po-web-dashboard:entry.mjs:"workspace:',
      '@agimon-ai/po-web-dashboard:package.json:"workspace:',
    ]);
  });
  it('limits the legacy scope exception to the exact core runtime release-age policy', () => {
    const root = createTemporaryRoot('dp-policy-');
    runtimeRoots.push(root);
    fs.mkdirSync(path.join(root, 'dist'));
    const candidate = { ...packed('@agimon-ai/po-host-node'), unpackedRoot: root };
    const policy =
      'const RUNTIME_MIN_RELEASE_AGE_EXCLUDE = [\n"@agimon-ai/*",\n"@agiflowai/*",\n"@earendil-works/*",\n"effect"\n];';
    for (const file of ['dist/runtimePackages.cjs', 'dist/runtimePackages.mjs']) {
      const source = path.join(root, file);
      fs.writeFileSync(source, policy);
      expect(unsafePackedContent(candidate)).toEqual([]);
      for (const extra of [
        'import legacy from "@agiflowai/pkg";',
        'require("@agiflowai/pkg");',
        'import("@agiflowai/pkg");',
        'const unrelated = "@agiflowai/*";',
        policy,
        'const RUNTIME_MIN_RELEASE_AGE_EXCLUDE = [];',
      ]) {
        fs.writeFileSync(source, `${policy}\n${extra}`);
        expect(unsafePackedContent(candidate)).toContain(`@agimon-ai/po-host-node:${file}:@agiflowai/`);
      }
      fs.writeFileSync(source, policy.replace('"@earendil-works/*"', '"other"'));
      expect(unsafePackedContent(candidate)).toContain(`@agimon-ai/po-host-node:${file}:@agiflowai/`);
      fs.writeFileSync(source, policy);
      expect(unsafePackedContent({ ...candidate, entry: packed('@agimon-ai/po-cli').entry })).toContain(
        `@agimon-ai/po-cli:${file}:@agiflowai/`,
      );
      fs.renameSync(source, path.join(root, 'dist/other.mjs'));
      expect(unsafePackedContent(candidate)).toContain('@agimon-ai/po-host-node:dist/other.mjs:@agiflowai/');
      fs.rmSync(path.join(root, 'dist/other.mjs'));
    }
    fs.writeFileSync(path.join(root, 'package.json'), '{"dependencies":{"@agiflowai/pkg":"1.0.0"}}');
    expect(unsafePackedContent(candidate)).toContain('@agimon-ai/po-host-node:package.json:@agiflowai/');
  });
  it.each(PACKAGE_MATRIX)('$name preserves its publishable identity and current scope', (entry) => {
    const result = packed(entry.name);

    expect(result.sourceManifest.name).toBe(entry.name);
    expect(result.packedManifest.name).toBe(entry.name);
    expect(result.packedManifest.private).toBeUndefined();
    expect(result.packedManifest.version).toBe(result.sourceManifest.version);
    expect(result.packedManifest.keywords).toEqual(expect.arrayContaining(REQUIRED_PO_PACKAGE_KEYWORDS));
    expect(result.packedManifest.keywords).toEqual(result.sourceManifest.keywords);
    expect(packageRootIsInRepository(entry.name)).toBe(true);
    expect(path.basename(packageRootFor(entry.name))).toBe(path.basename(entry.relativeDirectory));
  });

  it('includes every runtime catalogue package in alpha releases', () => {
    const nx = JSON.parse(fs.readFileSync(path.join(REPOSITORY_ROOT, 'nx.json'), 'utf8')) as {
      release: { groups: { alpha: { projects: string[] } } };
    };
    const released = new Set(nx.release.groups.alpha.projects);
    expect(
      catalogPackages(REPOSITORY_ROOT)
        .filter(({ name }) => !released.has(name))
        .map(({ name }) => name),
    ).toEqual([]);
  });

  it.each(PACKED_TOOLING_PACKAGES)(
    '$name is public, participates in alpha releases, and preserves tooling metadata',
    ({ name, relativeDirectory }) => {
      const { sourceManifest, packedManifest, entry } = packed(name);
      expect(sourceManifest.name).toBe(name);
      expect(entry.relativeDirectory).toBe(relativeDirectory);
      expect(sourceManifest.private).toBeUndefined();
      const nx = JSON.parse(fs.readFileSync(path.join(REPOSITORY_ROOT, 'nx.json'), 'utf8')) as {
        release: { groups: { alpha: { projects: string[] } } };
      };
      expect(nx.release.groups.alpha.projects).toContain(name);
      for (const field of ['name', 'version', 'private', 'keywords', 'exports', 'bin', 'pi', 'files'] as const) {
        expect(packedManifest[field], `${name}:${field}`).toEqual(sourceManifest[field]);
      }
      for (const target of Object.values(packedManifest.bin ?? {})) {
        expect(fs.existsSync(path.join(packed(name).unpackedRoot, target)), `${name}:${target}`).toBe(true);
      }
    },
  );
  it.each([
    ['@agimon-ai/po-claude-bridge', 'packages/utils/po-claude-bridge'],
    ['@agimon-ai/po-antigravity-bridge', 'packages/utils/po-antigravity-bridge'],
  ])('releases the standalone %s without applying the native Po contract', async (name, directory) => {
    const root = createTemporaryRoot('dp-bridge-');
    runtimeRoots.push(root);
    const artifact = await packWorkspacePackage(name, directory, root);
    const nx = JSON.parse(fs.readFileSync(path.join(REPOSITORY_ROOT, 'nx.json'), 'utf8')) as {
      release: { groups: { alpha: { projects: string[] } } };
    };

    expect(nx.release.groups.alpha.projects).toContain(name);
    expect(PACKAGE_MATRIX.map((entry) => entry.name)).not.toContain(name);
    expect(artifact.packedManifest.name).toBe(name);
    expect(artifact.packedManifest.private).toBeUndefined();
    for (const field of ['version', 'exports', 'pi', 'omp', 'files'] as const) {
      expect(artifact.packedManifest[field], `${name}:${field}`).toEqual(artifact.sourceManifest[field]);
    }
    expect(artifact.packedManifest.pi).toEqual({ extensions: ['./dist/index.mjs'] });
    for (const target of [...exportedFileTargets(artifact.packedManifest), './dist/index.mjs']) {
      expect(fs.existsSync(path.join(artifact.unpackedRoot, target)), `${name}:${target}`).toBe(true);
    }
    for (const field of ['poServer', 'poWeb', 'poMcp']) expect(artifact.packedManifest[field]).toBeUndefined();
    expect(unsafePackedContent(artifact)).toEqual([]);
  });

  it(
    'installs the MCP proxy and sink from tarballs without checkout links',
    async () => {
      const consumer = createConsumerRoot('po-mcp-proxy-');
      runtimeRoots.push(consumer.root);
      const names = ['@agimon-ai/po-mcp-proxy', '@agimon-ai/po-logsink'];
      const closure = new Map(names.flatMap((name) => [...packedWorkspaceClosure(name)]));
      const install = await installLocalPackages(consumer, closure);
      expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

      const probe = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { createRequire } from 'node:module';
      import { fileURLToPath } from 'node:url';
      const name = '@agimon-ai/po-mcp-proxy';
      const resolved = fs.realpathSync(fileURLToPath(import.meta.resolve(name)));
      assert.ok(resolved.startsWith(fs.realpathSync(process.cwd()) + '/'));
      assert.equal(typeof (await import(name)).createProxyContainer, 'function');
      assert.equal(typeof createRequire(import.meta.url)(name).createProxyContainer, 'function');
    `;
      const imported = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
      expect(imported.code, imported.stderr).toBe(0);
      const cli = path.join(installedPackageRoot(consumer.root, names[0]), 'dist/cli.mjs');
      const version = await runCommand(process.execPath, [cli, '--version'], consumer.root);
      expect(version.code, version.stderr).toBe(0);
      expect(version.stdout.trim()).toBe(packed(names[0]).sourceManifest.version);
    },
    SYSTEM_HOOK_TIMEOUT_MS,
  );
  it(
    'loads the packed Node Pi foundation from ESM and CommonJS',
    async () => {
      const name = '@agimon-ai/po-pi-extension';
      const consumer = createConsumerRoot('po-packed-pi-extension-');
      runtimeRoots.push(consumer.root);
      const install = await installLocalPackages(consumer, packedWorkspaceClosure(name));
      expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);
      const probe = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const require = createRequire(import.meta.url);
      const name = '${name}';
      const server = name + '/extensions/server';
      for (const [entry, { serverPlugin }] of [
        [await import(name), await import(server)],
        [require(name), require(server)],
      ]) {
        assert.equal(typeof entry.createPiExtensionSupport, 'function');
        assert.equal(serverPlugin.name, name);
        assert.equal(serverPlugin.provides.host.length, 1);
        assert.equal(serverPlugin.provides.host[0].po.id, 'po/pi-extension-support');
      }
      const resolved = require.resolve(name + '/extensions/server');
      assert.ok(require.cache[resolved.split('/dist/')[0] + '/dist/interop/piCodingAgent.mjs']);
    `;
      const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
      expect(result.code, result.stderr).toBe(0);
    },
    SYSTEM_HOOK_TIMEOUT_MS,
  );

  it('splits frozen-commit prepare-only and publish workflows on self-hosted macOS ARM64 without in-place bumping', () => {
    const prepare = readPrepareWorkflow();
    const publish = readReleaseWorkflow();

    expect(prepare).toContain('name: Release Prepare\n');
    expect(prepare).toContain('  workflow_dispatch:');
    expect(prepare).not.toContain('  push:');
    expect(prepare).toContain('runs-on: [self-hosted, generic, macOS, ARM64]');
    expect(prepare).toContain('contents: read');
    expect(prepare).not.toContain('contents: write');
    expect(prepare).not.toContain('npm-release');
    expect(prepare).not.toContain('NPM_TOKEN');
    expect(prepare).toContain('retention-days: 90');
    expect(prepare).toContain(
      'run: node scripts/run-clean-tests.mjs pnpm nx run-many -t test-system --exclude=tag:private-app --excludeTaskDependencies --parallel=1',
    );
    expect(prepare).not.toContain('pnpm nx release prerelease');
    expect(prepare).not.toContain('Push the version commit');

    expect(publish).toContain('name: Release Publish\n');
    expect(publish).toContain('  workflow_dispatch:');
    expect(publish).not.toContain('  push:');
    expect(publish).toContain('runs-on: [self-hosted, generic, macOS, ARM64]');
    expect(publish).toContain('contents: write');
    expect(publish).toContain('id-token: write');
    expect(publish).toContain('actions: read');
    expect(publish).toContain('name: npm-release');
    expect(publish).toContain('candidate_run_id:');
    expect(publish).toContain('expected_artifact_id:');
    expect(publish).toContain('expected_artifact_digest:');
    expect(publish).toContain('expected_manifest_sha256:');
    expect(publish).not.toContain('pnpm nx release prerelease');
    expect(publish).not.toContain('Push the version commit');
    expect(publish).not.toContain('pnpm build');
    expect(publish).not.toMatch(/vitest run|test:e2e|gh pr create/);
    expect(publish).toContain('if: always()');
    expect(publish).toContain('rm -f "${NPM_CONFIG_USERCONFIG}"');
  });

  it('validates and tests before uploading candidate artifacts and verifies before publishing retained tarballs', () => {
    const prepare = readPrepareWorkflow();
    const prepareSteps = [
      'uses: ./.github/actions/setup-monorepo',
      'run: pnpm build',
      'run: pnpm typecheck',
      'run: pnpm lint',
      '- name: Prepare immutable candidate bundle',
      '- name: Require a new Po CLI version when the catalogue changes',
      '- name: Verify candidate bundle integrity before upload',
      'run: node scripts/run-clean-tests.mjs pnpm nx run-many -t test-system --exclude=tag:private-app --excludeTaskDependencies --parallel=1',
      '- name: Upload verified candidate bundle',
      '- name: Print out-of-band approval tuple',
    ];
    let previous = -1;
    for (const step of prepareSteps) {
      const position = prepare.indexOf(step);
      expect(position, step).toBeGreaterThan(previous);
      previous = position;
    }
    expect(prepare).not.toContain('po-container-runtime-linux-');

    const publish = readReleaseWorkflow();
    const publishSteps = [
      'uses: ./.github/actions/setup-monorepo',
      '- name: Verify prepared candidate run and artifact',
      '- name: Download verified candidate bundle',
      '- name: Verify downloaded candidate bundle',
      '- name: Enforce anti-rollback guard on alpha and latest',
      '- name: Select the versions that are missing from the registry',
      'npm publish "${CANDIDATE_DIR}/${filename}" --tag alpha \\',
      '- name: Reconcile every release version with the alpha tag',
      'npm publish "${tarball}" --tag alpha ||',
      '- name: Verify every Po package catalogue pin resolves on the registry',
      '- name: Tag the published versions',
      '- name: Promote the published versions to latest',
    ];
    previous = -1;
    for (const step of publishSteps) {
      const position = publish.indexOf(step);
      expect(position, step).toBeGreaterThan(previous);
      previous = position;
    }
    expect(publish).not.toContain('po-container-runtime-linux-');
  });

  it.each([
    {
      step: 'Require a new Po CLI version when the catalogue changes',
      workflow: 'prepare' as const,
      suffix: 'is new',
      selection: false,
    },
    {
      step: 'Select the versions that are missing from the registry',
      workflow: 'publish' as const,
      suffix: 'will be published',
      selection: true,
    },
  ])('treats only HTTP 404 as absence in $step', async ({ step, workflow, suffix, selection }) => {
    const script = releaseStepScript(
      `- name: ${step}`,
      workflow === 'prepare' ? readPrepareWorkflow() : readReleaseWorkflow(),
    );
    const root = createTemporaryRoot('release-lookup');
    try {
      const mocks = `
        node() {
          if [[ "$1" == '-p' ]]; then echo 1.2.3; elif [[ "$1" == '-e' ]]; then return 2; else printf '@agimon-ai/po-cli\\t1.2.3\\n'; fi
        }
        curl() {
          [[ "\${!#}" == "$NPM_REGISTRY/@agimon-ai/po-cli/1.2.3" ]] || return 64
          printf '%s' "$HTTP_CODE"
          return "$CURL_EXIT"
        }
      `;
      for (const { http, exit } of [
        { http: 404, exit: 0 },
        { http: 503, exit: 0 },
        { http: 0, exit: 28 },
      ]) {
        const result = await runCommand('bash', ['-c', `${mocks}\n${script}`], root, {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_ENV: path.join(root, 'github-env'),
          NPM_REGISTRY: 'https://registry.npmjs.org',
          HTTP_CODE: String(http),
          CURL_EXIT: String(exit),
        });
        expect(result.code, result.stderr || result.stdout).toBe(http === 404 ? 0 : exit || 1);
        if (http === 404) {
          expect(result.stdout).toContain(suffix);
          if (selection) {
            expect(fs.readFileSync(path.join(root, 'github-env'), 'utf8')).toBe('PUBLISH_PROJECTS=@agimon-ai/po-cli\n');
            fs.rmSync(path.join(root, 'github-env'));
          }
        } else {
          expect(result.stdout).not.toContain(suffix);
          expect(fs.existsSync(path.join(root, 'github-env'))).toBe(false);
          if (http === 503) expect(result.stdout).toContain('HTTP 503');
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { step: 'Require commit is ancestor of origin/main', workflow: 'prepare' as const },
    { step: 'Require commit is ancestor of origin/main', workflow: 'publish' as const },
    { step: 'Select the versions that are missing from the registry', workflow: 'publish' as const },
    { step: 'Tag the published versions', workflow: 'publish' as const, candidate: true },
    { step: 'Promote the published versions to latest', workflow: 'publish' as const },
  ])('aborts $workflow: $step when its input command fails', async ({ step, workflow, candidate }) => {
    const mocks = `
      git() {
        if [[ "$*" == "-c credential.helper= -c credential.helper=!gh auth git-credential fetch --quiet origin refs/heads/main" ]]; then return 0; fi
        if [[ "$1" == merge-base ]]; then echo 'not an ancestor' >&2; return 7; fi
        echo "UNEXPECTED git $*"; return 99
      }
      node() {
        if [[ "$1" == '-e' ]]; then return 2; fi
        printf '@agimon-ai/po-cli\\t1.2.3\\n'; echo 'inventory failed' >&2; return 7
      }
      curl() { echo 'UNEXPECTED curl'; return 99; }
      npm() { echo "UNEXPECTED npm $*"; return 99; }
    `;
    const script = releaseStepScript(
      `- name: ${step}`,
      workflow === 'prepare' ? readPrepareWorkflow() : readReleaseWorkflow(),
    );
    const root = createTemporaryRoot('release-input-failure');
    try {
      if (candidate) fs.writeFileSync(path.join(root, 'candidate-manifest.json'), '{}');
      const result = await runCommand('bash', ['-c', `${mocks}\n${script}`], root, {
        ...process.env,
        RUNNER_TEMP: root,
        CANDIDATE_DIR: candidate ? root : '',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_ENV: path.join(root, 'github-env'),
        NPM_REGISTRY: 'https://registry.npmjs.org',
        NODE_AUTH_TOKEN: 'mock-only',
      });
      expect(result.code, result.stderr || result.stdout).toBe(7);
      expect(result.stdout).not.toContain('UNEXPECTED');
      expect(fs.existsSync(path.join(root, 'github-env'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { visibleAfter: 12, publishExit: 1, registryStatus: 0, succeeds: true },
    { visibleAfter: 12, publishExit: 0, registryStatus: 0, succeeds: true },
    { visibleAfter: 0, publishExit: 0, registryStatus: 0, succeeds: true },
    { visibleAfter: 0, publishExit: 0, registryStatus: 0, metadataError: 'E404', succeeds: true },
    { visibleAfter: 0, publishExit: 0, registryStatus: 0, metadataError: 'E403', succeeds: false },
    { visibleAfter: 100, publishExit: 1, registryStatus: 0, succeeds: false },
    { visibleAfter: 100, publishExit: 0, registryStatus: 503, succeeds: false },
  ])(
    'reconciles in parallel ($visibleAfter rounds, publish $publishExit, registry $registryStatus, metadata $metadataError)',
    async (scenario) => {
      const script = releaseStepScript('- name: Reconcile every release version with the alpha tag');
      const root = createTemporaryRoot('release-reconcile');
      try {
        // Shell functions shadow every network command. A publish acknowledgement
        // or staged conflict is not availability, and alpha starts on the old version.
        const mocks = `
        round=0
        node() {
          if [[ "$1" == '-e' ]]; then command node "$@"; return; fi
          for ((package = 1; package <= 9; package += 1)); do printf '@agimon-ai/test-%s\\t0.0.1-alpha.91\\tagimon-ai-test-%s-0.0.1-alpha.91.tgz\\n' "$package" "$package"; done
        }
        sleep() { round=$((round + 1)); echo "SLEEP $1"; }
        curl() {
          local specifier="\${!#}"
          local package="\${specifier%/*}"
          package="\${package##*/}"
          printf 'START view %s\\n' "$specifier" >> "$RUNNER_TEMP/events"
          if ((round == 0)); then
            touch "$RUNNER_TEMP/started-$package"
            local started spin
            for ((spin = 0; spin < 200; spin += 1)); do
              started=("$RUNNER_TEMP"/started-*)
              if ((\${#started[@]} >= 4)); then break; fi
              command sleep 0.01
            done
          fi
          command sleep 0.01
          printf 'END view %s\\n' "$specifier" >> "$RUNNER_TEMP/events"
          if [[ "$package" == test-1 && "$REGISTRY_STATUS" != 0 && "$round" == 1 ]]; then
            echo "$REGISTRY_STATUS"
          elif [[ "$package" != test-8 && "$package" != test-9 ]] && ((round < VISIBLE_AFTER)); then
            echo 404
          else
            echo 200
          fi
        }
        npm() {
          if [[ "$1" == publish ]]; then
            echo "PUBLISH $*"
            if [[ "$PUBLISH_EXIT" == 1 ]]; then
              echo 'HTTP 409 Cannot publish over previously staged version' >&2
            fi
            return "$PUBLISH_EXIT"
          fi
          local specifier="$2"
          if [[ "$1" == dist-tag ]]; then specifier="$3"; fi
          local package="\${specifier#@agimon-ai/}"
          package="\${package%@*}"
          local status=0
          printf 'START %s %s\\n' "$1" "$2" >> "$RUNNER_TEMP/events"
          if [[ "$1" == view && "$3" == dist-tags.alpha ]]; then
            if [[ "$package" == test-9 && -n "$METADATA_ERROR" ]] && ((round < 2)); then
              printf '{"error":{"code":"%s"}}\\n' "$METADATA_ERROR"
              status=1
            elif [[ "$package" == test-9 || -f "$RUNNER_TEMP/retagged-$package" ]]; then
              echo '"0.0.1-alpha.91"'
            else
              echo '"0.0.1-alpha.90"'
            fi
          elif [[ "$1" == dist-tag && "$2" == add ]]; then
            echo "RETAG $package"
            touch "$RUNNER_TEMP/retagged-$package"
          else
            echo "Unexpected npm call: $*" >&2
            status=2
          fi
          printf 'END %s %s\\n' "$1" "$2" >> "$RUNNER_TEMP/events"
          return "$status"
        }
      `;
        const result = await runCommand('bash', ['-c', `${mocks}\n${script}`], REPOSITORY_ROOT, {
          ...process.env,
          RUNNER_TEMP: root,
          CANDIDATE_DIR: path.join(root, 'candidate-bundle'),
          NODE_AUTH_TOKEN: 'mock-only',
          NPM_REGISTRY: 'https://registry.npmjs.org',
          VISIBLE_AFTER: String(scenario.visibleAfter),
          PUBLISH_EXIT: String(scenario.publishExit),
          REGISTRY_STATUS: String(scenario.registryStatus),
          METADATA_ERROR: scenario.metadataError ?? '',
        });
        expect(result.code, result.stderr || result.stdout).toBe(scenario.succeeds ? 0 : 1);
        if (scenario.registryStatus !== 0) {
          expect(result.stdout).toContain(`HTTP ${scenario.registryStatus} for @agimon-ai/test-1@0.0.1-alpha.91`);
          expect(result.stdout).toContain('A reconciliation worker failed; withholding tags and latest.');
          expect(result.stdout).not.toContain('Every release version is on the registry under the alpha tag.');
          expect(result.stdout).not.toContain('PUBLISH ');
          return;
        }
        if (scenario.metadataError === 'E403') {
          expect(result.stderr).toContain('E403');
          expect(result.stdout).toContain('A reconciliation worker failed; withholding tags and latest.');
          expect(result.stdout).not.toContain('PUBLISH ');
          return;
        }
        const publishes = result.stdout.match(/^PUBLISH .+$/gm) ?? [];
        expect(publishes).toHaveLength(scenario.visibleAfter === 0 ? 0 : 7);
        if (publishes.length > 0) {
          // npm rejects provenance from the private source repository.
          expect(publishes.every((line) => line.includes('--tag alpha') && !line.includes('--provenance'))).toBe(true);
          const publishedNames = publishes
            .map((line) => line.match(/agimon-ai-(test-\d+)-0\.0\.1-alpha\.91\.tgz/)?.[1] ?? '')
            .sort((left, right) => left.localeCompare(right));
          expect(publishedNames).toEqual(Array.from({ length: 7 }, (_, index) => `test-${index + 1}`));
        }
        let active = 0;
        let maximum = 0;
        const events = fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n');
        for (const event of events) {
          active += event.startsWith('START ') ? 1 : -1;
          maximum = Math.max(maximum, active);
          expect(active, event).toBeGreaterThanOrEqual(0);
          expect(active, event).toBeLessThanOrEqual(4);
        }
        expect(active).toBe(0);
        expect(maximum).toBe(4);
        expect(
          events.filter((event) => event === 'START view https://registry.npmjs.org/@agimon-ai/test-9/0.0.1-alpha.91'),
        ).toHaveLength(scenario.metadataError === 'E404' ? 3 : 1);
        expect(result.stdout).toContain('RETAG test-8');
        expect(result.stdout).not.toContain('RETAG test-9');
        if (scenario.succeeds) {
          expect(result.stdout).toContain('Every release version is on the registry under the alpha tag.');
          for (let index = 1; index <= 7; index += 1) expect(result.stdout).toContain(`RETAG test-${index}`);
        } else {
          expect(result.stdout.match(/^SLEEP 60$/gm)).toHaveLength(60);
          expect(result.stdout).toContain('7 package(s) missing from the alpha tag after 61 attempts');
          expect(result.stdout).not.toContain('Every release version is on the registry under the alpha tag.');
          for (let index = 1; index <= 7; index += 1) expect(result.stdout).not.toContain(`RETAG test-${index}`);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('offers 3D Studio independently without installing it by default', () => {
    const outDir = createTemporaryRoot('dp-studio-catalog-');
    runtimeRoots.push(outDir);
    const catalog = writePackageCatalog({ root: REPOSITORY_ROOT, outDir });
    const name = '@agimon-ai/po-template-3d';
    const version = packed(name).packedManifest.version;
    expect(catalog.install).not.toContain(name);
    expect(catalog.packages[name].version).toBe(version);
    expect(catalog.pluginCatalog.layers.filter((layer) => layer.packages.some((item) => item.name === name))).toEqual([
      expect.objectContaining({ id: 'template-3d', packages: [{ name, version }] }),
    ]);
  });

  it('ships a package catalogue whose pins equal the packed packages', () => {
    const cli = packed('@agimon-ai/po-cli');
    const catalogPath = path.join(cli.unpackedRoot, PACKAGE_CATALOG_FILE);
    if (!fs.existsSync(catalogPath)) {
      // Only the release writes the catalogue; it requires it before packing.
      expect(process.env.PO_REQUIRE_PACKAGE_CATALOG, `${PACKAGE_CATALOG_FILE} is missing`).not.toBe('1');
      return;
    }
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as {
      packages: Record<string, { archive?: string; version?: string }>;
      install: string[];
    };
    const sourceVersions = Object.fromEntries(
      catalogPackages(REPOSITORY_ROOT).map((entry) => [entry.name, entry.version]),
    );

    expect(Object.fromEntries(Object.entries(catalog.packages).map(([name, entry]) => [name, entry.version]))).toEqual(
      sourceVersions,
    );
    for (const [name, entry] of Object.entries(catalog.packages)) {
      expect(entry.archive, name).toBeUndefined();
      const packedPackage = packedPackages.get(name);
      if (packedPackage) expect(entry.version, name).toBe(packedPackage.packedManifest.version);
    }
    expect(catalog.install.filter((name) => !Object.hasOwn(catalog.packages, name))).toEqual([]);
  });

  it('releases the CLI whenever a catalogue package releases, and the umbrella whenever either of its packages does', async () => {
    const root = createTemporaryRoot('release-filter');
    try {
      const select = async (affected: readonly string[]): Promise<string> => {
        const file = path.join(root, 'affected.json');
        fs.writeFileSync(file, JSON.stringify(affected));
        const result = await runCommand('node', ['scripts/filter-release-projects.mjs', file], REPOSITORY_ROOT);
        expect(result.code, result.stderr).toBe(0);
        return result.stdout.trim();
      };

      expect((await select(['@agimon-ai/po-help'])).split(',')).toEqual([
        '@agimon-ai/po',
        '@agimon-ai/po-cli',
        '@agimon-ai/po-help',
      ]);
      expect((await select(['@agimon-ai/po-cli'])).split(',')).toEqual(['@agimon-ai/po', '@agimon-ai/po-cli']);
      expect((await select(['@agimon-ai/po-web'])).split(',')).toContain('@agimon-ai/po');
      expect(await select(['not-a-release-project'])).toBe('');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { missing: 'none', succeeds: true },
    { missing: '@agimon-ai/po-help', succeeds: false },
  ])('withholds tags when a catalogue pin does not resolve ($missing)', async ({ missing, succeeds }) => {
    const workflow = readReleaseWorkflow();
    const start = workflow.indexOf(CATALOG_PIN_STEP);
    const reconcile = workflow.indexOf('- name: Reconcile every release version with the alpha tag');
    const end = workflow.indexOf('- name: Tag the published versions', start);
    expect(reconcile).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(reconcile);
    expect(end).toBeGreaterThan(start);
    const script = releaseStepScript(CATALOG_PIN_STEP);
    const root = createTemporaryRoot('release-catalogue');
    try {
      const catalogDirectory = path.join(root, 'packages/cli/po-cli/dist/catalog');
      fs.mkdirSync(catalogDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(catalogDirectory, 'index.json'),
        JSON.stringify({
          version: 1,
          packages: {
            '@agimon-ai/po-core': { version: '1.0.0', dependencies: [] },
            '@agimon-ai/po-help': { version: '1.2.3', dependencies: ['@agimon-ai/po-core'] },
          },
          install: ['@agimon-ai/po-help'],
        }),
      );
      const mocks = `
        npm() {
          if [[ "$1" == view && "$2" == "$MISSING@"* ]]; then return 1; fi
          [[ "$1" == view ]]
        }
      `;
      const result = await runCommand('bash', ['-c', `${mocks}\n${script}`], root, {
        ...process.env,
        MISSING: missing,
      });

      expect(result.code, result.stderr || result.stdout).toBe(succeeds ? 0 : 1);
      expect(result.stdout).toContain('@agimon-ai/po-core@1.0.0 resolves on the registry.');
      if (!succeeds)
        expect(result.stdout).toContain('pins @agimon-ai/po-help@1.2.3, which the registry cannot resolve');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['malformed JSON', 'empty catalogue', 'invalid pin'])('withholds tags for %s', async (scenario) => {
    const root = createTemporaryRoot('release-invalid-catalogue');
    try {
      const catalogDirectory = path.join(root, 'packages/cli/po-cli/dist/catalog');
      fs.mkdirSync(catalogDirectory, { recursive: true });
      const packages =
        scenario === 'empty catalogue'
          ? {}
          : { '@agimon-ai/po-core': { version: '1.0.0' }, '@agimon-ai/po-help': { version: 'latest' } };
      fs.writeFileSync(
        path.join(catalogDirectory, 'index.json'),
        scenario === 'malformed JSON' ? '{' : JSON.stringify({ packages }),
      );
      const mock = `npm() { echo 'UNEXPECTED npm'; return 99; }`;
      const script = releaseStepScript(CATALOG_PIN_STEP);
      const result = await runCommand('bash', ['-c', `${mock}\n${script}`], root);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/SyntaxError|Empty Po package catalogue|Invalid Po package catalogue pin/);
      expect(result.stdout).not.toContain('UNEXPECTED');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('packs every owned workspace runtime dependency instead of falling through to npm', () => {
    const missing = [...packedPackages.values()].flatMap(({ sourceManifest: manifest }) => {
      const name = manifest.name;
      const dependencies = {
        ...manifest.dependencies,
        ...manifest.optionalDependencies,
        ...manifest.peerDependencies,
      };
      return Object.entries(dependencies)
        .filter(([dependency, version]) => version.startsWith('workspace:') && !packedPackages.has(dependency))
        .map(([dependency]) => `${name} -> ${dependency}`);
    });

    expect(missing).toEqual([]);
    const po = packed('@agimon-ai/po-cli');
    expect(po.packedManifest.dependencies?.['@agimon-ai/po-blocker']).toBeDefined();
    expect(po.packedManifest.dependencies?.['@agimon-ai/po-wake']).toBeDefined();
    expect(packedWorkspaceClosure('@agimon-ai/po-cli').has('@agimon-ai/po-blocker')).toBe(true);
    expect(packedWorkspaceClosure('@agimon-ai/po-cli').has('@agimon-ai/po-wake')).toBe(true);
  });

  it.each([...PACKAGE_MATRIX, ...PACKED_TOOLING_PACKAGES])(
    '$name contains only declared files and resolvable exports',
    (entry) => {
      const result = packed(entry.name);
      const files = listPackageFiles(result.unpackedRoot);
      const exportTargets = exportedFileTargets(result.packedManifest);

      expect(filesOutsideAllowlist(result.packedManifest, files)).toEqual([]);
      expect(files.some((file) => file.includes('extensions/po'))).toBe(false);
      expect(files.some((file) => /(?:bootstrap\.native|nativeGraph|native\.manifest)/u.test(file))).toBe(false);
      expect(result.packedManifest.exports).not.toHaveProperty('./extensions/po');
      for (const target of exportTargets) {
        expect(packedExportTargetExists(result.unpackedRoot, files, target), `${entry.name} is missing ${target}`).toBe(
          true,
        );
      }
      expect(unsafePackedContent(result)).toEqual([]);
      expect(packageManifestText(result)).not.toMatch(/(?:workspace:|link:|packages[\\/]rigs)/);
    },
  );

  it.each(PACKAGE_MATRIX)('$name matches the frozen packed export, condition, and bin baseline', (entry) => {
    const manifest = packed(entry.name).packedManifest;
    const baseline = PACKAGE_COMPATIBILITY_BASELINE[entry.name];
    if (!baseline) throw new Error(`Missing compatibility baseline for ${entry.name}`);

    expect(exportConditions(manifest.exports)).toEqual(baseline.exports);
    expect(manifest.exports ?? {}).toEqual(baseline.exportTargets);
    expect(manifest.bin ?? {}).toEqual(baseline.bin);
    const metadata = (manifest.poServer as { migrations?: unknown } | undefined)?.migrations;
    expect(metadata).toEqual(
      ownsMigrations(entry.name)
        ? {
            version: 2,
            namespaces: [{ prefix: sanitizePluginDbPrefix(entry.name), dialects: ['sqlite', 'postgres'] }],
            models: expect.arrayContaining([
              { name: expect.any(String), contract: expect.stringMatching(/^[0-9a-f]{64}$/u) },
            ]),
            dialects: Object.fromEntries(
              ['sqlite', 'postgres'].map((dialect) => [
                dialect,
                {
                  models: expect.stringMatching(new RegExp(`^\\./dist/.*models\\.${dialect}\\.mjs$`, 'u')),
                  migrations: expect.stringMatching(new RegExp(`^\\./dist/.*migrations\\.${dialect}\\.mjs$`, 'u')),
                  checksums: expect.arrayContaining([expect.stringMatching(/^[0-9a-f]{64}$/u)]),
                },
              ]),
            ),
          }
        : undefined,
    );
    for (const target of Object.values(baseline.bin)) {
      expect(fs.existsSync(path.join(packed(entry.name).unpackedRoot, target))).toBe(true);
    }
  });

  it('never publishes, copies, or moves a package while creating the gate artifacts', () => {
    const workflow = readPrepareWorkflow();
    const sourceDirectories = PACKAGE_MATRIX.map((entry) => packageRootFor(entry.name));

    expect(sourceDirectories).toHaveLength(PACKAGE_MATRIX.length);
    expect(sourceDirectories.every((directory) => fs.existsSync(directory))).toBe(true);
    expect(workflow).not.toMatch(/publish-package|pnpm publish|npm publish/);
    expect(FORBIDDEN_PACK_CONTENT).not.toContain('publish');
  });
});

describe('packed CLI crash recovery', () => {
  it.each([
    { name: 'restores a killed worker but leaves gracefully stopped sessions dormant', signal: undefined },
    { name: 'resumes a YAML run after SIGKILL without repeating its completed job', signal: 'SIGKILL' },
    { name: 'resumes a YAML run after clean SIGTERM without repeating its completed job', signal: 'SIGTERM' },
  ])(
    '$name',
    async ({ signal }) => {
      const consumer = createConsumerRoot('po-packed-recovery-');
      runtimeRoots.push(consumer.root);
      // The probe imports effect directly, so the strict pnpm consumer must declare it.
      fs.writeFileSync(
        consumer.packageJsonPath,
        JSON.stringify({
          private: true,
          type: 'module',
          dependencies: { effect: packed('@agimon-ai/po-core').packedManifest.dependencies?.effect },
        }),
      );
      const install = await installLocalPackages(
        consumer,
        new Map([
          ...packedWorkspaceClosure('@agimon-ai/po-cli'),
          ...(signal === undefined ? [] : packedWorkspaceClosure('@agimon-ai/po-workflow')),
        ]),
      );
      expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

      // Only installed public bins and HTTP contracts run in this isolated consumer.
      const probe = `
      import assert from 'node:assert/strict';
      import { execFileSync, spawn } from 'node:child_process';
      import { once } from 'node:events';
      import fs from 'node:fs';
      import { createServer } from 'node:http';
      import { createServer as createHttpsServer } from 'node:https';
      import net from 'node:net';
      import { DatabaseSync } from 'node:sqlite';
      import path from 'node:path';
      import { fileURLToPath } from 'node:url';
      import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
      import { Effect } from 'effect';
      import {
        createNodePlatform, NodePlatformLive, NodeWebSecurityCryptoLive, openNodeSqliteDatabase,
      } from '@agimon-ai/po-host-node';
      import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
      import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
      import { createPoDb, PO_DB_FILE } from '@agimon-ai/po-db';
      import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
      import { createDevProxyStoreAsync, createRemoteAccessStoreAsync, createRemoteRuntime, defaultRemoteStateDir } from '@agimon-ai/po-remote';
      const root = process.cwd();
      const restartSignal = ${JSON.stringify(signal ?? null)};
      const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PO_') && !key.startsWith('LOG_SINK_')));
      const home = path.join(root, 'home');
      fs.mkdirSync(home);
      const env = { ...environment, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, '.po', 'agent') };
      // Installed remote contract only: no cloudflared process or external network.
      const remoteHome = path.join(root, 'remote-home');
      let launches = 0;
      const remotePlatform = createNodePlatform();
      const remoteFiles = remotePlatform.env(remoteHome);
      const remoteOptions = { path: remotePlatform.path, stateDir: defaultRemoteStateDir(remotePlatform.path, remoteHome, {}) };
      const remoteRuntime = async () => createRemoteRuntime({
        asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
        path: createNodePlatform().path,
        hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
        webSecurityCrypto: NodeWebSecurityCryptoLive,
        createRemoteServer: (onRequest, tls) => (tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest)),
        remoteAccessStore: await createRemoteAccessStoreAsync(remoteFiles, remoteOptions, BACKGROUND_CONTEXT),
        devProxyStore: await createDevProxyStoreAsync(remoteFiles, remoteOptions, BACKGROUND_CONTEXT),
        homeDirectory: remoteHome, registrationToken: 'fixture-registration',
        bundleTrust: () => undefined, onNotice: () => undefined,
        forward: async () => Response.json({ error: 'unexpected forwarding' }, { status: 500 }),
        acceptProtocol: () => false,
        launchTunnel: async ({ acceptOrigin }) => {
          launches += 1;
          acceptOrigin?.('https://recovery.example.com');
          return { ok: true, publicOrigin: 'https://recovery.example.com', stop: async () => undefined };
        },
      });
      const named = { kind: 'named', hostname: 'recovery.example.com', tokenFile: '/fixture/private-token' };
      const original = await remoteRuntime();
      let recovered;
      try {
        await original.remote.updateSettings({ tunnel: named });
        const deadline = Date.now() + 60000;
        assert.deepEqual(await original.restoreTunnel({ hostname: named.hostname, closesAt: deadline }), { ok: true });
        const intent = original.tunnelIntent();
        assert.deepEqual(intent, { hostname: named.hostname, closesAt: deadline });
        await original.close();
        recovered = await remoteRuntime();
        assert.deepEqual(await recovered.restoreTunnel(intent), { ok: true });
        await recovered.remote.updateSettings({ autoCloseEnabled: false });
        assert.deepEqual(recovered.tunnelIntent(), intent, 'recovery must not extend the deadline or expose credentials');
        assert.equal(launches, 2);
      } finally {
        await original.close();
        await recovered?.close();
      }
      const cliRoot = path.dirname(fileURLToPath(import.meta.resolve('@agimon-ai/po-cli/package.json')));
      assert.ok(fs.realpathSync(cliRoot).startsWith(fs.realpathSync(root) + '/'));
      execFileSync(process.execPath, [path.join(cliRoot, 'dist/bin/cli.mjs'), 'init'], { env, cwd: root });
      const wakeTable = '${sanitizePluginDbPrefix('@agimon-ai/po-wake')}_deadlines';
      const wakeDbFile = path.join(poHomeDirectory(home, env, path), ...PO_DB_FILE);
      if (!restartSignal) {
        fs.mkdirSync(path.dirname(wakeDbFile), { recursive: true });
        const db = createPoDb({ database: await openNodeSqliteDatabase(wakeDbFile) });
        try {
          const manifest = import.meta.resolve('@agimon-ai/po-wake/package.json');
          const { migrations: dist } = JSON.parse(fs.readFileSync(new URL(manifest), 'utf8')).poServer.migrations.dialects.sqlite;
          const { default: [wake] } = await import(new URL(dist, manifest));
          await db.migrate(wake.prefix, wake.migrations, { ownerPackage: '@agimon-ai/po-wake' });
          await db.database.run("INSERT INTO " + wakeTable + " (workspace_id, session_id, slot, at, request_id) VALUES ('old', 'bot', 'routine', ?, 'old-request')",
            Date.now() + 86400000);
        } finally {
          await db.close();
        }
      }
      fs.writeFileSync(path.join(globalPoConfigDirectory(home, undefined, createNodePlatform().path), 'presets.yaml'),
        'defaultPreset: bare\\npreset:\\n  bare:\\n    description: Packed recovery smoke.\\n    layers: ' +
        (restartSignal ? '[workflow]\\nlayers:\\n  workflow:\\n    packages: ["@agimon-ai/po-workflow"]\\n' : '[]\\n'));
      const agentDir = path.join(home, '.po', 'agent');
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { unused: {
        baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'unused', models: [{ id: 'unused' }]
      } } }));
      fs.appendFileSync(path.join(globalPoConfigDirectory(home, undefined, createNodePlatform().path), 'config.yaml'), '\\nmodels:\\n  default: unused/unused\\n');
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      const socket = net.createServer();
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
      const port = socket.address().port;
      await new Promise((resolve) => socket.close(resolve));
      const url = 'http://127.0.0.1:' + port;
      const tokenFile = path.join(root, 'auth-token');
      fs.writeFileSync(tokenFile, 'packed-recovery-token', { mode: 0o600 });
      const intent = path.join(agentDir, 'server', 'recycle.json');
      let child;
      let output = '';
      let startupResponse = '';
      let recoveryState = async () => ({});
      let checkpoint = { stage: 'startup', signal: restartSignal };
      const redactText = (text) => String(text).replaceAll('packed-recovery-token', '[REDACTED]');
      const waitFor = async (check, timeoutMs = 30000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await check()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const panes = new Set();
        const evidence = fs.readdirSync(home, { recursive: true })
          .filter((file) => file.endsWith('/engine.log') || file.endsWith('/progress.ndjson'))
          .flatMap((file) => {
            try {
              const text = fs.readFileSync(path.join(home, file), 'utf8');
              if (file.endsWith('/progress.ndjson')) {
                for (const line of text.slice(0, text.lastIndexOf('\\n')).split('\\n').filter(Boolean)) {
                  const event = JSON.parse(line);
                  if (event.ref?.kind === 'pane' && typeof event.ref.id === 'string') panes.add(event.ref.id);
                }
              }
              return [file + '\\n' + text];
            } catch (error) {
              if (error.code === 'ENOENT') return []; // A stage move removed the listed path.
              return [file + ': ' + String(error)];
            }
          }).join('\\n');
        const markers = Object.fromEntries(['job-a-count', 'job-b-count'].map((file) => {
          const marker = path.join(root, file);
          return [file, fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : null];
        }));
        const snapshots = await Promise.all([...panes].map((target) => new Promise((resolve) => {
          const socket = net.createConnection(target);
          let text = '';
          const finish = (result) => { clearTimeout(timer); socket.destroy(); resolve({ target, result }); };
          const timer = setTimeout(() => finish('snapshot timed out after 2000ms'), 2000);
          socket.on('error', (error) => finish(String(error)));
          socket.on('connect', () => socket.write(JSON.stringify({ op: 'snapshot' }) + '\\n'));
          socket.on('data', (chunk) => { text += chunk; if (text.includes('\\n')) finish(text.trim()); });
        })));
        throw new Error('Packed recovery condition timed out: ' + redactText(output) + String.fromCharCode(10) + redactText(evidence) + String.fromCharCode(10) +
          redactText(JSON.stringify({ runner: env.RUNNER_NAME, checkpoint, startupResponse, markers, snapshots, recovery: await recoveryState() })));
      };
      const api = (target, init = {}) => fetch(url + target, { ...init,
        headers: { authorization: 'Bearer packed-recovery-token', 'content-type': 'application/json' },
        signal: init.signal ?? AbortSignal.timeout(2000) });
      const waitForStartup = async () => {
        startupResponse = '';
        // Cold packed startup on a busy host can take longer than the recovery condition itself.
        await waitFor(async () => {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error('Packed recovery server exited before readiness (' +
              (child.signalCode ?? child.exitCode) + '): ' + output);
          }
          try {
            const response = await api('/api/workspaces');
            startupResponse = response.status + ': ' + await response.text();
            return response.ok;
          } catch (error) {
            startupResponse = String(error) + (error.cause ? ': ' + String(error.cause) : '');
            return false;
          }
        }, 60000);
      };
      const start = async () => {
        // A no-argument launch now saves a dormant session. Recovery needs a live harness.
        child = spawn(process.execPath, [path.join(cliRoot, 'dist/bin/serve.mjs'), '--auth-token-file', tokenFile,
          '--web', String(port), '--', '--preset', 'bare'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (data) => { output += data; });
        child.stderr.on('data', (data) => { output += data; });
        await waitForStartup();
      };
      const killWorkerAndWaitForStartup = async () => {
        const worker = Number(execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim());
        assert.ok(worker > 0, 'supervisor owns one worker');
        const outputOffset = output.length;
        process.kill(worker, 'SIGKILL');
        await waitFor(async () => output.includes('restarting it', outputOffset));
        await waitForStartup();
      };
      const stop = async () => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
        try { await exited; } finally { clearTimeout(timer); }
      };
      process.once('SIGTERM', () => { void stop().finally(() => process.exit(1)); });
      try {
        await start();
        if (!restartSignal) {
          const db = new DatabaseSync(wakeDbFile, { readOnly: true });
          try {
            const row = db.prepare("SELECT request_id, origin FROM " + wakeTable + " WHERE slot = 'routine'").get();
            assert.equal(row?.request_id, 'old-request', 'the seeded wake request survives packed startup');
            assert.equal(row.origin, null, 'packed startup preserves the unset origin');
          } finally {
            db.close();
          }
        }
        assert.equal((await fetch(url + '/api/workspaces')).status, 401, 'no unauthenticated recovery API');
        const { workspaces } = await (await api('/api/workspaces')).json();
        const sessions = async () => (await (await api('/api/workspaces/' + encodeURIComponent(workspaces[0].id) + '/sessions')).json()).sessions;
        const initial = await sessions();
        assert.equal(initial.length, 1, 'explicit preset launch creates exactly one session');
        const sessionId = initial[0].id;
        assert.ok(!initial[0].dormant);
        if (restartSignal) {
          const firstMarker = path.join(root, 'job-a-count');
          const secondMarker = path.join(root, 'job-b-count');
          const workflowPath = path.join(workspace, 'restart.yaml');
          fs.writeFileSync(workflowPath, [
            'name: Packed restart',
            'sessionConfig:',
            '  preset: bare',
            'on:',
            '  workflow_dispatch:',
            'jobs:',
            '  a:',
            '    steps:',
            '      - run: |',
            '          count=$(cat "' + firstMarker + '" 2>/dev/null || echo 0)',
            '          echo $((count + 1)) > "' + firstMarker + '"',
            '  b:',
            '    needs: a',
            '    steps:',
            '      - run: |',
            '          count=$(cat "' + secondMarker + '" 2>/dev/null || echo 0)',
            '          echo $((count + 1)) > "' + secondMarker + '"',
            '          if [ "$count" = 0 ]; then sleep 60; fi',
            '',
          ].join('\\n'));
          const launched = await api('/api/workspaces/' + encodeURIComponent(workspaces[0].id) +
            '/sessions/' + encodeURIComponent(sessionId) + '/plugins/workflow/launch', {
              method: 'POST', body: JSON.stringify({ workflowPath, name: 'packed-restart' }),
              signal: AbortSignal.timeout(30000),
            });
          const launch = await launched.json();
          assert.ok(launched.ok && !launch.isError, JSON.stringify(launch));
          // Run state lives in po/db; each row's state carries the run record.
          const records = () => {
            const database = path.join(home, '.po', 'db', 'po.sqlite');
            if (!fs.existsSync(database)) return [];
            // SQLite can briefly hold the WAL recovery lock on the replacement worker's first write.
            const db = new DatabaseSync(database, { readOnly: true, timeout: 1000 });
            try {
              return db.prepare('SELECT state FROM agimon_ai_po_workflo_032657d5_runs').all().map((row) => JSON.parse(row.state).record);
            } catch (error) {
              if (/no such table/.test(String(error))) return []; // The workflow package has not migrated yet.
              throw error;
            } finally {
              db.close();
            }
          };
          const launchedRunId = typeof launch.runId === 'string'
            ? launch.runId
            : typeof launch.record?.runId === 'string'
              ? launch.record.runId
              : undefined;
          let running;
          let completedRun;
          recoveryState = async () => {
            const allRuns = records();
            const matchedRuns = running
              ? allRuns.filter((run) => run.runKey === running.runKey && run.workspace === running.workspace)
              : [];
            return {
              expectedRun: running
                ? { runId: running.runId, runKey: running.runKey, workspace: running.workspace, owner: running.env?.PO_SESSION_ID }
                : launchedRunId
                  ? { runId: launchedRunId, owner: sessionId }
                  : null,
              matchedRuns: matchedRuns.map(({ runId, runKey, stage, outcome, pid, env: runEnv, resume, failureReason, exitCode, stoppedByUser }) => ({
                runId, runKey, stage, outcome, pid, owner: runEnv?.PO_SESSION_ID, resume, failureReason, exitCode, stoppedByUser,
              })),
              runs: allRuns.map(({ runId, runKey, stage, outcome, pid, env: runEnv, resume, errorMessage, failureReason, exitCode, stoppedByUser }) => ({
                runId, runKey, stage, outcome, pid, owner: runEnv?.PO_SESSION_ID, resume, errorMessage: errorMessage ? redactText(errorMessage) : undefined, failureReason, exitCode, stoppedByUser,
              })),
              sessions: await sessions().then((entries) => entries.map(({ id, dormant, sessionProvenance }) => ({
                id, dormant, sessionProvenance,
              }))).catch((error) => redactText(error)),
            };
          };
          checkpoint = { stage: 'awaiting-interruptible-job', signal: restartSignal, sessionId, launchedRunId: launchedRunId ?? null };
          await waitFor(async () => {
            if (!fs.existsSync(secondMarker)) return false;
            const match = records().find((run) =>
              run.stage === 'running' &&
              run.env?.PO_SESSION_ID === sessionId &&
              (launchedRunId === undefined || run.runId === launchedRunId),
            );
            if (!match) return false;
            running = match;
            return true;
          });
          assert.ok(running?.runId, 'running record must have runId');
          assert.ok(running?.runKey, 'running record must have runKey');
          assert.equal(running.env?.PO_SESSION_ID, sessionId, 'running record must belong to launching session');
          if (launchedRunId !== undefined) {
            assert.equal(running.runId, launchedRunId, 'running record must match launched runId');
          }
          assert.equal(fs.readFileSync(firstMarker, 'utf8').trim(), '1');
          checkpoint = {
            stage: 'pre-restart',
            signal: restartSignal,
            sessionId,
            runId: running.runId,
            runKey: running.runKey,
            workspace: running.workspace,
            firstCount: fs.readFileSync(firstMarker, 'utf8').trim(),
            secondCount: fs.readFileSync(secondMarker, 'utf8').trim(),
          };
          if (restartSignal === 'SIGKILL') {
            await killWorkerAndWaitForStartup();
          } else {
            await stop();
            assert.notEqual(child.signalCode, 'SIGKILL', 'shutdown must finish cleanly');
            await start();
          }
          checkpoint = { ...checkpoint, stage: 'awaiting-recovery-completion' };
          await waitFor(async () => {
            const match = records().find((run) =>
              run.runKey === running.runKey &&
              run.workspace === running.workspace &&
              run.env?.PO_SESSION_ID === sessionId &&
              run.stage === 'completed' &&
              run.outcome === 'success',
            );
            if (!match) return false;
            completedRun = match;
            return true;
          });
          assert.equal(completedRun.runKey, running.runKey, 'completed record must match launched runKey');
          assert.equal(completedRun.workspace, running.workspace, 'completed record must match launched workspace');
          assert.equal(fs.readFileSync(firstMarker, 'utf8').trim(), '1', 'completed job must not repeat');
          assert.equal(fs.readFileSync(secondMarker, 'utf8').trim(), '2', 'interrupted job must repeat');
          console.log('packed workflow restart passed: ' + restartSignal);
        } else {
          await waitFor(async () => fs.existsSync(intent) && JSON.parse(fs.readFileSync(intent)).unfinishedOnly);
          const live = JSON.parse(fs.readFileSync(intent));
          assert.equal(live.kind, 'live');
          assert.deepEqual(live.sessionIds, []);
          await killWorkerAndWaitForStartup();
          await waitFor(async () => {
            try { return (await sessions()).some((session) => session.id === sessionId && session.dormant); }
            catch { return false; }
          });
          assert.equal((await fetch(url + '/api/workspaces')).status, 401, 'restart preserves auth');
          assert.deepEqual((await sessions()).map((session) => session.id), [sessionId], 'unclean boot must not create an extra launch session');
          await stop();
          assert.equal(fs.existsSync(intent), false, 'normal quit removes live intent');
          await start();
          const clean = await sessions();
          assert.ok(clean.some((session) => session.id === sessionId && session.dormant), 'normal quit must not auto-restore');
          assert.equal(clean.filter((session) => session.id !== sessionId && !session.dormant).length, 1, 'clean startup creates a fresh launch session');
          console.log('packed recovery smoke passed');
        }
      } finally {
        try {
          if (child && child.exitCode === null && child.signalCode === null) {
            const logsink = fileURLToPath(import.meta.resolve('@agimon-ai/po-logsink/cli'));
            execFileSync(process.execPath, [logsink, 'stop', '--global'], { cwd: home, env, timeout: 15000 });
          }
        } finally {
          await stop();
        }
      }
    `;
      const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
      expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
      expect(result.stdout).toContain(
        signal ? 'packed workflow restart passed: ' + signal : 'packed recovery smoke passed',
      );
    },
    SYSTEM_HOOK_TIMEOUT_MS * 2,
  );
});

const ONBOARDING_WORKSPACE_PROMPT = 'Audit the docs folder for stale pages.';
const ONBOARDING_HOME_PROMPT = 'Check on the team and start a writer.';
const ONBOARDING_BRIEF = 'Write the docs index page from the audit notes.';
const ONBOARDING_STARTED_NAME = 'docs-writer';

/** The text of one chat-completions message, whether it is a string or a list of parts. */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) =>
      part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : '',
    )
    .join('');
}

function userTexts(request: ModelRequest): string[] {
  return request.messages.filter((message) => message.role === 'user').map((message) => messageText(message.content));
}

function toolResults(request: ModelRequest): string[] {
  return request.messages.filter((message) => message.role === 'tool').map((message) => messageText(message.content));
}

/** Every session shares one model, so each reply is chosen by what the request carries. */
function onboardingReply(request: ModelRequest) {
  const users = userTexts(request);
  if (users.some((text) => text.includes(ONBOARDING_HOME_PROMPT))) {
    const tools = toolResults(request).length;
    const codeMode = request.toolNames.includes('exec');
    const canList = codeMode || request.toolNames.includes('intercom');
    if (tools === 0 && canList)
      return {
        toolCalls: [
          {
            id: 'members-1',
            name: codeMode ? 'exec' : 'intercom',
            arguments: codeMode ? { code: 'return await sessions.list();' } : { action: 'members' },
          },
        ],
      };
    if (tools === (canList ? 1 : 0))
      return {
        toolCalls: [
          {
            id: 'start-1',
            name: request.toolNames.includes('exec') ? 'exec' : 'start_session',
            arguments: request.toolNames.includes('exec')
              ? {
                  code: `return await sessions.start(${JSON.stringify({ name: ONBOARDING_STARTED_NAME, brief: ONBOARDING_BRIEF })});`,
                }
              : { name: ONBOARDING_STARTED_NAME, brief: ONBOARDING_BRIEF },
          },
        ],
      };
    return { content: 'The writer is on it.' };
  }
  if (users.some((text) => text.includes(ONBOARDING_BRIEF))) return { content: 'Starting the index page.' };
  return { content: 'Noted.' };
}

describe('packed coordinator onboarding', () => {
  it.for([
    { name: 'Team fallback', team: true, codeMode: false, marketplace: false },
    { name: 'no Team or code mode', team: false, codeMode: false, marketplace: false },
    { name: 'code mode without Team', team: false, codeMode: true, marketplace: false },
    { name: 'published curated install into a fresh session', team: false, codeMode: false, marketplace: true },
  ])(
    'onboards a fresh home coordinator and starts briefed sessions: $name',
    { timeout: SYSTEM_HOOK_TIMEOUT_MS * 3 },
    async ({ team, codeMode, marketplace }, test) => {
      // Requires release-generated catalog pins whose archives are actually published.
      if (marketplace && process.env.PO_MARKETPLACE_PUBLISHED !== '1') test.skip();
      const layers = ['goal', ...(team ? ['team'] : []), ...(codeMode ? ['codemode'] : [])];
      const model = await startScriptedModel(onboardingReply);
      try {
        const consumer = createConsumerRoot('po-packed-onboarding-');
        runtimeRoots.push(consumer.root);
        const install = await installLocalPackages(
          consumer,
          new Map([
            ...packedWorkspaceClosure('@agimon-ai/po-cli'),
            ...layers.flatMap((layer) => [...packedWorkspaceClosure(`@agimon-ai/po-${layer}`)]),
          ]),
        );
        expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

        // Installed bins, HTTP routes and the session protocol only, as the onboarding Ready step drives them.
        const probe = `
      import assert from 'node:assert/strict';
      import { execFileSync, spawn } from 'node:child_process';
      import { once } from 'node:events';
      import fs from 'node:fs';
      import net from 'node:net';
      import path from 'node:path';
      import { fileURLToPath } from 'node:url';
      import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
      import { createNodePlatform } from '@agimon-ai/po-host-node';
      import { createProtocolClient, createTextLink, PoSessionContract } from '@agimon-ai/po-core/sessionProtocol';
      import { createStartSessionTool as sessionStart } from '@agimon-ai/po-network';
      import * as network from '@agimon-ai/po-network';
      import * as session from '@agimon-ai/po-session';
      import * as mesh from '@agimon-ai/po-mesh';
      assert.equal(typeof mesh.applyRoster, 'function');
      assert.equal(typeof session.createCoordinatorService, 'function');
      assert.equal('applyRoster' in network, false);
      assert.equal('createStartSessionTool' in session, false);
      for (const entry of ['server', 'web', 'native']) {
        await assert.rejects(import('@agimon-ai/po-session/extensions/' + entry), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
      }
      if (${team}) {
        const { createStartSessionTool: teamStart } = await import('@agimon-ai/po-team/coordinatorSessions');
        assert.equal(teamStart, sessionStart, 'the published Team start tool uses Network');
      }
      const root = process.cwd();
      const modelUrl = ${JSON.stringify(model.baseUrl)};
      const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PO_') && !key.startsWith('LOG_SINK_')));
      const home = path.join(root, 'home');
      fs.mkdirSync(home);
      const env = { ...environment, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(home, '.po', 'agent') };
      const cliRoot = path.dirname(fileURLToPath(import.meta.resolve('@agimon-ai/po-cli/package.json')));
      if (${marketplace}) {
        const catalogFile = path.join(cliRoot, 'dist/catalog/index.json');
        const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
        const layer = catalog.pluginCatalog.layers.find(layer => layer.id === 'image-gen');
        assert.ok(layer?.packages.every(member => member.version && member.integrity), 'release pins required');
        // Do not preinstall catalog features in this fixture: prove the marketplace supplies a missing layer.
        catalog.install = [];
        fs.writeFileSync(catalogFile, JSON.stringify(catalog));
      }
      execFileSync(process.execPath, [path.join(cliRoot, 'dist/bin/cli.mjs'), 'init'], { env, cwd: root });
      const poHome = globalPoConfigDirectory(home, undefined, createNodePlatform().path);
      const seededConfig = fs.readFileSync(path.join(poHome, 'config.yaml'), 'utf8');
      assert.match(seededConfig, /^web:\\n  template: po-template-elegant$/m, 'init seeds the Elegant template');
      const seededPresets = fs.readFileSync(path.join(poHome, 'presets.yaml'), 'utf8');
      assert.match(seededPresets, /^defaultPreset: copilot$/m, 'init seeds Copilot as the default preset');
      assert.doesNotMatch(seededPresets, /^  (assistant|marketing):$/m, 'starter Pos do not get their own presets');
      // Limit the installed layer packages to those exercised by this case.
      fs.writeFileSync(path.join(poHome, 'presets.yaml'), [
        'defaultPreset: bare',
        'preset:',
        '  bare:',
        '    description: Packed onboarding default.',
        '    layers: []',
        '  crew:',
        '    description: Packed onboarding bundle mode.',
        '    layers: ${JSON.stringify(layers)}',
        ${JSON.stringify(layers.length ? 'layers:' : 'layers: {}')},
        ...${JSON.stringify(layers.flatMap((layer) => [`  ${layer}:`, `    packages: ["@agimon-ai/po-${layer}"]`]))},
        '',
      ].join('\\n'));
      const agentDir = path.join(home, '.po', 'agent');
      fs.mkdirSync(agentDir, { recursive: true });
      const scriptedModel = (id) => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
      fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { scripted: {
        baseUrl: modelUrl, api: 'openai-completions', apiKey: 'scripted-test',
        models: [scriptedModel('default-model'), scriptedModel('coordinator-model')],
      } } }));
      fs.appendFileSync(path.join(poHome, 'config.yaml'), '\\nmodels:\\n  default: scripted/default-model\\n');
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      execFileSync('git', ['init', '-q'], { cwd: workspace });
      const socket = net.createServer();
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
      const port = socket.address().port;
      await new Promise((resolve) => socket.close(resolve));
      const url = 'http://127.0.0.1:' + port;
      const token = 'packed-onboarding-token';
      const tokenFile = path.join(root, 'auth-token');
      fs.writeFileSync(tokenFile, token, { mode: 0o600 });
      let child;
      let client;
      let output = '';
      const waitFor = async (check, what) => {
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
          const value = await check();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error('Packed onboarding timed out waiting for ' + what + ': ' + output);
      };
      const api = (target, init = {}) => fetch(url + target, { ...init,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        signal: init.signal ?? AbortSignal.timeout(30000) });
      const json = async (response, status, what) => {
        const text = await response.text();
        assert.equal(response.status, status, what + ': ' + text);
        return JSON.parse(text);
      };
      const stop = async () => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
        try { await exited; } finally { clearTimeout(timer); }
      };
      process.once('SIGTERM', () => { void stop().finally(() => process.exit(1)); });
      try {
        child = spawn(process.execPath, [path.join(cliRoot, 'dist/bin/serve.mjs'), '--auth-token-file', tokenFile,
          '--web', String(port)], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (data) => { output += data; });
        child.stderr.on('data', (data) => { output += data; });
        await waitFor(async () => {
          try { return (await api('/api/workspaces')).ok; } catch { return false; }
        }, 'the server');
        const workspaces = async () => (await json(await api('/api/workspaces'), 200, 'workspaces')).workspaces;
        const sessionsOf = async (id) =>
          (await json(await api('/api/workspaces/' + encodeURIComponent(id) + '/sessions'), 200, 'sessions')).sessions;

        if (${marketplace}) {
          const target = path.join(home, '.po/runtime/node_modules/@agimon-ai/po-image-gen/package.json');
          assert.equal(fs.existsSync(target), false, 'curated package starts uninstalled');
          const presets = await json(await api('/api/settings/presets'), 200, 'preset read');
          const install = await json(await api('/api/plugins/marketplace/installs', { method: 'POST',
            body: JSON.stringify({ layer: 'image-gen', scope: 'host', name: 'crew', expectedHash: presets.hash }) }), 202, 'curated install');
          const operation = await waitFor(async () => {
            const result = await json(await api('/api/plugins/marketplace/installs/' + install.id), 200, 'install status');
            return ['succeeded', 'failed', 'cancelled'].includes(result.state) && result;
          }, 'curated install result');
          assert.equal(operation.state, 'succeeded', JSON.stringify(operation));
          assert.equal(operation.membershipCommitted, true);
          assert.ok(fs.existsSync(target), 'curated archive installed');
        }
        // Ready step 1: the agent's profile, on the global plugin mount.
        const created = await waitFor(async () => {
          const response = await api('/api/plugins/profile/profiles', { method: 'POST',
            body: JSON.stringify({ alias: 'mira', displayName: 'Mira', preset: 'friendly' }) });
          if (response.status === 404 || response.status === 503) return false;
          return json(response, 201, 'profile create');
        }, 'the profile route');
        assert.ok(created, 'profile created');
        assert.ok(fs.existsSync(path.join(home, '.po', 'agents', 'mira', 'profile.md')), 'profile written under ~/.po/agents');

        // Ready step 2: the bundle's preset, written with the hash it read.
        const settings = await json(await api('/api/settings?repoRoot='), 200, 'settings read');
        const hashes = (settings.config ?? settings).hashes;
        assert.equal(typeof hashes?.host, 'string', JSON.stringify(settings));
        await json(await api('/api/settings/value', { method: 'PUT', body: JSON.stringify({ repoRoot: '', scope: 'host',
          keyPath: ['selection', 'preset'], value: 'crew', expectedHash: hashes.host }) }), 200, 'preset write');

        // Ready step 3: the home coordinator, safe to ask for twice.
        const coordinatorRequest = { method: 'POST', signal: AbortSignal.timeout(120000),
          body: JSON.stringify({ profile: 'mira', name: 'mira', model: 'scripted/coordinator-model' }) };
        const homeCoordinator = await json(await api('/api/coordinators/home', coordinatorRequest), 200, 'home coordinator');
        assert.equal(homeCoordinator.created, true);
        assert.equal(typeof homeCoordinator.sessionId, 'string');
        const again = await json(await api('/api/coordinators/home', { ...coordinatorRequest, signal: AbortSignal.timeout(120000) }),
          200, 'home coordinator again');
        assert.deepEqual(again, { sessionId: homeCoordinator.sessionId, created: false });

        const general = (await workspaces()).find((entry) => entry.kind === 'session');
        assert.ok(general, 'the home coordinator lives in the general workspace');
        const homeSession = (await sessionsOf(general.id)).find((session) => session.id === homeCoordinator.sessionId);
        assert.ok(homeSession, 'home coordinator listed in the general workspace');
        assert.equal(homeSession.sessionProvenance, 'coordinator');
        assert.equal(homeSession.profile?.name, 'mira');
        assert.equal(homeSession.name, 'mira');
        if (${marketplace}) {
          const images = await api('/api/workspaces/' + general.id + '/sessions/' + homeSession.id + '/plugins/image-gen/artifacts');
          assert.equal(images.status, 200, 'new session resolves the newly installed layer API: ' + await images.text());
        }

        // Adding a workspace does not create a coordinator when Home already exists.
        const project = path.join(root, 'docs-site');
        fs.mkdirSync(project);
        execFileSync('git', ['init', '-q'], { cwd: project });
        const admitted = await json(await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ root: project }),
          signal: AbortSignal.timeout(60000) }), 201, 'workspace admit');
        const projectId = admitted.workspace.id;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        assert.deepEqual(await sessionsOf(projectId), [], 'Home does not auto-create a workspace coordinator');
        // An explicit request still creates one with the same persona.
        await json(await api('/api/coordinators', { method: 'POST',
          body: JSON.stringify({ workspaceId: projectId }) }), 200, 'workspace coordinator create');
        const projectSessions = await waitFor(async () => {
          const sessions = await sessionsOf(projectId);
          return sessions.length > 0 && sessions;
        }, 'the workspace coordinator');
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const settled = await sessionsOf(projectId);
        assert.equal(settled.length, 1, 'exactly one session in the new workspace: ' + JSON.stringify(settled));
        assert.equal(settled[0].id, projectSessions[0].id);
        assert.equal(settled[0].name, 'mira-docs-site');
        assert.equal(settled[0].sessionProvenance, 'coordinator');
        assert.equal(settled[0].profile?.name, 'mira');
        const workspaceCoordinator = settled[0].id;

        // Turns go over the session protocol, the way the dashboard sends them.
        client = createProtocolClient({ name: 'packed-onboarding', openLink: async () => {
          const ws = new WebSocket(url.replace('http', 'ws') + '/api/ws?token=' + token);
          const textPort = createTextLink({ send: (text) => ws.send(text), close: () => ws.close() });
          ws.addEventListener('message', (event) =>
            textPort.deliver(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')));
          ws.addEventListener('close', () => textPort.ended('closed'));
          await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', reject, { once: true });
          });
          return textPort.link;
        } });
        await client.connect();
        const prompt = async (sessionId, text) => {
          const ref = await client.get(PoSessionContract, { sessionId });
          try { await ref.prompt({ text, waitFor: 'settled' }); } finally { ref.release(); }
        };
        await prompt(workspaceCoordinator, ${JSON.stringify(ONBOARDING_WORKSPACE_PROMPT)});
        await prompt(homeCoordinator.sessionId, ${JSON.stringify(ONBOARDING_HOME_PROMPT)});

        // The started session lands in the coordinator's own workspace, unparented, and runs its brief.
        let generalSessions = [];
        const started = await waitFor(async () => (generalSessions = await sessionsOf(general.id))
          .find((session) => session.name === ${JSON.stringify(ONBOARDING_STARTED_NAME)} && session.lastSettledAt), 'the briefed session')
          .catch((error) => { throw new Error(error.message + '\\nGeneral sessions: ' + JSON.stringify(generalSessions)); });
        assert.notEqual(started.id, homeCoordinator.sessionId);
        assert.equal(started.parentSessionId, undefined, 'a started session has no parent');
        assert.equal(started.sessionProvenance, undefined);
        assert.equal(started.everPrompted, true);
        console.log('PACKED_ONBOARDING ' + JSON.stringify({ home: homeCoordinator.sessionId, workspaceCoordinator, started: started.id }));
      } finally {
        try {
          client?.dispose();
          if (child && child.exitCode === null && child.signalCode === null) {
            const logsink = fileURLToPath(import.meta.resolve('@agimon-ai/po-logsink/cli'));
            execFileSync(process.execPath, [logsink, 'stop', '--global'], { cwd: home, env, timeout: 15000 });
          }
        } finally {
          await stop();
        }
      }
    `;
        const result = await runCommand(
          process.execPath,
          ['--input-type=module', '-e', probe],
          consumer.root,
          process.env,
          SYSTEM_HOOK_TIMEOUT_MS * 2,
        );
        const modelLog = model.requests.map((request) => ({
          model: request.model,
          tools: request.toolNames,
          users: userTexts(request).map((text) => text.slice(0, 200)),
          toolResults: toolResults(request).map((text) => text.slice(0, 600)),
        }));
        expect(result.code, `${result.stderr}\n${result.stdout}\nModel: ${JSON.stringify(modelLog, null, 1)}`).toBe(0);
        const ids = JSON.parse(/PACKED_ONBOARDING (\{.*\})/u.exec(result.stdout)?.[1] ?? '{}') as Record<
          string,
          string
        >;
        expect(ids.home).toBeTypeOf('string');

        const homeRequests = model.requests.filter((request) =>
          userTexts(request).some((text) => text.includes(ONBOARDING_HOME_PROMPT)),
        );
        // Assert the configured surface, not whichever interface happened to load.
        const canList = team || codeMode;
        expect(homeRequests).toHaveLength(canList ? 3 : 2);
        for (const request of homeRequests) {
          expect(request.model).toBe('coordinator-model');
          expect(request.toolNames.includes('intercom')).toBe(team);
          expect(request.toolNames.includes('exec')).toBe(codeMode);
          expect(request.toolNames.includes('start_session')).toBe(!codeMode);
        }
        if (canList) {
          const members = homeRequests.find((request) => toolResults(request).length === 1);
          const membersResult = toolResults(members!)[0] ?? '';
          expect(membersResult).toContain('mira-docs-site');
          expect(membersResult).toContain(ids.workspaceCoordinator);
          // Team enriches membership with prompt previews; Session's list exposes status only.
          if (team) expect(membersResult).toContain(ONBOARDING_WORKSPACE_PROMPT);
        }
        const startIndex = canList ? 1 : 0;
        const startResult =
          toolResults(homeRequests.find((request) => toolResults(request).length === startIndex + 1)!)[startIndex] ??
          '';
        expect(startResult).toContain(ids.started);

        // The host sent the brief as the started session's first prompt. This install has no Goal, so the
        // session reads the brief behind the command it did not run.
        const briefRequests = model.requests.filter(
          (request) =>
            !userTexts(request).some((text) => text.includes(ONBOARDING_HOME_PROMPT)) &&
            userTexts(request).some((text) => text.includes(ONBOARDING_BRIEF)),
        );
        expect(briefRequests.length).toBeGreaterThanOrEqual(1);
        expect(userTexts(briefRequests[0]!)).toContain(`[goal]
${ONBOARDING_BRIEF}`);
        expect(briefRequests[0]!.model).toBe('default-model');
      } finally {
        await model.close();
      }
    },
  );
});

describe('packed browser tooling contract', () => {
  it('packs browser assets without exposing the CLI contract', () => {
    const artifact = packed(BROWSE_TOOL_PACKAGE);
    const files = listPackageFiles(artifact.unpackedRoot);
    const exports = artifact.packedManifest.exports ?? {};

    expect(artifact.sourceManifest.name).toBe(BROWSE_TOOL_PACKAGE);
    expect(artifact.packedManifest.name).toBe(BROWSE_TOOL_PACKAGE);
    expect(artifact.packedManifest.private).toBeUndefined();
    expect(artifact.packedManifest.bin).toBeUndefined();
    expect(exports).not.toHaveProperty('./cli');
    expect(files.filter((file) => BROWSE_CLI_ARTIFACT_PATTERN.test(file))).toEqual([]);
    for (const asset of BROWSE_EXTENSION_ASSETS) {
      expect(fs.existsSync(path.join(artifact.unpackedRoot, asset)), asset).toBe(true);
    }
  });

  it(
    'resolves the root and Playwright stub through ESM and CommonJS while retaining browser APIs',
    async () => {
      const consumer = createConsumerRoot('po-browse-tool-');
      runtimeRoots.push(consumer.root);
      const install = await installLocalPackages(consumer, packedWorkspaceClosure(BROWSE_TOOL_PACKAGE));
      expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

      const packageName = JSON.stringify(BROWSE_TOOL_PACKAGE);
      const stubName = JSON.stringify(`${BROWSE_TOOL_PACKAGE}/stubs/playwright-test`);
      const probe = `
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        const require = createRequire(import.meta.url);
        const esmRoot = await import(${packageName});
        const esmStub = await import(${stubName});
        const cjsRoot = require(${packageName});
        const cjsStub = require(${stubName});
        for (const api of [
          'browseOptionsFromEnv',
          'createBrowseRuntime',
          'createBoundBrowserRuntime',
          'createExtensionLink',
          'createSessionView',
          'callBrowseTool',
          'shutdownBrowseRuntime',
          'livePage',
          'readBrowseSettings',
          'runWithOwner',
          'StdioTransportHandler',
          'StreamableHttpTransportHandler',
          'createServer',
          'ExtensionLinkTokens',
          'redactLinkTokens',
        ]) {
          assert.equal(typeof esmRoot[api], 'function', api + ' ESM');
          assert.equal(typeof cjsRoot[api], 'function', api + ' CommonJS');
        }
        for (const api of ['customScriptAuthoringPrompt', 'generateCustomScriptAuthoringPrompt']) {
          assert.equal(esmRoot[api], undefined, api + ' ESM');
          assert.equal(cjsRoot[api], undefined, api + ' CommonJS');
        }
        await assert.rejects(() => import(${JSON.stringify(`${BROWSE_TOOL_PACKAGE}/cli`)}), {
          code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
        });
        assert.equal(typeof esmStub.test, 'function');
        assert.equal(typeof cjsStub.test, 'function');
      `;
      const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
      expect(result.code, result.stderr).toBe(0);
    },
    SYSTEM_HOOK_TIMEOUT_MS,
  );
});

describe('packed user plugin approval', () => {
  it.each(['pnpm', 'npm'] as const)(
    'measures the plugin with pnpm but refuses a flat npm build (%s)',
    async (installer) => {
      const consumer = createConsumerRoot('po-packed-plugin-');
      runtimeRoots.push(consumer.root);
      const core = packed('@agimon-ai/po-core').packedManifest;
      fs.writeFileSync(
        consumer.packageJsonPath,
        JSON.stringify({
          private: true,
          dependencies: { effect: core.dependencies?.effect, tsdown: '0.23.1', typescript: '7.0.2' },
        }),
      );
      const build = await packWorkspacePackage('@agimon-ai/po-build', 'packages/core/po-build', consumer.root);
      const closure = new Map([
        ...packedWorkspaceClosure('@agimon-ai/po-cli'),
        ...packedWorkspaceClosure('@agimon-ai/po-preset'),
        ...packedWorkspaceClosure('@agimon-ai/po-codemode'),
        ['@agimon-ai/po-build', build],
      ]);
      const install = await installLocalPackages(consumer, closure, 'packed plugin closure', undefined, installer);
      expect(install.code, install.stderr || install.stdout).toBe(0);
      const home = path.join(consumer.root, 'home');
      const poHome = path.join(home, '.po');
      const workspace = path.join(consumer.root, 'workspace');
      const plugin = path.join(workspace, 'sample-plugin');
      const routes = path.join(plugin, 'src/extensions/workspaces/sessions/(backend)');
      fs.mkdirSync(routes, { recursive: true });
      fs.mkdirSync(poHome, { recursive: true });
      fs.mkdirSync(path.join(workspace, '.po'));
      fs.writeFileSync(path.join(poHome, 'presets.yaml'), 'defaultPreset: bare\npreset:\n  bare: []\nlayers: {}\n');
      fs.writeFileSync(
        path.join(workspace, '.po/presets.yaml'),
        'layers:\n  sample:\n    packages: [./sample-plugin]\n',
      );
      fs.writeFileSync(
        path.join(plugin, 'package.json'),
        JSON.stringify({
          name: 'sample-plugin',
          private: true,
          version: '0.0.0',
          type: 'module',
          files: ['dist'],
          exports: { './extensions/server': './dist/extensions/server.mjs', './package.json': './package.json' },
          dependencies: { '@agimon-ai/po-core': core.version, effect: core.dependencies?.effect },
          scripts: { build: 'tsdown' },
          poServer: { entry: './generated/server.ts', dist: './dist/extensions/server.mjs', scopes: ['session'] },
        }),
      );
      fs.writeFileSync(
        path.join(plugin, 'tsdown.config.ts'),
        'import { poExtension } from "@agimon-ai/po-build/tsdown";\nexport default poExtension();\n',
      );
      fs.writeFileSync(
        path.join(plugin, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2023',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
          },
          include: ['src', 'generated'],
        }),
      );
      fs.writeFileSync(
        path.join(routes, 'root.server.ts'),
        'import { Effect } from "effect";\nimport { defineRoot } from "@agimon-ai/po-core/pluginAbi";\nexport default defineRoot(Effect.succeed({ value: "sample" }), { id: "sample-plugin/root" });\n',
      );
      const environment = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('PO_') && !key.startsWith('LOG_SINK_')),
        ),
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: path.join(poHome, 'agent'),
        PO_PACKAGE_CATALOG: localPluginCatalog(consumer.root),
        PATH: `${path.join(consumer.root, 'node_modules/.bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      };
      const cliRoot = installedPackageRoot(consumer.root, '@agimon-ai/po-cli');
      const sync = await runCommand(
        process.execPath,
        [path.join(cliRoot, 'dist/bin/cli.mjs'), 'sync', '--skip-artifact-builds'],
        workspace,
        environment,
      );
      expect(sync.code, `${sync.stdout}\n${sync.stderr}`).toBe(0);
      const probe = `
        import assert from 'node:assert/strict';
        import path from 'node:path';
        import { fileURLToPath, pathToFileURL } from 'node:url';
        import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
        import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
        import { createNodePlatform } from '@agimon-ai/po-host-node';
        import { PoServerScope, createPoServerHost } from '@agimon-ai/po-core/serverPlugin';
        import { serverPlugin as codemode } from '@agimon-ai/po-codemode/extensions/server';
        import { serverPlugin as preset } from '@agimon-ai/po-preset/extensions/server';
        const internal = (name, entry) => import(pathToFileURL(path.join(
          path.dirname(fileURLToPath(import.meta.resolve(name + '/package.json'))), 'dist', entry,
        )).href);
        const { createBundlerService } = await internal('@agimon-ai/po-cli', 'src/builders/server/bundlerService.mjs');
        const { HeadlessHost } = await internal('@agimon-ai/po-core', 'src/systems/main/adapters/headlessHost.mjs');
        const cwd = path.resolve('workspace');
        const homeDirectory = process.env.HOME;
        const environment = process.env;
        const platform = createNodePlatform({ homeDirectory });
        const bundler = createBundlerService({ homeDirectory, environment, files: platform.env(cwd), onNotice: console.error });
        const installed = [codemode, preset].map((plugin) => ({
          plugin, declaration: {
            packageName: plugin.name, entry: './generated/server.ts', module: './dist/extensions/server.mjs',
            scopes: ['session'], owners: [{ preset: 'bare', layer: 'default' }],
          },
        }));
        const candidates = [...await bundler.packageEntries(cwd), ...installed.map(({ declaration }) => declaration)];
        const selection = { preset: 'bare', activeLayers: [], domains: [] };
        const scope = await PoServerScope.open('session');
        const sessionId = 'packed-plugin';
        const host = createPoServerHost({
          scope: 'session',
          context: { scope: 'session', sessionId, cwd, homeDirectory, environment, onNotice: console.error },
          mountChannel: () => ({ mounted: true, dispose() {} }),
        });
        await scope.serve({ platform, host });
        const agent = new HeadlessHost(scope, {
          candidates, selection, extensionLayers: () => ['sample'],
          context: (selection) => ({
            sessionId, cwd, repoRoot: cwd, homeDirectory, environment, selection,
            client: { notify() {}, setStatus() {}, request: async () => undefined },
            session: { getMessages: () => [], getEntries: () => [], appendCustomEntry: async () => undefined },
          }),
          applyTools() {}, applyResources() {},
        });
        await scope.bind(PoHeadlessHost, agent);
        try {
          await scope.install(installed);
          agent.setAvailableSources(installed.map(({ declaration }) => declaration.packageName));
          await agent.select({});
          const namespace = scope.resolve(PO_CODEMODE_CONTRACT)?.list().find(({ name }) => name === 'extensions');
          assert.ok(namespace, 'extensions did not register');
          const bound = namespace.bind({ sessionId, caller: 'main', signal: new AbortController().signal, onDispose() {} });
          const approvable = ${installer === 'pnpm'};
          const offers = await bound.list();
          const offer = { layer: 'sample', packages: ['sample-plugin'], active: false, approvable };
          if (approvable) {
            assert.deepEqual(offers, [offer]);
          } else {
            const unavailableReason = offers[0]?.unavailableReason;
            assert.match(unavailableReason, /cannot pin an exact build of sample-plugin.*po sync/u);
            assert.deepEqual(offers, [{ ...offer, unavailableReason }]);
          }
          if (!approvable) await assert.rejects(bound.enable({ layer: 'sample' }), /its exact build cannot be approved/u);
        } finally {
          await agent.close();
          await scope.dispose();
          host.dispose();
        }
      `;
      const result = await runCommand(
        process.execPath,
        ['--input-type=module', '-e', probe],
        consumer.root,
        environment,
      );
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
    SYSTEM_HOOK_TIMEOUT_MS * 2,
  );

  it(
    'runs the user-plugin flow with lint, trust, persisted approval, rebuild invalidation, and command registration',
    async () => {
      const consumer = createConsumerRoot('po-step9-user-plugin-');
      runtimeRoots.push(consumer.root);
      fs.writeFileSync(consumer.packageJsonPath, JSON.stringify({ private: true, dependencies: { tsdown: '0.23.1' } }));
      const build = await packWorkspacePackage('@agimon-ai/po-build', 'packages/core/po-build', consumer.root);
      const closure = new Map([
        ...packedWorkspaceClosure('@agimon-ai/po-cli'),
        ...packedWorkspaceClosure('@agimon-ai/po-preset'),
        ...packedWorkspaceClosure('@agimon-ai/po-codemode'),
        ...packedWorkspaceClosure('@agimon-ai/po-lint'),
        ...packedWorkspaceClosure('@agimon-ai/vibe-lint-plugin-po-extension'),
        ...packedWorkspaceClosure('@agimon-ai/po-scaffold'),
        ...packedWorkspaceClosure('@agimon-ai/po-approval'),
        ...packedWorkspaceClosure('@agimon-ai/po-help'),
        ['@agimon-ai/po-build', build],
      ]);
      const install = await installLocalPackages(consumer, closure, 'step 9 user plugin closure', undefined, 'pnpm');
      expect(install.code, install.stderr || install.stdout).toBe(0);

      const home = path.join(consumer.root, 'home');
      const poHome = path.join(home, '.po');
      const workspace = path.join(consumer.root, 'workspace');
      fs.mkdirSync(poHome, { recursive: true });
      fs.mkdirSync(path.join(workspace, '.po'), { recursive: true });
      fs.writeFileSync(path.join(poHome, 'presets.yaml'), 'defaultPreset: bare\npreset:\n  bare: []\nlayers: {}\n');
      fs.writeFileSync(path.join(workspace, '.po/config.yaml'), 'projectTrust: never\n');
      fs.writeFileSync(path.join(workspace, '.po/presets.yaml'), 'layers:\n  metrics:\n    packages: [./my-metrics]\n');
      const environment = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('PO_') && !key.startsWith('LOG_SINK_')),
        ),
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: path.join(poHome, 'agent'),
        PO_PACKAGE_CATALOG: localPluginCatalog(consumer.root),
        PATH: `${path.join(consumer.root, 'node_modules/.bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      };
      const poVersion = packed('@agimon-ai/po-core').packedManifest.version;
      const pnpmVersion = execFileSync('pnpm', ['--version'], {
        cwd: consumer.root,
        env: environment,
        encoding: 'utf8',
      }).trim();
      const probe = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import { fileURLToPath, pathToFileURL } from 'node:url';
        import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
        import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
        import { serverPlugin as config } from '@agimon-ai/po-config/extensions/server';
        import { createPoDb, scopedNamespace, PO_DB_SCOPED_PROVIDER, PO_DB_FILE, PO_DB_READINESS_CONTRACT, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
        import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
        import { PO_HOST_SERVICES_CONTRACT, PoServerScope, createHostServicesRegistry, createPoServerHost } from '@agimon-ai/po-core/serverPlugin';
        import { serverPlugin as approval } from '@agimon-ai/po-approval/extensions/server';
        import { serverPlugin as codemode } from '@agimon-ai/po-codemode/extensions/server';
        import { serverPlugin as help } from '@agimon-ai/po-help/extensions/server';
        import { serverPlugin as lint } from '@agimon-ai/po-lint/extensions/server';
        import { serverPlugin as mode } from '@agimon-ai/po-mode/extensions/server';
        import { serverPlugin as preset } from '@agimon-ai/po-preset/extensions/server';
        import { serverPlugin as scaffold } from '@agimon-ai/po-scaffold/extensions/server';

        const internal = (name, entry) => import(pathToFileURL(path.join(
          path.dirname(fileURLToPath(import.meta.resolve(name + '/package.json'))), 'dist', entry,
        )).href);
        const { createNodeIsolate } = await internal('@agimon-ai/po-cli', 'src/bin/hostBootstrap.mjs');
        const { createNodeConfinedWrite } = await internal('@agimon-ai/po-cli', 'src/builders/server/confinedWrite.mjs');
        const { createBundlerService } = await internal('@agimon-ai/po-cli', 'src/builders/server/bundlerService.mjs');
        const { extensionPackageSource, runSync: runPoSync } = await internal('@agimon-ai/po-cli', 'src/composition/syncService/index.mjs');
        const { HeadlessHost } = await internal('@agimon-ai/po-core', 'src/systems/main/adapters/headlessHost.mjs');

        const cwd = path.resolve('workspace');
        const pluginDir = path.join(cwd, 'my-metrics');
        const commandFile = path.join(pluginDir, 'src/extensions/workspaces/sessions/(backend)/command/session-metrics.server.ts');
        const homeDirectory = process.env.HOME;
        const globalRoot = path.join(homeDirectory, '.po');
        const environment = process.env;
        const platform = {
          ...createNodePlatform({ homeDirectory }),
          isolate: createNodeIsolate(),
          confinedWrite: createNodeConfinedWrite(process.platform),
        };
        const syncWorkspace = (origin) =>
          runPoSync({ homeDirectory, environment, globalRoot, repoRoot: cwd, origin, skipArtifactBuilds: true });

        const manifest = import.meta.resolve(approval.name + '/package.json');
        const { migrations: dist, models: modelPath } = JSON.parse(fs.readFileSync(new URL(manifest), 'utf8')).poServer.migrations.dialects.sqlite;
        const { default: models } = await import(new URL(modelPath, manifest));
        const { migrationRunner } = await import('@agimon-ai/po-db');
        const { default: contributions } = await import(new URL(dist, manifest));
        const dbFile = path.join(globalRoot, ...PO_DB_FILE);
        fs.mkdirSync(path.dirname(dbFile), { recursive: true });

        const openSession = async () => {
          const bundler = createBundlerService({ homeDirectory, environment, files: platform.env(cwd), onNotice: console.error });
          const hostScope = await PoServerScope.open('host');
          const workspaceScope = await PoServerScope.open('workspace', hostScope);
          const scope = await PoServerScope.open('session', workspaceScope);
          const sessionId = 'step9-session';
          const hosts = [];
          for (const current of [hostScope, workspaceScope, scope]) {
            const server = createPoServerHost({
              scope: current.level,
              context: {
                scope: current.level,
                workspaceId: 'step9-workspace',
                sessionId,
                cwd,
                homeDirectory,
                environment,
                onNotice: console.error,
                clientPlugins: { available: true, packages: [] },
              },
              mountChannel: () => ({ mounted: true, dispose() {} }),
              pluginRegistry: { register: () => () => {} },
            });
            hosts.push(server);
            await current.serve({ platform, host: server });
          }
          const hostServices = createHostServicesRegistry({
            identify: (owner) => owner.scope,
            rank: (owner) => (owner === 'host' ? 0 : 1),
            open: async () => ({
              scope: hostScope.service(),
              host: hosts[0],
              provide: (contract, value) => hostScope.bind(contract, value),
              dispose: async () => undefined,
            }),
            onNotice: console.error,
          });
          await hostScope.bind(PO_HOST_SERVICES_CONTRACT, hostServices);
          const db = createPoDb({ database: await openNodeSqliteDatabase(dbFile) });
          const [report] = await migrationRunner(db, [
            { ownerPackage: approval.name, required: true, contributions, models },
          ]).apply();
          assert.ok(report?.committed, report?.failure);
          const ready = async (prefix, owner) => {
            assert.equal(owner, approval.name);
            assert.ok(contributions.some(c => c.prefix === prefix && c.ownerPackage === owner));
          };
          await hostScope.bind(PO_DB_READINESS_CONTRACT, { ready });
          await hostScope.bind(PO_DB_SCOPED_PROVIDER, async ownerPackage => {
            const { prefix } = contributions[0];
            await ready(prefix, ownerPackage);
            return scopedNamespace(db.namespace(prefix, { ownerPackage }));
          });
          await hostScope.bind(PO_DB_STATUS_CONTRACT, { status: 'ready' });
          const plugins = [config, approval, codemode, lint, scaffold, preset, mode, help];
          const installed = plugins.map((plugin) => {
            const manifest = JSON.parse(
              fs.readFileSync(fileURLToPath(import.meta.resolve(plugin.name + '/package.json')), 'utf8'),
            );
            return {
              plugin,
              declaration: {
                packageName: plugin.name,
                entry: './generated/server.ts',
                module: './dist/extensions/server.mjs',
                scopes: manifest.poServer?.scopes ?? ['session'],
                owners: [{ preset: 'bare', layer: 'default' }],
              },
            };
          });
          const installedNames = new Set(installed.map(({ declaration }) => declaration.packageName));
          const workspaceCandidates = (await bundler.packageEntries(cwd)).filter(
            (candidate) => candidate.packageName === 'my-metrics' || !installedNames.has(candidate.packageName),
          ).filter((candidate) => candidate.packageName === 'my-metrics');
          const candidates = [...workspaceCandidates, ...installed.map(({ declaration }) => declaration)];
          const selection = { preset: 'bare', activeLayers: [], domains: [] };
          let activeTools = [];
          const admissionListeners = new Set();
          let admissionReady = false;
          const agent = new HeadlessHost(scope, {
            candidates,
            selection,
            extensionLayers: () => ['metrics'],
            extensionSource: (layer, entry) => extensionPackageSource(layer, entry, cwd, homeDirectory, environment),
            context: (sel) => ({
              sessionId, cwd, repoRoot: cwd, homeDirectory, environment, selection: sel,
              client: { notify() {}, setStatus() {}, request: async () => undefined },
              session: {
                getMessages: () => [],
                getEntries: () => [],
                appendCustomEntry: async () => undefined,
                admitMessage: async () => undefined,
                started: true,
                get admissionReady() { return admissionReady; },
                onAdmissionReady(listener) {
                  admissionListeners.add(listener);
                  if (admissionReady) queueMicrotask(() => admissionListeners.has(listener) && listener());
                  return () => admissionListeners.delete(listener);
                },
              },
            }),
            applyTools: (tools) => { activeTools = tools; },
            applyResources() {},
          });
          await scope.bind(PoHeadlessHost, agent);
          const builtPluginEntries = [];
          for (const candidate of workspaceCandidates) {
            if (!candidate.module || !fs.existsSync(candidate.module)) continue;
            const mod = await import(pathToFileURL(candidate.module).href + '?t=' + Date.now());
            const plugin = mod.serverPlugin ?? mod.default;
            if (plugin) builtPluginEntries.push({ plugin, declaration: candidate });
          }
          // Only the host's fixed imports are static participants, never workspace candidates.
          for (const { declaration, plugin } of installed) scope.admitStaticParticipant(declaration, plugin);
          const allInstalled = [...installed, ...builtPluginEntries];
          for (const current of [hostScope, workspaceScope, scope]) {
            const entries = allInstalled.filter((item) => item.declaration.scopes.includes(current.level));
            const index = entries.findIndex(item => item.plugin === approval);
            if (index !== -1) {
              // Verify the fixed approval export through the package loader, never a workspace candidate.
              const { loadServerPackages } = await import('@agimon-ai/po-core/serverPlugin');
              const url = import.meta.resolve('@agimon-ai/po-approval/extensions/server');
              const source = { url, module: fileURLToPath(url) };
              const loaded = await loadServerPackages(current.level, {
                entries: [{ ...entries[index].declaration, ...source, required: true }],
                preset: 'bare', activeLayers: [], trustedStorageSources: new Map([[approval.name, source]]),
              });
              assert.equal(loaded.packages.length, 1);
              entries[index] = loaded.packages[0];
            }
            await current.install(entries);
            if (current === hostScope) await hostServices.reconcile();
          }
          agent.setAvailableSources(allInstalled.map(({ declaration }) => declaration.packageName));
          await agent.select({});
          await agent.dispatchHook('session_start', {});
          await agent.dispatchHook('session_ready', {});
          await agent.settled();
          admissionReady = true;
          for (const listener of admissionListeners) listener();
          const runCtx = { sessionId, caller: 'main', signal: new AbortController().signal, onDispose() {} };
          const ns = (name) => {
            const entry = scope.resolve(PO_CODEMODE_CONTRACT)?.list().find((item) => item.name === name);
            assert.ok(entry, name + ' namespace did not register');
            return entry.bind(runCtx);
          };
          const execTool = activeTools.find((tool) => tool.name === 'exec');
          assert.ok(execTool, 'exec tool did not register');
          let execSeq = 0;
          const runExec = async (code) =>
            execTool.execute('step9-exec-' + (++execSeq), { code }, new AbortController().signal, undefined, { caller: 'main' });
          const approvalRoot = () => hostScope.lookup('po/approval-root');
          const close = async () => {
            await agent.close();
            await hostScope.dispose();
            await db.close();
            for (const server of hosts) server.dispose();
          };
          return { hostScope, scope, agent, ns, runExec, approvalRoot, close, sessionId };
        };

        // 1. Scaffold user plugin via packed po-scaffold & assert no monorepo paths.
        {
          const s = await openSession();
          try {
            const created = await s.ns('scaffold').create({
              boilerplate: 'scaffold-po-user-plugin',
              variables: {
                packageName: 'my-metrics',
                packageDescription: 'Show session metrics',
                commandName: 'session-metrics',
                poVersion: ${JSON.stringify(poVersion)},
                pnpmVersion: ${JSON.stringify(pnpmVersion)},
              },
            });
            assert.equal(created.incomplete, false, 'scaffold reported incomplete');
            assert.ok(created.createdFiles.length > 0, 'scaffold created no files');
            for (const rel of created.createdFiles) {
              const content = fs.readFileSync(path.join(cwd, rel), 'utf8');
              assert.doesNotMatch(content, /workspace:\\*/u, rel + ' contains workspace:*');
              assert.doesNotMatch(content, /\\.\\.\\/\\.\\.\\/packages\\//u, rel + ' contains monorepo path');
            }
            // 2. Untrusted workspace runs no build and layer stays unapprovable.
            await syncWorkspace('background');
            assert.equal(fs.existsSync(path.join(pluginDir, 'dist/extensions/server.mjs')), false, 'untrusted sync built plugin');
            const listUntrusted = await s.ns('extensions').list();
            assert.equal(listUntrusted[0]?.approvable ?? false, false, 'untrusted layer should not be approvable');
          } finally {
            await s.close();
          }
        }

        // 3. Trust workspace via CLI sync and verify plugin builds cleanly.
        const trustedSync = await syncWorkspace('cli');
        assert.equal(fs.existsSync(path.join(pluginDir, 'dist/extensions/server.mjs')), true, 'trusted sync did not build plugin: ' + JSON.stringify(trustedSync));

        // 4. Broken plugin gets lint/unresolved and raises no approval card; stale build gets lint/stale-build.
        const originalCommand = fs.readFileSync(commandFile, 'utf8');
        fs.writeFileSync(commandFile, originalCommand + '\\nexport const forbiddenNamedExport = 1;\\n');
        await syncWorkspace('cli');
        {
          const s = await openSession();
          try {
            const broken = await s.runExec('return await extensions.enable({ layer: "metrics" });');
            const brokenText = JSON.stringify(broken);
            assert.match(brokenText, /lint\\/unresolved|named export|po-extension/iu, 'expected lint block: ' + brokenText);
            const approvalRoot = s.approvalRoot();
            assert.equal((await approvalRoot.open(s.sessionId)).length, 0, 'broken plugin raised an approval card');

          } finally {
            await s.close();
          }
        }

        // Load the repaired build into a new session before changing its source.
        fs.writeFileSync(commandFile, originalCommand);
        await syncWorkspace('cli');
        {
          const s = await openSession();
          try {
            const preflight = await s.ns('lint').check({ files: ['my-metrics/src/extensions/workspaces/sessions/(backend)/command/session-metrics.server.ts'], mode: 'preflight' });
            assert.equal((preflight.violations ?? []).filter((v) => v.severity === 'error').length, 0, 'clean plugin failed lint');
            fs.writeFileSync(commandFile, originalCommand + '\\n// stale edit\\n');
            const stale = await s.runExec('return await extensions.enable({ layer: "metrics" });');
            assert.match(JSON.stringify(stale), /lint\\/stale-build/iu, 'expected stale-build block: ' + JSON.stringify(stale));
            assert.equal((await s.approvalRoot().open(s.sessionId)).length, 0, 'stale build raised an approval card');
          } finally {
            await s.close();
          }
        }

        // 5. Clean plugin raises persisted card with Lint row, survives disconnect/reconnect, and rebuild invalidates it.
        fs.writeFileSync(commandFile, originalCommand);
        await syncWorkspace('cli');
        let firstApprovalId;
        let firstRevision;
        let firstBuild;
        const buildOf = (agent) => agent.sessionExtensions().find(({ layer }) => layer === 'metrics')?.packages[0]?.contentRevision;
        {
          const s = await openSession();
          try {
            firstBuild = buildOf(s.agent);
            assert.ok(firstBuild, 'initial plugin build was not measured');
            const pendingRes = await s.runExec('return await extensions.enable({ layer: "metrics" });');
            assert.match(JSON.stringify(pendingRes), /pending|approval/iu, 'expected pending approval: ' + JSON.stringify(pendingRes));
            const approvalRoot = s.approvalRoot();
            const cards = await approvalRoot.open(s.sessionId);
            assert.equal(cards.length, 1, 'expected one pending card');
            assert.equal(cards[0].state, 'pending');
            const labels = (cards[0].description.details ?? []).map((d) => d.label);
            assert.deepEqual(labels, ['Layer', 'Packages', 'Builds', 'Lint']);
            firstApprovalId = cards[0].id;
            firstRevision = cards[0].revision;
          } finally {
            await s.close();
          }
        }

        // Reconnect: card is still pending after disconnect/reconnect.
        {
          const s = await openSession();
          try {
            const approvalRoot = s.approvalRoot();
            const cards = await approvalRoot.open(s.sessionId);
            assert.equal(cards.length, 1, 'card did not survive disconnect/reconnect');
            assert.equal(cards[0].id, firstApprovalId);
            assert.equal(cards[0].state, 'pending');
          } finally {
            await s.close();
          }
        }

        // Rebuild with a new source revision, then open against the new build: old approval must not activate it.
        fs.writeFileSync(commandFile, originalCommand.replace('Show session metrics', 'Show updated metrics'));
        await syncWorkspace('cli');
        {
          const s = await openSession();
          try {
            const rebuilt = buildOf(s.agent);
            assert.ok(rebuilt, 'rebuilt plugin was not measured');
            assert.notEqual(rebuilt, firstBuild, 'sync did not offer the rebuilt revision');
            const approvalRoot = s.approvalRoot();
            await approvalRoot.decide(firstApprovalId, firstRevision, 'approve', undefined, { hostOwner: true });
            await new Promise((resolve) => setTimeout(resolve, 250));
            const listAfterStale = await s.ns('extensions').list();
            assert.equal(listAfterStale[0]?.active, false, 'stale approval activated rebuilt plugin');

            const pending = await s.runExec('return await extensions.enable({ layer: "metrics" });');
            const freshCards = (await approvalRoot.open(s.sessionId)).filter((c) => c.state === 'pending');
            assert.equal(freshCards.length, 1, 'expected fresh pending card: ' + JSON.stringify(pending));
            await approvalRoot.decide(freshCards[0].id, freshCards[0].revision, 'approve', undefined, { hostOwner: true });
            const deadline = Date.now() + 10_000;
            let listAfterApprove = await s.ns('extensions').list();
            while (!listAfterApprove[0]?.active && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              listAfterApprove = await s.ns('extensions').list();
            }
            const decision = await approvalRoot.getRecordForSession(s.sessionId, freshCards[0].id);
            assert.equal(listAfterApprove[0]?.active, true, 'approved plugin did not activate: ' + JSON.stringify({ listAfterApprove, state: decision?.state, reason: decision?.reason }));
            const command = s.agent.listCommands().find(({ name }) => name === 'session-metrics');
            assert.equal(command?.description, 'Show updated metrics', 'the approved build did not register its command');
          } finally {
            await s.close();
          }
        }
      `;
      const result = await runCommand(
        process.execPath,
        ['--input-type=module', '-e', probe],
        consumer.root,
        environment,
        SYSTEM_HOOK_TIMEOUT_MS * 3,
        'step 9 user plugin probe',
      );
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    },
    SYSTEM_HOOK_TIMEOUT_MS * 3,
  );
});

describe('native packed contribution ownership', () => {
  it(
    'ships Brain metadata and serves exact-scope APIs from an installed Help package',
    async () => {
      const help = packed('@agimon-ai/po-help');
      const web = (
        help.packedManifest as unknown as {
          poWeb: { brain: { version: number; slots: { name: string; description: string }[] } };
        }
      ).poWeb.brain;
      expect(web.version).toBe(1);
      expect(web.slots).toContainEqual(
        expect.objectContaining({ name: 'help.guides', description: expect.any(String) }),
      );
      expect(fs.readFileSync(path.join(help.unpackedRoot, 'llms.txt'), 'utf8')).toContain('codemode-how-to-brain');
      const scaffold = packed('@agimon-ai/po-scaffold');
      const hookTemplate = path.join(scaffold.unpackedRoot, 'templates/po-extension/src/extensions/hook.ts.liquid');
      expect(fs.readFileSync(hookTemplate, 'utf8')).toMatch(/name:.*hookName[\s\S]+description:.*hookDescription/u);
      const consumer = createConsumerRoot('po-packed-brain-');
      runtimeRoots.push(consumer.root);
      fs.writeFileSync(
        consumer.packageJsonPath,
        JSON.stringify({
          private: true,
          dependencies: { effect: packed('@agimon-ai/po-core').packedManifest.dependencies?.effect },
        }),
      );
      const install = await installLocalPackages(
        consumer,
        new Map([
          ...packedWorkspaceClosure('@agimon-ai/po-help'),
          ...packedWorkspaceClosure('@agimon-ai/po-host-node'),
        ]),
      );
      expect(install.code, install.stderr || install.stdout).toBe(0);
      const probe = `
      import assert from 'node:assert/strict';
      import { serverPlugin } from '@agimon-ai/po-help/extensions/server';
      import { serverPlugin as mode } from '@agimon-ai/po-mode/extensions/server';
      import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
      import { createRequire } from 'node:module';
      import { fileURLToPath, pathToFileURL } from 'node:url';
      import path from 'node:path';
      import { defineHook } from '@agimon-ai/po-core/pluginAbi';
      import { Effect } from 'effect';
      import { PoServerScope, createPoServerHost } from '@agimon-ai/po-core/serverPlugin';
      import { createNodePlatform } from '@agimon-ai/po-host-node';
      const require = createRequire(import.meta.url);
      const contract = '@agimon-ai/po-contract/context';
      for (const context of [await import(contract), require(contract)]) {
        assert.equal(context.BACKGROUND_CONTEXT.abortSignal, undefined);
        assert.equal(String(context.BACKGROUND_CONTEXT), '[Context BACKGROUND_CONTEXT]');
      }
      const requirePlugin = createRequire(import.meta.resolve('@agimon-ai/po-help/extensions/server'));
      for (const dependency of ['effect/package.json', '@agimon-ai/po-core/pluginAbi']) {
        assert.equal(requirePlugin.resolve(dependency), require.resolve(dependency), dependency);
      }
      const hook = { name: 'inspect-packed-hook', description: 'Verifies the installed hook declaration.', handle() {} };
      for (const declaration of [hook, Effect.succeed(hook)]) {
        const contribution = defineHook(declaration);
        assert.equal(contribution.surface, 'hook');
        assert.equal(Effect.runSync(contribution.make), hook);
      }
      const coreRoot = path.dirname(fileURLToPath(import.meta.resolve('@agimon-ai/po-core/package.json')));
      const { HeadlessHost } = await import(
        pathToFileURL(path.join(coreRoot, 'dist/src/systems/main/adapters/headlessHost.mjs')).href
      );
      const agents = [];
      const global = await PoServerScope.open('host');
      const workspace = await PoServerScope.open('workspace', global);
      const session = await PoServerScope.open('session', workspace);
      const sibling = await PoServerScope.open('session', workspace);
      const hosts = [];
      try {
        for (const scope of [global, workspace, session, sibling]) {
          const host = createPoServerHost({ scope: scope.level, context: {
            scope: scope.level, sessionId: scope === session ? 'one' : 'two', cwd: process.cwd(), onNotice() {}, clientPlugins: { available: true, packages: [] },
          } });
          hosts.push(host);
          await scope.serve({ host, platform: createNodePlatform({ homeDirectory: process.cwd() }) });
          const plugins = scope.level === 'session' ? [mode, serverPlugin] : [serverPlugin];
          const installed = plugins.map(plugin => ({ plugin, declaration: {
            packageName: plugin.name, entry: './generated/server.ts', module: './dist/extensions/server.mjs',
            scopes: [scope.level], owners: [{ preset: 'test', layer: 'default' }], required: true,
          } }));
          let agent;
          if (scope.level === 'session') {
            const selection = { preset: 'test', activeLayers: [], domains: [] };
            agent = new HeadlessHost(scope, {
              candidates: installed.map(item => item.declaration), selection,
              context: (selection) => ({
                sessionId: host.context.sessionId, cwd: process.cwd(), repoRoot: process.cwd(), selection,
                client: { notify() {}, setStatus() {}, request: async () => undefined },
                session: { getMessages: () => [], getEntries: () => [], appendCustomEntry: async () => undefined },
              }),
              applyTools() {}, applyResources() {},
            });
            agents.push(agent);
            await scope.bind(PoHeadlessHost, agent);
          }
          for (const { declaration, plugin } of installed) scope.admitStaticParticipant(declaration, plugin);
          await scope.install(installed);
          if (agent) {
            agent.setAvailableSources(plugins.map(plugin => plugin.name));
            await agent.select({});
            await agent.settled();
          }
          const api = scope.apiHandler('brain');
          assert.ok(api, 'Brain API was not mounted');
          const services = await api.fetch(new Request('http://host/services'));
          assert.equal(services.status, 200);
          const result = await services.json();
          assert.equal(result.scope.level, scope.level);
          assert.deepEqual(result.clientPackages, []);
          assert.equal(result.scopes.length, scope === global ? 1 : scope === workspace ? 2 : 3);
          const slots = await (await api.fetch(new Request('http://host/slots'))).json();
          assert.ok(slots.slots.some(slot => slot.name === 'page' && slot.description));
          assert.equal((await api.fetch(new Request('http://host/services', { method: 'POST' }))).status, 405);
          const simulation = await api.fetch(new Request('http://host/simulation'));
          if (scope === global) assert.equal(simulation.status, 409);
          else assert.deepEqual(await simulation.json(), { enabled: false });
        }
        const simulation = scope => scope.apiHandler('brain').fetch(new Request('http://host/simulation'));
        const enable = scope => scope.apiHandler('brain').fetch(new Request('http://host/simulation', {
          method: 'PUT', body: JSON.stringify({ enabled: true }),
        }));
        assert.equal((await enable(global)).status, 409);
        assert.deepEqual(await (await enable(workspace)).json(), { enabled: true });
        assert.deepEqual(await (await simulation(session)).json(), { enabled: false });
        assert.deepEqual(await (await enable(session)).json(), { enabled: true });
        assert.deepEqual(await (await simulation(sibling)).json(), { enabled: false });
        assert.equal((await session.apiHandler('brain').fetch(new Request('http://host/simulation', {
          method: 'PUT', body: JSON.stringify({ enabled: 'yes' }),
        }))).status, 400);
      } finally {
        try { await Promise.all(agents.map(agent => agent.close())); }
        finally { await global.dispose(); for (const host of hosts) host.dispose(); }
      }
    `;
      const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
      expect(result.code, result.stderr || result.stdout).toBe(0);
    },
    SYSTEM_HOOK_TIMEOUT_MS,
  );

  it(
    'reports active help_status with zero diagnostics when packed Help, MCP, Code Mode, and skill packages compose',
    async () => {
      const consumer = createConsumerRoot('po-packed-help-status-');
      runtimeRoots.push(consumer.root);
      const packages = [
        '@agimon-ai/po-help',
        '@agimon-ai/po-mcp',
        '@agimon-ai/po-codemode',
        '@agimon-ai/po-model-guidance',
        '@agimon-ai/po-prompt',
        '@agimon-ai/po-user-feedback',
        '@agimon-ai/po-host-node',
      ];
      const closure = new Map<string, PackedPackage>();
      for (const name of packages) {
        for (const [key, value] of packedWorkspaceClosure(name)) closure.set(key, value);
      }
      const install = await installLocalPackages(consumer, closure, 'packed help_status closure');
      expect(install.code, install.stderr || install.stdout).toBe(0);
      const participantModules = ['@agimon-ai/po-mode', '@agimon-ai/po-help', '@agimon-ai/po-codemode'].map((name) => [
        name,
        path.posix.join(name, packedExportTarget(name, './extensions/server', 'import')),
      ]);
      const mcpName = '@agimon-ai/po-mcp';
      const mcpEntry = packedExportTarget(mcpName, './extensions/server', 'import');
      const probe = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { fileURLToPath, pathToFileURL } from 'node:url';
      import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
      import { PoServerScope, createPoServerHost, loadServerPackages } from '@agimon-ai/po-core/serverPlugin';
      import { createNodePlatform } from '@agimon-ai/po-host-node';
      const coreRoot = path.dirname(fileURLToPath(import.meta.resolve('@agimon-ai/po-core/package.json')));
      const { HeadlessHost } = await import(
        pathToFileURL(path.join(coreRoot, 'dist/src/systems/main/adapters/headlessHost.mjs')).href
      );
      const pluginSpecs = [
        '@agimon-ai/po-mode',
        '@agimon-ai/po-help',
        '@agimon-ai/po-codemode',
        '@agimon-ai/po-mcp',
        '@agimon-ai/po-model-guidance',
        '@agimon-ai/po-prompt',
        '@agimon-ai/po-user-feedback',
      ];
      const trustedParticipantSources = new Map(
        ${JSON.stringify(participantModules)}.map(([name, module]) => [
          name, { module, url: import.meta.resolve(name + '/extensions/server') },
        ]),
      );
      const trustedStorageSources = new Map([['@agimon-ai/po-mcp', { module: ${JSON.stringify(path.posix.join(mcpName, mcpEntry))}, url: import.meta.resolve('@agimon-ai/po-mcp/extensions/server') }]]);
      const candidates = pluginSpecs.map((packageName) => {
        const manifest = JSON.parse(
          fs.readFileSync(fileURLToPath(import.meta.resolve(packageName + '/package.json')), 'utf8'),
        );
        const url = import.meta.resolve(packageName + '/extensions/server');
        return {
          packageName,
          entry: './server.ts',
          module: path.posix.join(packageName, manifest.exports['./extensions/server'].import),
          url,
          scopes: manifest.poServer?.scopes ?? ['session'],
          required: true,
          owners: [{ preset: 'test', layer: 'default' }],
        };
      });
      const globalScope = await PoServerScope.open('host');
      const workspaceScope = await PoServerScope.open('workspace', globalScope);
      const sessionScope = await PoServerScope.open('session', workspaceScope);
      const hosts = [];
      let activeTools = [];
      let headless;
      try {
        for (const scope of [globalScope, workspaceScope, sessionScope]) {
          const host = createPoServerHost({
            scope: scope.level,
            context: {
              scope: scope.level,
              workspaceId: 'help-status-workspace',
              sessionId: 'help-status-clean',
              cwd: process.cwd(),
              homeDirectory: process.cwd(),
              environment: { HOME: process.cwd() },
              onNotice() {},
              clientPlugins: { available: true, packages: [] },
            },
            mountChannel: () => ({ mounted: true, dispose() {} }),
            pluginRegistry: { register: () => () => {} },
          });
          hosts.push(host);
          await scope.serve({ host, platform: createNodePlatform({ homeDirectory: process.cwd() }) });
        }
        headless = new HeadlessHost(sessionScope, {
          candidates,
          selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: ['help'] } },
          context: (selection) => ({
            sessionId: 'help-status-clean',
            cwd: process.cwd(),
            repoRoot: process.cwd(),
            environment: { HOME: process.cwd() },
            selection,
            client: { notify() {}, setStatus() {}, request: async () => undefined },
            session: { getMessages: () => [], getEntries: () => [], appendCustomEntry: async () => undefined },
          }),
          applyTools: (tools) => {
            activeTools = tools;
          },
          applyResources: () => undefined,
          onError: (err) => {
            throw err;
          },
        });
        await sessionScope.bind(PoHeadlessHost, headless);
        for (const scope of [globalScope, workspaceScope, sessionScope]) {
          const loaded = await loadServerPackages(scope.level, {
            entries: candidates, preset: 'test', activeLayers: [], trustedStorageSources, trustedParticipantSources,
          });
          await scope.install(loaded.packages);
        }
        headless.setAvailableSources(pluginSpecs);
        await headless.select({});
        await headless.dispatchHook('session_start', {});
        await headless.settled();
        const helpStatusTool = activeTools.find((tool) => tool.name === 'help_status');
        assert.ok(helpStatusTool, 'help_status tool was not active in Help mode');
        const outcome = await helpStatusTool.execute({}, { signal: new AbortController().signal });
        const report = outcome.details;
        assert.equal(report.activation, 'active', JSON.stringify(report, null, 2));
        assert.deepEqual(report.diagnostics, [], JSON.stringify(report.diagnostics));
        for (const skillName of [
          'help-how-to-mcp',
          'help-how-to-model-guidance',
          'help-how-to-prompt',
          'help-how-to-user-feedback',
        ]) {
          const entry = report.skills.find((item) => item.name === skillName);
          assert.ok(entry?.active, skillName + ' should be active and discoverable: ' + JSON.stringify(entry));
        }
        const mcpTest = report.tools.find((item) => item.name === 'mcp_test_server');
        assert.equal(mcpTest?.active, false);
        assert.equal(mcpTest?.reason, 'superseded');
      } finally {
        await headless?.close();
        await globalScope.dispose();
        for (const host of hosts) host.dispose();
      }
      `;
      const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
      expect(result.code, result.stderr || result.stdout).toBe(0);
    },
    SYSTEM_HOOK_TIMEOUT_MS,
  );

  it.each(PACKAGE_MATRIX)('$name rejects own Pi metadata, artifacts, and removed authoring exports', (entry) => {
    const artifact = packed(entry.name);
    expect(artifact.packedManifest.pi).toBeUndefined();
    const exports = artifact.packedManifest.exports ?? {};
    expect(exports).not.toHaveProperty('./extensions/pi');
    for (const removed of entry.removedExports) expect(Object.keys(exports)).not.toContain(removed);
    expect(
      listPackageFiles(artifact.unpackedRoot).filter((file) =>
        /(?:^|\/)extensions\/pi\.|(?:^|\/)dist\/(?:piExtension|runtimePiExtension)\.|\.cli\.|(?:^|\/)tui\//u.test(file),
      ),
    ).toEqual([]);
  });

  it.each(NATIVE_CONTRIBUTION_ENTRIES)('$name declares its $field artifact and scopes', (entry) => {
    const artifact = packed(entry.name);
    const metadata = (artifact.packedManifest as unknown as Record<string, Record<string, unknown>>)[entry.field];
    expect(metadata.scopes).toEqual(entry.scopes);
    const target = entry.field === 'poWeb' ? metadata.client : metadata.dist;
    expect(typeof target).toBe('string');
    expect(fs.existsSync(path.join(artifact.unpackedRoot, target as string))).toBe(true);
    if (entry.field === 'poMcp') {
      expect(target).toBe('./dist/extensions/mcp.mjs');
    } else {
      expect(path.resolve(artifact.unpackedRoot, packedExportTarget(entry.name, entry.subpath, 'import'))).toBe(
        path.resolve(artifact.unpackedRoot, target as string),
      );
    }
  });
});

describe('consumer ownership boundaries', () => {
  it('keeps consumer-owned extensions out of Po Pi runtime dependencies', () => {
    const po = packed('@agimon-ai/po-cli');
    const dependencies = {
      ...po.packedManifest.dependencies,
      ...po.packedManifest.optionalDependencies,
      ...po.packedManifest.peerDependencies,
    };

    expect(dependencies).not.toHaveProperty('@agimon-ai/vibe-lint');
    expect(packageText(po)).not.toContain('@agimonai/agent-hooks');
    expect(packageText(po)).not.toContain('@agiflowai/pi-extension');
  });

  it('keeps the matrix explicit instead of silently dropping native entries', () => {
    const names = PACKAGE_MATRIX.map((entry) => entry.name);
    expect(PACKAGE_MATRIX).toHaveLength(96);
    expect(names).toContain('@agimon-ai/po-blocker');
    expect(names).toContain('@agimon-ai/po-intelligence');
    expect(nativePackageSet).toContain('@agimon-ai/po-routine');
    expect(names).toContain('@agimon-ai/po-contract');
    expect(names).toContain('@agimon-ai/po-host-node');
    expect(NATIVE_CONTRIBUTION_ENTRIES).toHaveLength(128);
    expect(nativePackageSet.size).toBe(66);
    expect(nativePackageSet).toContain('@agimon-ai/po-blocker');
    expect(nativePackageSet).toContain('@agimon-ai/po-intelligence');
    expect(nativePackageSet).toContain('@agimon-ai/po-template-3d');
    expect(nativePackageSet).toContain('@agimon-ai/po-environment');
    expect(nativePackageSet).toContain('@agimon-ai/po-pi-extension');
    expect(nativePackageSet).toContain('@agimon-ai/po-builtin-tools');
    expect(nativePackageSet).toContain('@agimon-ai/po-auth-server');
    expect(nativePackageSet).not.toContain('@agimon-ai/po-identity');
    expect(nativePackageSet).toContain('@agimon-ai/po-artifact');
    expect(nativePackageSet).toContain('@agimon-ai/po-audit-trail');
    expect(nativePackageSet).toContain('@agimon-ai/po-lang');
    expect(nativePackageSet).toContain('@agimon-ai/po-template-advanced');
    expect(nativePackageSet).toContain('@agimon-ai/po-template-elegant');
    expect(nativePackageSet).toContain('@agimon-ai/po-template-desktop');
    expect(nativePackageSet).toContain('@agimon-ai/po-author');
    expect(nativePackageSet).toContain('@agimon-ai/po-infinite-canvas');
    expect(nativePackageSet).toContain('@agimon-ai/po-computer-use');
    expect(nativePackageSet).toContain('@agimon-ai/po-help');
    expect(names).toContain('@agimon-ai/po-cli');
    expect(names).toContain('@agimon-ai/po-calendar');
    expect(names).not.toContain('@agimon-ai/po-loop');
    expect(nativePackageSet).toContain('@agimon-ai/po-calendar');
    expect(nativePackageSet).toContain('@agimon-ai/po-wake');
    expect(names).toContain('@agimon-ai/po-web-components');
    expect(names).toContain('@agimon-ai/po-native-components');
    expect(names).toContain('@agimon-ai/po-core');
    expect(names).toContain('@agimon-ai/po-di');
    expect(names).not.toContain('@agimon-ai/po-telemetry');
    expect(names).toContain('@agimon-ai/po-web-security');
    expect(names).toContain('@agimon-ai/po-identity');
    expect(names).toContain('@agimon-ai/po-auth-server');
    expect(names).toContain('@agimon-ai/po-network');
    expect(names).toContain('@agimon-ai/po-mesh');
    expect(names).toContain('@agimon-ai/po-session');
    expect(names).toContain('@agimon-ai/po-mcp-proxy');
    expect(PACKAGE_MATRIX.find(({ name }) => name === '@agimon-ai/po-user-feedback')?.layer).toBe('ask-user');
    expect(PACKAGE_MATRIX.find(({ name }) => name === '@agimon-ai/po-git')?.layer).toBe('layer');
    expect(PACKAGE_MATRIX.find(({ name }) => name === '@agimon-ai/po-model-guidance')?.layer).toBe('layer');
    expect(PACKAGE_MATRIX.find(({ name }) => name === '@agimon-ai/po-sandbox')?.layer).toBe('layer');
  });
});

describe('packaged resources and vendor binaries', () => {
  it.each(Object.entries(RESOURCES_BY_PACKAGE))('%s includes its packaged resources', (name, resources) => {
    const result = packed(name);
    for (const resource of resources) {
      expect(fs.existsSync(path.join(result.unpackedRoot, resource))).toBe(true);
      if (resource === './src/prompts/help-how-to-vault/SKILL.md') {
        expect(fs.readFileSync(path.join(result.unpackedRoot, resource), 'utf8')).toContain('name: help-how-to-vault');
      }
    }
  });

  it.each(RMUX_TARGETS)('$packageName contains the vendor RMUX binary and license', ({ packageName }) => {
    const result = packed(packageName);
    expect(fs.existsSync(path.join(result.unpackedRoot, 'vendor/bin/rmux'))).toBe(true);
    expect(listPackageFiles(result.unpackedRoot).some((file) => /license/i.test(file))).toBe(true);
  });

  it.each(RTK_TARGETS)('$packageName contains the vendor RTK binary and license', ({ packageName }) => {
    const result = packed(packageName);
    expect(fs.existsSync(path.join(result.unpackedRoot, 'vendor/bin/rtk'))).toBe(true);
    expect(listPackageFiles(result.unpackedRoot).some((file) => /license/i.test(file))).toBe(true);
  });

  it('ships each package license text and its third-party NOTICE', () => {
    const firstLines: Record<string, string> = {
      MIT: 'MIT License',
      'FSL-1.1-MIT': '# Functional Source License, Version 1.1, MIT Future License',
    };
    const checked: string[] = [];
    for (const [name, result] of packedPackages) {
      const license = (result.packedManifest as { license?: string }).license ?? '';
      const firstLine = firstLines[license];
      if (!firstLine) continue;
      const text = fs.readFileSync(path.join(result.unpackedRoot, 'LICENSE'), 'utf8');
      expect(text.split('\n')[0], name).toBe(firstLine);
      if (fs.existsSync(path.join(REPOSITORY_ROOT, result.entry.relativeDirectory, 'NOTICE'))) {
        expect(fs.existsSync(path.join(result.unpackedRoot, 'NOTICE')), `${name} NOTICE`).toBe(true);
      }
      checked.push(name);
    }
    expect(checked).toEqual(expect.arrayContaining(['@agimon-ai/po-hashline', '@agimon-ai/po-team']));
  });
});

it(
  'plans and applies admitted migrations from the installed CLI without initializing a home on dry-run',
  async () => {
    const consumer = createConsumerRoot('po-packed-migrations-');
    runtimeRoots.push(consumer.root);
    const owners = PACKAGE_MATRIX.filter(({ name }) => ownsMigrations(name)).map(({ name }) => name);
    expect(owners).toHaveLength(20);
    expect(owners).toContain('@agimon-ai/po-cli');
    expect(owners).toContain('@agimon-ai/po-blocker');
    expect(owners).toContain('@agimon-ai/po-intelligence');
    expect(owners).toContain('@agimon-ai/po-audit-trail');
    expect(owners).toContain('@agimon-ai/po-help');
    const closure = new Map(packedWorkspaceClosure('@agimon-ai/po-cli'));
    for (const owner of owners) {
      for (const [name, artifact] of packedWorkspaceClosure(owner)) closure.set(name, artifact);
    }
    const install = await installLocalPackages(consumer, closure);
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);
    // Load private bundles relative to installed manifests, not workspace entrypoints or public exports.
    const probe = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      for (const owner of process.argv.slice(1)) {
        const manifest = import.meta.resolve(owner + '/package.json');
        const { dialects, namespaces } = JSON.parse(fs.readFileSync(new URL(manifest), 'utf8')).poServer.migrations;
        for (const dialect of new Set(namespaces.flatMap(n => n.dialects))) {
          const { default: contributions } = await import(new URL(dialects[dialect].migrations, manifest));
          const expected = namespaces.filter(n => n.dialects.includes(dialect)).map(n => n.prefix);
          assert.deepEqual(contributions.map(c => c.prefix).sort(), expected.sort(), owner);
          for (const { prefix, migrations, ownerPackage } of contributions) {
            assert.equal(ownerPackage, owner);
            assert.ok(migrations[dialect]?.length > 0, owner + ':' + prefix + ':' + dialect);
          }
        }
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', probe, ...owners], {
      cwd: consumer.root,
      env: { PATH: process.env.PATH },
    });
    const cli = path.join(installedPackageRoot(consumer.root, '@agimon-ai/po-cli'), 'dist/bin/cli.mjs');
    const home = path.join(consumer.root, 'empty-home');
    fs.mkdirSync(home);
    const run = (...flags: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cli, 'db', ...flags, '--json'], {
          cwd: consumer.root,
          encoding: 'utf8',
          env: { HOME: home, USERPROFILE: home, PO_HOME: home, PATH: process.env.PATH },
        }),
      );
    const plan = run('migrate', '--dry-run');
    expect(plan.dialect).toBe('sqlite');
    expect(plan.namespaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          prefix: 'agimon_ai_po_cli_a387c28a',
          ownerPackage: '@agimon-ai/po-cli',
          pending: expect.arrayContaining([1]),
        }),
        expect.objectContaining({
          prefix: sanitizePluginDbPrefix('@agimon-ai/po-wake'),
          ownerPackage: '@agimon-ai/po-wake',
          pending: expect.arrayContaining([1]),
        }),
      ]),
    );
    expect(fs.readdirSync(home)).toEqual([]);
    const applied = run('migrate', '--apply');
    const status = run('status');
    for (const { prefix, ownerPackage, targetVersion } of plan.namespaces) {
      expect(applied.namespaces).toContainEqual(expect.objectContaining({ prefix, ownerPackage, committed: true }));
      expect(status.namespaces).toContainEqual(
        expect.objectContaining({ prefix, ownerPackage, installedVersion: targetVersion, pending: [] }),
      );
    }
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);

it(
  'resolves async profiles and stages their persona from installed tarballs',
  async () => {
    const consumer = createConsumerRoot('po-packed-async-profile-');
    runtimeRoots.push(consumer.root);
    // The probe imports effect directly, so the strict pnpm consumer must declare it.
    fs.writeFileSync(
      consumer.packageJsonPath,
      JSON.stringify({
        private: true,
        type: 'module',
        dependencies: { effect: packed('@agimon-ai/po-core').packedManifest.dependencies?.effect },
      }),
    );
    const install = await installLocalPackages(consumer, packedWorkspaceClosure('@agimon-ai/po-cli'));
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);
    const probe = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { createRequire } from 'node:module';
    import { Effect } from 'effect';
    import { createProfileSources, resolveInitialProfile, PROFILE_INITIAL_OUTCOME_SERVICE } from '@agimon-ai/po-profile';
    import { buildHarnessContext } from '@agimon-ai/po-cli/harnessContext';
    const require = createRequire(path.join(process.cwd(), 'package.json'));
    delete process.env.PO_CHECKOUT_PACKAGES;
    const cliRoot = path.dirname(require.resolve('@agimon-ai/po-cli/package.json'));
    const { resolveExtensionComposition } = await import(
      path.join(cliRoot, 'dist/builders/cli/extensionAssembler/index.mjs')
    );
    const cliRequire = createRequire(path.join(cliRoot, 'package.json'));
    const compactRoot = path.dirname(cliRequire.resolve('@agimon-ai/po-autocompact/package.json'));
    const compact = path.join(compactRoot, 'dist/extensions/server.mjs');
    const legacy = { packages: ['@agimon-ai/po-autocompact'], baseDirectory: process.cwd() };
    for (const layers of [[], ['legacy']]) {
      const { packageEntries } = resolveExtensionComposition({
        layers, presetsConfig: { layers: { legacy }, ...(layers.length ? { default: legacy } : {}) },
      });
      assert.deepEqual(packageEntries.filter(entry => entry.includes('po-autocompact')), [compact]);
    }
    assert.ok((await import(compact)).default);
    assert.equal(typeof require('@agimon-ai/po-profile').resolveInitialProfile, 'function');
    assert.equal(PROFILE_INITIAL_OUTCOME_SERVICE, 'po/profile-initial-outcome');
    let published = false, waits = 0, defaults = 0;
    const sources = createProfileSources();
    sources.register('synthetic', {
      list: (scope) => published && scope?.workspaceId === 'one'
        ? [{ name: 'mailbox', source: 'synthetic', files: { 'profile.md': 'Title: Packed operator' }, env: { REGION: 'au' } }] : [],
      ready: async () => { waits++; await new Promise(resolve => setTimeout(resolve, 10)); published = true; },
      defaultProfile: async () => { defaults++; return 'mailbox'; },
    });
    const controller = new AbortController();
    const invocation = { runExit: Effect.runPromiseExit };
    const scope = { workspaceId: 'one' };
    const outcome = await resolveInitialProfile([], sources, { intent: { kind: 'named', name: 'mailbox' }, scope, signal: controller.signal, invocation });
    assert.equal(outcome.resolvedProfile, 'mailbox');
    assert.equal(outcome.warning, undefined);
    assert.equal(waits, 1);
    // Read through the registered scope, as the admitted workspace does in the CLI.
    const definition = sources.list(scope)[0];
    assert.equal(definition.name, 'mailbox');
    const root = process.cwd();
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), 'layers: {}\\npreset:\\n  minimal: []\\n');
    fs.writeFileSync(path.join(root, '.po', 'domains.yaml'), 'domains: {}\\n');
    const telemetry = { runInSpan: (_name, _attrs, run) => run(), recordError: async () => {}, recordEvent: async () => {}, recordWarning: async () => {}, flush: async () => {}, shutdown: async () => {} };
    const harness = await buildHarnessContext({ repoRoot: root, cwd: root, homeDirectory: path.join(root, 'home'), environment: {}, profile: 'mailbox', preset: 'minimal', domains: [], pluginDirectories: [], additionalDirectories: [], explain: false, agents: false, mcp: false, allowProtectedWrites: false, launch: {} }, telemetry, { outcome, definition });
    try {
      assert.equal(harness.profile, 'mailbox');
      assert.equal(harness.environment.REGION, 'au');
      assert.equal(harness.initialProfileOutcome, outcome);
      assert.ok(fs.readFileSync(path.join(harness.resources.temporaryDirectory, 'persona.md'), 'utf8').includes('Packed operator'));
    } finally { await harness.cleanup(); }
    const child = await resolveInitialProfile([], sources, { intent: { kind: 'named', name: 'mailbox' }, scope, signal: controller.signal, invocation });
    assert.equal(child.resolvedProfile, 'mailbox');
    assert.equal(waits, 1);
    const automatic = await resolveInitialProfile([], sources, { intent: { kind: 'unspecified' }, scope, signal: controller.signal, invocation });
    assert.equal(automatic.resolvedProfile, 'mailbox');
    assert.equal(defaults, 1);
    const beforeNone = waits;
    const none = await resolveInitialProfile([], sources, { intent: { kind: 'none' }, scope, signal: controller.signal, invocation });
    assert.equal(none.resolvedProfile, undefined);
    assert.equal(none.warning, undefined);
    assert.equal(waits, beforeNone);
    assert.equal(defaults, 1);
    const hanging = createProfileSources();
    hanging.register('hanging', { list: () => [], ready: () => new Promise(() => {}) });
    const timeout = await resolveInitialProfile([], hanging, { intent: { kind: 'named', name: 'late' }, scope, signal: controller.signal, invocation, timeoutMs: 25 });
    assert.equal(timeout.resolvedProfile, undefined);
    assert.equal(timeout.warning.code, 'timeout');
  `;
    const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
    expect(result.code, result.stderr).toBe(0);
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);

it(
  'starts packed po-web using the selected Po home config',
  async () => {
    const name = '@agimon-ai/po-web';
    const consumer = createConsumerRoot('po-packed-web-');
    runtimeRoots.push(consumer.root);
    const web = await packWorkspacePackage(name, 'packages/clients/po-web', packRoot);
    expect(web.packedManifest.bin).not.toHaveProperty('web-test');
    expect(web.packedManifest.dependencies).toHaveProperty('@agimon-ai/po-config');
    const closure = new Map([[name, web]]);
    for (const [dependency, version] of Object.entries(web.sourceManifest.dependencies ?? {})) {
      if (!version.startsWith('workspace:')) continue;
      for (const [key, value] of packedWorkspaceClosure(dependency)) closure.set(key, value);
    }
    const install = await installLocalPackages(consumer, closure, 'packed po-web closure', undefined, 'npm');
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

    const bin = web.packedManifest.bin?.['po-web'];
    if (!bin) throw new Error('Packed po-web bin is missing');
    const entry = path.join(installedPackageRoot(consumer.root, name), bin);
    const home = path.join(consumer.root, 'home');
    const poHome = path.join(home, 'isolated');
    fs.mkdirSync(poHome, { recursive: true });
    const scenario = path.join(consumer.root, 'ownedWebScenario.mjs');
    fs.copyFileSync(new URL('./support/ownedWebScenario.mjs', import.meta.url), scenario);
    const result = await runCommand(
      process.execPath,
      [scenario, entry],
      consumer.root,
      {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        PO_HOME: poHome,
        PI_CODING_AGENT_DIR: path.join(poHome, 'agent'),
        PO_PACKAGE_CATALOG: localPluginCatalog(consumer.root),
        OTEL_SDK_DISABLED: 'true',
      },
      180_000,
    );
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);
it(
  'localizes both packed CLI entry points only when the runtime has a language pack',
  async () => {
    const cliPackage = '@agimon-ai/po-cli';
    const runnerPackage = '@agimon-ai/po-runner';
    const languagePackage = '@agimon-ai/po-lang-zh';
    const consumer = createConsumerRoot('po-packed-locale-');
    const home = createTemporaryRoot('po-packed-locale-home-');
    runtimeRoots.push(consumer.root, home);
    const languagePack = await packWorkspacePackage(languagePackage, 'layers/lang/po-lang-zh', packRoot);
    const install = await installLocalPackages(
      consumer,
      new Map([
        ...packedWorkspaceClosure(cliPackage),
        ...packedWorkspaceClosure(runnerPackage),
        [languagePackage, languagePack],
      ]),
    );
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

    const poHome = path.join(home, '.po');
    const run = (name: string, bin: string, args: string[], environment: NodeJS.ProcessEnv) =>
      runCommand(
        process.execPath,
        [path.join(installedPackageRoot(consumer.root, name), bin), ...args],
        consumer.root,
        {
          HOME: home,
          USERPROFILE: home,
          PO_HOME: poHome,
          OTEL_SDK_DISABLED: 'true',
          ...environment,
        },
      );
    const cliBin = packed(cliPackage).packedManifest.bin?.po;
    if (!cliBin) throw new Error('Packed po bin is missing');
    const runnerBin = packedExportTarget(runnerPackage, './bin/cli', 'import');
    const withoutPack = await run(runnerPackage, runnerBin, ['--help'], { PO_LANG: 'zh-CN' });
    expect(withoutPack.code, withoutPack.stderr).toBe(0);
    expect(withoutPack.stdout).toContain('Usage: po-runner <command>');

    const runtimeScope = path.join(poHome, 'runtime', 'node_modules', '@agimon-ai');
    fs.mkdirSync(runtimeScope, { recursive: true });
    fs.symlinkSync(installedPackageRoot(consumer.root, languagePackage), path.join(runtimeScope, 'po-lang-zh'), 'dir');

    const chinese = { LANG: 'zh_CN.UTF-8' };
    const english = { ...chinese, PO_LANG: 'en' };
    for (const [environment, prefix, error] of [
      [chinese, '用法：', '未知的 api-export 参数：'],
      [english, 'Usage: ', 'Unknown api-export argument: '],
    ] as const) {
      const runner = await run(runnerPackage, runnerBin, ['--help'], environment);
      expect(runner.code, runner.stderr).toBe(0);
      expect(runner.stdout).toContain(`${prefix}po-runner <command>`);
      const help = await run(cliPackage, cliBin, ['sync', '--help'], environment);
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).toContain(`${prefix}po sync [options]`);
      expect(help.stdout).toContain('--prepare-server');
      expect(help.stderr).toBe('');
      const invalid = await run(cliPackage, cliBin, ['api-export', '--other'], environment);
      expect(invalid.code).toBe(1);
      expect(invalid.stderr).toContain(`${error}--other`);
      const version = await run(cliPackage, cliBin, ['--version'], environment);
      expect(version.code, version.stderr).toBe(0);
      expect(version.stdout.trim()).toBe(packed(cliPackage).packedManifest.version);
    }
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);
it(
  'runs child-only sparse worktree setup with installed Git, Sparo and the runner launch bridge',
  async () => {
    const consumer = createConsumerRoot('po-packed-git-setup-');
    runtimeRoots.push(consumer.root);
    const fixtureRoot = fs.realpathSync(consumer.root);
    const home = path.join(fixtureRoot, 'home');
    const temporaryDirectory = path.join(fixtureRoot, 'tmp');
    fs.mkdirSync(home);
    fs.mkdirSync(temporaryDirectory);
    const npmConfig = path.join(home, 'npmrc');
    const npmGlobalConfig = path.join(home, 'global-npmrc');
    fs.writeFileSync(npmConfig, '');
    fs.writeFileSync(npmGlobalConfig, '');
    fs.writeFileSync(path.join(consumer.root, '.npmrc'), 'registry=https://registry.npmjs.org/\n');
    // Whitelist host capabilities, never inherit registry tokens, private npmrc or Po user state.
    const environment: NodeJS.ProcessEnv = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: home,
      USERPROFILE: home,
      PO_HOME: path.join(home, 'po'),
      TMPDIR: temporaryDirectory,
      TMP: temporaryDirectory,
      TEMP: temporaryDirectory,
      SHELL: '/bin/sh',
      LANG: 'C.UTF-8',
      AGENT_TELEMETRY_DISABLED: '1',
      OTEL_SDK_DISABLED: 'true',
      NPM_CONFIG_USERCONFIG: npmConfig,
      NPM_CONFIG_GLOBALCONFIG: npmGlobalConfig,
      NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
    };
    const closure = new Map([
      ...packedWorkspaceClosure('@agimon-ai/po-git'),
      ...packedWorkspaceClosure('@agimon-ai/po-runner'),
    ]);
    expect(closure.has('@agimon-ai/po-sparo')).toBe(true);
    const install = await installLocalPackages(consumer, closure, 'Git setup public packed closure', environment);
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);
    const scenario = path.join(consumer.root, 'gitWorktreeSetupScenario.mjs');
    fs.copyFileSync(new URL('./support/gitWorktreeSetupScenario.mjs', import.meta.url), scenario);
    const result = await runCommand(process.execPath, [scenario], consumer.root, environment, 90_000);
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain('"markerInChildOnly":true');
    expect(result.stdout).toContain('"receipt":true');
    expect(result.stdout).toContain('"wake":true');
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);

describe('system target', () => {
  it('defines a dedicated system Vitest target and config', () => {
    // Targets in this repository are inferred from package.json scripts, so
    // that is where the gate has to be declared for the release workflow to run it.
    expect(readPackageScripts()).toHaveProperty('test-system');
    expect(fs.existsSync(SYSTEM_CONFIG_PATH)).toBe(true);
    expect(readPrepareWorkflow()).toContain(
      'run: node scripts/run-clean-tests.mjs pnpm nx run-many -t test-system --exclude=tag:private-app --excludeTaskDependencies --parallel=1',
    );
  });
});

it.each(['raw', 'tracked'] as const)(
  'runs bounded %s Mastra fan-out with packed extensions, live children, cancellation and parent release',
  async (mode) => {
    const tracked = mode === 'tracked';
    const consumer = createConsumerRoot(`po-packed-${mode}-fanout-`);
    runtimeRoots.push(consumer.root);
    const closure = new Map([
      ...packedWorkspaceClosure('@agimon-ai/po-codemode'),
      ...packedWorkspaceClosure('@agimon-ai/po-team'),
      ...(tracked ? packedWorkspaceClosure('@agimon-ai/po-workflow') : []),
    ]);
    const installed = await installLocalPackages(consumer, closure, `${mode} code-mode fan-out closure`);
    expect(installed.code, installed.stderr).toBe(0);
    await verifyPackedCodemodeFanout(consumer.root, tracked);
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);

it(
  'Calendar sync contract resolves from packed ESM, CommonJS and declarations',
  async () => {
    const consumer = createConsumerRoot('po-calendar-contract-');
    runtimeRoots.push(consumer.root);
    const install = await installLocalPackages(consumer, packedWorkspaceClosure('@agimon-ai/po-calendar'));
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);
    const probe = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const esm = await import('@agimon-ai/po-calendar/calendarEvents');
    const cjs = require('@agimon-ai/po-calendar/calendarEvents');
    for (const api of [esm, cjs]) {
      assert.equal(api.PO_CALENDAR_EVENTS_SERVICE, 'po/calendar-events');
      assert.equal(api.PO_CALENDAR_EVENTS_CONTRACT.po.id, 'po/calendar-events');
    }
  `;
    const result = await runCommand(process.execPath, ['--input-type=module', '-e', probe], consumer.root);
    expect(result.code, result.stderr).toBe(0);
    const declarations = fs.readFileSync(
      path.join(packed('@agimon-ai/po-calendar').unpackedRoot, 'dist/calendarEvents.d.mts'),
      'utf8',
    );
    for (const name of ['CalendarPluginDraft', 'CalendarEventWriter', 'PO_CALENDAR_EVENTS_CONTRACT'])
      expect(declarations).toContain(name);
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);

it(
  'Spreadsheet loads the published GridCraft wasm from its packed install',
  async () => {
    const spreadsheet = await packWorkspacePackage('@agimon-ai/po-spreadsheet', 'layers/web/po-spreadsheet', packRoot);
    const engine = '@agimon-ai/gridcraft-wasm';
    expect(spreadsheet.packedManifest.dependencies?.[engine]).toBe(spreadsheet.sourceManifest.dependencies?.[engine]);
    expect(fs.existsSync(path.join(spreadsheet.unpackedRoot, 'vendor'))).toBe(false);
    // The server root resolves the engine from its own package; the built entry must still name it.
    expect(fs.readFileSync(path.join(spreadsheet.unpackedRoot, 'dist/extensions/server.mjs'), 'utf8')).toContain(
      engine,
    );

    const closure = new Map([['@agimon-ai/po-spreadsheet', spreadsheet]]);
    for (const [name, version] of Object.entries(spreadsheet.sourceManifest.dependencies ?? {}))
      if (version.startsWith('workspace:')) for (const entry of packedWorkspaceClosure(name)) closure.set(...entry);
    const consumer = createConsumerRoot('po-spreadsheet-wasm-');
    runtimeRoots.push(consumer.root);
    const install = await installLocalPackages(consumer, closure, 'spreadsheet closure');
    expect(install.code, `${install.stderr}\n${install.stdout}`).toBe(0);

    // Run from inside the installed package so resolution walks the same node_modules the server does.
    const installed = fs.realpathSync(installedPackageRoot(consumer.root, '@agimon-ai/po-spreadsheet'));
    const probe = path.join(installed, 'wasm-probe.mjs');
    fs.writeFileSync(
      probe,
      `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { fileURLToPath } from 'node:url';
      const wasm = await import(import.meta.resolve('${engine}'));
      await wasm.default({ module_or_path: fs.readFileSync(fileURLToPath(import.meta.resolve('${engine}/wasm'))) });
      const book = new wasm.Workbook(fs.readFileSync(process.argv[2]));
      book.set_cell('Open', 'A1', '5');
      assert.equal(JSON.parse(book.view('Open', 0, 1, 2)).sheet.rows[0][1].text, '10');
      assert.throws(() => book.set_cell('Locked', 'A1', '1'), /Protected sheet/);
    `,
    );
    const fixture = path.join(REPOSITORY_ROOT, 'layers/web/po-spreadsheet/tests/fixtures/spike.xlsx');
    const result = await runCommand(process.execPath, [probe, fixture], consumer.root);
    expect(result.code, result.stderr).toBe(0);
  },
  SYSTEM_HOOK_TIMEOUT_MS,
);
