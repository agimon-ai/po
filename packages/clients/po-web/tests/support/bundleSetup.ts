import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { globalPoConfigDirectory } from '@agimon-ai/po-config';
import { FIXED_CORE_PACKAGES } from '@agimon-ai/po-core/web';

import { pluginPackageRoots } from './pluginRoots';

/** A fixture plugin whose tool renderer throws on demand, so the timeline's fallback can be proved. */
const crashRoot = fileURLToPath(new URL('../fixtures/crash-plugin', import.meta.url));
const templateRoot = fileURLToPath(new URL('../fixtures/template-plugin', import.meta.url));

/** Env vars the cockpit fixture reads for the controlled global web build. */
export const WEB_BUILD_ENV = 'PO_E2E_WEB_BUILD';
export const SYNCED_HOME_ENV = 'PO_E2E_SYNCED_HOME';
export const SYNCED_WORK_ROOT_ENV = 'PO_E2E_SYNCED_WORK_ROOT';
/** The record `po sync` writes into a complete global web build directory. */
export const WEB_BUILD_RECORD = 'build.json';

/** The one complete `<home>/build/web/<key>` directory a fresh home holds after `po sync --global`. */
export function readWebBuildDirectory(poHome: string): string {
  const buildsRoot = path.join(poHome, 'build', 'web');
  const builds = fs.existsSync(buildsRoot)
    ? fs
        .readdirSync(buildsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(buildsRoot, entry.name, WEB_BUILD_RECORD)))
        .map((entry) => path.join(buildsRoot, entry.name))
    : [];
  if (builds.length !== 1)
    throw new Error(`Expected one global web build in ${buildsRoot}, found ${String(builds.length)}.`);
  return builds[0]!;
}

const execFileAsync = promisify(execFile);
const fixedCorePackages = new Set<string>(FIXED_CORE_PACKAGES);

/**
 * Only fixed host packages are activated automatically; selectable packages that
 * happen to live under `packages/foundations` (such as `@agimon-ai/po-codemode`)
 * must still be listed in `presets.yaml`.
 */
export function isSelectablePluginPackage(packageRoot: string): boolean {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    name?: string;
  };
  return manifest.name === undefined || !fixedCorePackages.has(manifest.name);
}

/**
 * Playwright global setup: name every plugin package in an isolated global
 * presets.yaml and let `po sync --global` produce the one global web build for
 * it. Every test serves that build without sharing the developer's Po state or
 * rebuilding browser assets per test. `extraRoots` adds packages a run needs on
 * top of the shipped ones, such as a person's own customisation package.
 */
export async function globalSetup(_config?: unknown, extraRoots: readonly string[] = []): Promise<() => void> {
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-e2e-sync-'));
  const homeDir = path.join(testRoot, 'home');
  const agentDir = path.join(homeDir, '.po', 'agent');
  const workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
  const cli = path.join(workspaceRoot, 'packages', 'cli', 'po-cli', 'dist', 'bin', 'cli.mjs');
  fs.mkdirSync(agentDir, { recursive: true });
  const syncEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_CODING_AGENT_DIR: agentDir,
    PO_ROOT: workspaceRoot,
  };
  const inheritedPrefixes = ['AGENT_HARNESS_', 'PO_', 'PO_PI_', 'PI_SUBAGENT_'];
  for (const key of Object.keys(syncEnv)) {
    if (inheritedPrefixes.some((prefix) => key.startsWith(prefix))) delete syncEnv[key];
  }
  // The stripped environment, so a run started inside a Po session cannot resolve that session's own home.
  const globalRoot = globalPoConfigDirectory(homeDir, syncEnv, path);
  fs.mkdirSync(globalRoot, { recursive: true });
  const packages = pluginPackageRoots();
  const packageLines = [
    // Exclude only fixed host packages, which the host activates itself and rejects
    // as feature selections; selectable packages under packages/foundations remain.
    ...packages.filter((entry) => isSelectablePluginPackage(entry.root)).map((entry) => entry.root),
    crashRoot,
    templateRoot,
    ...extraRoots,
  ]
    .map((root) => `    - ${JSON.stringify(root)}`)
    .join('\n');
  fs.writeFileSync(
    path.join(globalRoot, 'presets.yaml'),
    `default:
  packages:
${packageLines}
layers: {}
defaultPreset: minimal
preset:
  minimal:
    description: All-plugin web E2E fixture.
    layers: []
`,
  );
  // The fixture names checkout packages directly. Do not install a release catalog from another build.
  const catalog = path.join(testRoot, 'catalog.json');
  fs.writeFileSync(catalog, JSON.stringify({ version: 1, packages: {}, install: [] }));
  syncEnv.PO_PACKAGE_CATALOG = catalog;
  // The browser fixture consumes only the global web build; native bundling has its own checks.
  await execFileAsync(process.execPath, [cli, 'sync', '--global', '--defer-native'], {
    cwd: globalRoot,
    // The host under test is this checkout's po-web, not whatever the temporary home resolves.
    env: { ...syncEnv, PO_ROOT: globalRoot, PO_WEB_PACKAGE_ROOT: fileURLToPath(new URL('../..', import.meta.url)) },
    maxBuffer: 16 * 1024 * 1024,
  }).catch((error: unknown) => {
    // Playwright prints only the message, so carry the sync's own output into it.
    const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
    throw new Error(`po sync --global failed:\n${stderr}\n${stdout}\n${localBuildFailures(globalRoot)}`, {
      cause: error,
    });
  });
  const webBuild = readWebBuildDirectory(globalRoot);
  const workRoot = fs.mkdtempSync(path.join(workspaceRoot, 'node_modules', '.po-e2e-'));
  const previousBuild = process.env[WEB_BUILD_ENV];
  const previousHome = process.env[SYNCED_HOME_ENV];
  const previousWorkRoot = process.env[SYNCED_WORK_ROOT_ENV];
  process.env[WEB_BUILD_ENV] = webBuild;
  process.env[SYNCED_HOME_ENV] = homeDir;
  process.env[SYNCED_WORK_ROOT_ENV] = workRoot;
  return () => {
    fs.rmSync(testRoot, { recursive: true, force: true });
    fs.rmSync(workRoot, { recursive: true, force: true });
    if (previousBuild === undefined) delete process.env[WEB_BUILD_ENV];
    else process.env[WEB_BUILD_ENV] = previousBuild;
    if (previousHome === undefined) delete process.env[SYNCED_HOME_ENV];
    else process.env[SYNCED_HOME_ENV] = previousHome;
    if (previousWorkRoot === undefined) delete process.env[SYNCED_WORK_ROOT_ENV];
    else process.env[SYNCED_WORK_ROOT_ENV] = previousWorkRoot;
  };
}

// Playwright loads the global setup through its default export.
export { globalSetup as default };

/** Sync's progress line only reports a count; preserve the actual package failures. */
export function localBuildFailures(globalRoot: string): string {
  const report = path.join(globalRoot, 'build', 'last-attempt.json');
  try {
    const { roots } = JSON.parse(fs.readFileSync(report, 'utf8')) as {
      roots: { unsynced: { selector: string; reason: string; stderr?: string[] }[] }[];
    };
    return roots
      .flatMap(({ unsynced }) =>
        unsynced.map(({ selector, reason, stderr }) => [selector, reason, ...(stderr ?? [])].join('\n')),
      )
      .join('\n');
  } catch {
    // Failure before the report was written must not mask the sync's own output.
    return '';
  }
}
