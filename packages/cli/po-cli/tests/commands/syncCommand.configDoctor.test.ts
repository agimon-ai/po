import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import type { ConfigDiagnostic } from '@agimon-ai/po-config/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import { ensureMcpAppBuild } from '../../src/builders/server/mcpAppBuild';
import { ensureGlobalWebBuild, readGlobalWebBuildStatus } from '../../src/builders/web';
import { collectConfigProblemsAsync, collectDoctorReport, runDoctor } from '../../src/cli/commands/doctor';
import { parseSyncArgs, synchronize } from '../../src/cli/commands/sync';
import {
  ensureLayerPackages,
  missingLayerPackageSpecifiers,
  packageCatalogHash,
  runtimeLayerPackageSpecifiers,
} from '../../src/composition/layerPackageInstaller';
import { ensureProviderPackages, providerPackagesNeedSync } from '../../src/composition/providerPackages';
import { pruneAfterSync } from '../../src/composition/syncPrune';

vi.mock('../../src/composition/layerPackageInstaller', () => ({
  ensureLayerPackages: vi.fn(),
  missingLayerPackageSpecifiers: vi.fn(),
  runtimeLayerPackageSpecifiers: vi.fn(),
  catalogInstallSpecifiers: vi.fn().mockResolvedValue([]),
  catalogPackageRoots: vi.fn().mockResolvedValue([]),
  packageCatalogHash: vi.fn().mockResolvedValue('catalogue-hash'),
}));
vi.mock('../../src/composition/providerPackages', () => ({
  ensureProviderPackages: vi.fn(),
  providerPackagesNeedSync: vi.fn(),
}));
vi.mock('../../src/composition/syncPrune', () => ({ pruneAfterSync: vi.fn() }));
vi.mock('../../src/builders/server/mcpAppBuild', () => ({
  ensureMcpAppBuild: vi.fn(),
  mcpAppKey: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/builders/server/mcpBundle', () => ({ mcpPluginCandidates: vi.fn().mockResolvedValue([]) }));
vi.mock('../../src/builders/native', () => ({
  ensureGlobalNativeBuild: vi.fn().mockResolvedValue({ status: 'skipped', reason: 'no native plugins' }),
  readGlobalNativeBuildStatus: vi.fn().mockResolvedValue({ status: 'current', key: 'native-key' }),
}));
vi.mock('../../src/builders/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/builders/web')>()),
  ensureGlobalWebBuild: vi.fn(),
  readGlobalWebBuildStatus: vi.fn(),
}));

const CLEAN_PRESETS = `layers: {}
defaultPreset: copilot
preset:
  copilot: []
`;

const PRESETS_WITH_UNKNOWN = `layers:
  extra:
    packages: []
    futurePresetsKey: true
defaultPreset: copilot
preset:
  copilot: [extra]
`;

const temporaryRoots: string[] = [];

function createFixture(options: { broken?: boolean } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-sync-doctor-')));
  temporaryRoots.push(base);
  const home = path.join(base, 'home');
  const globalRoot = globalPoConfigDirectory(home, undefined, cliHost.path);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
  fs.mkdirSync(globalRoot, { recursive: true });

  if (options.broken) {
    fs.writeFileSync(
      path.join(globalRoot, 'config.yaml'),
      `providers:
  packages:
    - npm:@example/custom-provider
extraHostKey: true
`,
    );
    fs.writeFileSync(
      path.join(repo, '.po', 'config.yaml'),
      `projectTrust: invalid-trust-value
server:
  watchPackages: true
unknownRepoKey: 123
`,
    );
    fs.writeFileSync(path.join(repo, '.po', 'presets.yaml'), PRESETS_WITH_UNKNOWN);
  } else {
    fs.writeFileSync(path.join(globalRoot, 'config.yaml'), 'projectTrust: ask\n');
    fs.writeFileSync(path.join(repo, '.po', 'config.yaml'), 'projectTrust: always\n');
    fs.writeFileSync(path.join(repo, '.po', 'presets.yaml'), CLEAN_PRESETS);
  }

  return { base, home, globalRoot, repo, environment: { HOME: home } as NodeJS.ProcessEnv };
}

function output() {
  let text = '';
  return {
    write(chunk: unknown) {
      text += String(chunk);
      return true;
    },
    text: () => text,
  };
}

function publish(poHome: string, kind: string, key: string, record: string): void {
  const directory = path.join(poHome, 'build', kind, key);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, record), '{}');
}

beforeEach(() => {
  vi.mocked(ensureLayerPackages).mockResolvedValue({ installed: [], updated: [], unchecked: [] });
  vi.mocked(missingLayerPackageSpecifiers).mockReturnValue([]);
  vi.mocked(runtimeLayerPackageSpecifiers).mockResolvedValue([]);
  vi.mocked(packageCatalogHash).mockResolvedValue('catalogue-hash');
  vi.mocked(ensureProviderPackages).mockResolvedValue({ installed: [], linked: [], failed: [] });
  vi.mocked(providerPackagesNeedSync).mockResolvedValue(false);
  vi.mocked(ensureGlobalWebBuild).mockImplementation(async ({ poHome }) => {
    publish(poHome, 'web', 'web-key', 'build.json');
    return { status: 'built', build: { key: 'web-key', plugins: [] } as never };
  });
  vi.mocked(ensureMcpAppBuild).mockImplementation(async ({ poHome }) => {
    publish(poHome, 'mcp-app', 'mcp-key', 'index.html');
    return { key: 'mcp-key' } as never;
  });
  vi.mocked(readGlobalWebBuildStatus).mockResolvedValue({ status: 'current', key: 'web-key' });
  vi.mocked(pruneAfterSync).mockResolvedValue({ status: 'pruned', builds: [], runtime: { bytes: 0 } });
});

afterEach(() => {
  vi.clearAllMocks();
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('lenient po sync warnings and po sync --doctor', () => {
  it('parses --doctor flag', () => {
    expect(parseSyncArgs(['sync', '--doctor'])).toMatchObject({ doctor: true, check: false, json: false });
    expect(parseSyncArgs(['sync', '--doctor', '--json'])).toMatchObject({ doctor: true, json: true });
  });

  it('exits 0 on plain po sync with grouped warnings and keeps the provider step working', async () => {
    const { home, repo, environment } = createFixture({ broken: true });
    const sink = output();

    const code = await synchronize(['sync'], environment, repo, sink, { homeDirectory: home });

    expect(code).toBe(0);
    const text = sink.text();
    expect(text).toContain('warning:');
    expect(text).toContain('po sync --doctor');
    expect(text).toContain('po doctor');
    expect(text).toContain('unknown keys');
    expect(text).toContain('invalid values');
    expect(text).toContain('out-of-scope keys');
    expect(text).toContain('extraHostKey');
    expect(text).toContain('unknownRepoKey');
    expect(text).toContain('projectTrust');
    expect(text).toContain('server');
    expect(text).toContain('futurePresetsKey');
    expect(text).not.toContain('could not read providers.packages');
    expect(ensureProviderPackages).toHaveBeenCalledWith(
      expect.objectContaining({ sources: ['npm:@example/custom-provider'] }),
    );
  });

  it('keeps --json { type: "config", diagnostics } backward compatible and --check non-fatal on config warnings', async () => {
    const { home, repo, environment } = createFixture({ broken: true });
    const jsonSink = output();

    const jsonCode = await synchronize(['sync', '--json'], environment, repo, jsonSink, { homeDirectory: home });
    expect(jsonCode).toBe(0);
    const lines = jsonSink
      .text()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: 'config', diagnostics: expect.any(Array) });
    expect(((lines[0]?.diagnostics ?? []) as ConfigDiagnostic[]).map((d) => d.kind)).toEqual(
      expect.arrayContaining(['unknown-key', 'invalid-value', 'scope']),
    );

    const checkSink = output();
    const checkCode = await synchronize(['sync', '--check'], environment, repo, checkSink, { homeDirectory: home });
    expect(checkCode).toBe(0);
    expect(checkSink.text()).toContain('po sync is up to date');
  });

  it('exits 1 on po sync --doctor with all problems and zero install or build calls', async () => {
    const { home, repo, environment } = createFixture({ broken: true });
    const sink = output();

    const code = await synchronize(['sync', '--doctor'], environment, repo, sink, { homeDirectory: home });

    expect(code).toBe(1);
    const text = sink.text();
    expect(text).toContain('error:');
    expect(text).toContain('extraHostKey');
    expect(text).toContain('unknownRepoKey');
    expect(text).toContain('projectTrust');
    expect(text).toContain('server');
    expect(text).toContain('futurePresetsKey');
    expect(ensureLayerPackages).not.toHaveBeenCalled();
    expect(ensureGlobalWebBuild).not.toHaveBeenCalled();
    expect(ensureMcpAppBuild).not.toHaveBeenCalled();
    expect(ensureProviderPackages).not.toHaveBeenCalled();
  });

  it('emits structured --doctor --json events with severity error and zero install or build calls', async () => {
    const { home, repo, environment } = createFixture({ broken: true });
    const sink = output();

    const code = await synchronize(['sync', '--doctor', '--json'], environment, repo, sink, { homeDirectory: home });

    expect(code).toBe(1);
    const lines = sink
      .text()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({ type: 'config', severity: 'error', diagnostics: expect.any(Array) }),
      expect.objectContaining({ type: 'doctor', problems: expect.any(Array) }),
    ]);
    expect(((lines[1]?.problems ?? []) as string[]).length).toBeGreaterThanOrEqual(5);
    expect(ensureLayerPackages).not.toHaveBeenCalled();
    expect(ensureGlobalWebBuild).not.toHaveBeenCalled();
    expect(ensureMcpAppBuild).not.toHaveBeenCalled();
    expect(ensureProviderPackages).not.toHaveBeenCalled();
  });

  it('exits 0 on po sync --doctor when config is clean with zero install or build calls', async () => {
    const { home, repo, environment } = createFixture({ broken: false });
    const sink = output();

    const code = await synchronize(['sync', '--doctor'], environment, repo, sink, { homeDirectory: home });

    expect(code).toBe(0);
    expect(sink.text()).toContain('ok');
    expect(ensureLayerPackages).not.toHaveBeenCalled();
    expect(ensureGlobalWebBuild).not.toHaveBeenCalled();
    expect(ensureMcpAppBuild).not.toHaveBeenCalled();
    expect(ensureProviderPackages).not.toHaveBeenCalled();
  });

  it('reports every problem in po doctor via shared collectConfigProblemsAsync without stopping at the first error', async () => {
    const { home, repo, environment } = createFixture({ broken: true });
    const shared = await collectConfigProblemsAsync(repo, home, environment);
    expect(shared.sections['config.yaml'].length).toBeGreaterThanOrEqual(4);
    expect(shared.sections['presets.yaml'].length).toBe(1);

    const report = await collectDoctorReport(environment, repo);
    expect(report.sections.find((s) => s.label === 'config.yaml')?.problems).toEqual(shared.sections['config.yaml']);
    expect(report.sections.find((s) => s.label === 'presets.yaml')?.problems).toEqual(shared.sections['presets.yaml']);

    const sink = output();
    const code = await runDoctor(['doctor'], environment, repo, sink);
    expect(code).toBe(1);
    const text = sink.text();
    expect(text).toContain('extraHostKey');
    expect(text).toContain('unknownRepoKey');
    expect(text).toContain('projectTrust');
    expect(text).toContain('server');
    expect(text).toContain('then run po doctor');
    expect(text).toContain('futurePresetsKey');
  });

  it('allows rootCompositions({ lenient: true }) to succeed and surface presets.yaml diagnostics', async () => {
    const { home, repo, environment } = createFixture({ broken: true });
    const collected: ConfigDiagnostic[] = [];

    const compositions = await rootCompositions({
      root: repo,
      homeDirectory: home,
      environment,
      tolerateUnsynced: true,
      lenient: true,
      onDiagnostics: (entries) => collected.push(...entries),
    });

    expect(compositions.length).toBeGreaterThan(0);
    expect(collected).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'futurePresetsKey', kind: 'unknown-key' })]),
    );
  });
});
