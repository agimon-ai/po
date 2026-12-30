import { globalPoConfigDirectory, readPoConfigLenient } from '@agimon-ai/po-config/config';
import { readPresetsConfigLenient } from '@agimon-ai/po-config/presets';
import type { ConfigDiagnostic, ConfigDiagnosticKind } from '@agimon-ai/po-config/types';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../../bin/hostBootstrap';
import { createLayerResolvers } from '../../../builders/cli/extensionAssembler';
import { readGlobalNativeBuildStatus } from '../../../builders/native';
import { syncParentPid } from '../../../builders/server/backgroundSync';
import { readGlobalWebBuildStatus } from '../../../builders/web';
import { HARNESS_STATE_POINTER } from '../../../composition/harnessState';
import { missingLayerPackageSpecifiers } from '../../../composition/layerPackageInstaller';
import { resolvePoConfigurationRoot } from '../../../composition/repository';
import {
  formatSyncResult,
  globalWebPluginRoots,
  localBuildReadiness,
  runSync as runSyncService,
  type DeferredArtifact,
  type SyncDeps,
  type SyncEvent,
  syncExitCode,
} from '../../../composition/syncService';
import { cliText } from '../../locale';
import { PO_DOMAINS_ENV, PO_PRESET_ENV, PO_PROFILE_ENV } from '../../matrixOptions';
import { parseSyncArgs } from '../../setupProgram';
import { colorEnabled, createPalette } from '../../terminalStyle';
import { collectConfigProblemsAsync, formatConfigDiagnostic } from '../doctor/configProblems';
import { SyncProgress, type SyncProgressOutput, type SyncStepDone } from './presenter';

/**
 * `po sync`: install what every root's configuration names and ensure the global builds.
 *
 * The roots are the Po home, every registered workspace and the current repository, which
 * sync registers unless `--global` is given. The server composes every session live from
 * configuration and installed packages, so sync only makes sure the packages are there
 * and the one global web build (and the MCP app build) for the current plugin set exists.
 * Then, when no other Po host runs, it prunes old builds and the package store.
 */

const SYNC_COMMAND = 'sync';
export interface ParsedSyncArgs {
  readonly check: boolean;
  readonly doctor: boolean;
  readonly globalOnly: boolean;
  readonly json: boolean;
  readonly skipArtifactBuilds: boolean;
  readonly prepareServer: boolean;
  readonly deferArtifacts: DeferredArtifact[];
}

export { parseSyncArgs };
const HARNESS_ROOT_ENV = 'PO_ROOT';
const PRIVATE_DIRECTORY_MODE = 0o700;
export interface SyncRoots {
  globalOnly: boolean;
  globalRoot: string;
  sourceRoot: string;
  targetRoot: string;
}

/** Resolves the configuration source and the root whose packages are installed. */
export async function resolveSyncRoots(
  args: readonly string[] | boolean,
  environment: Record<string, string | undefined> = process.env,
  currentDirectory = process.cwd(),
  homeDirectory = environment.HOME ?? cliHost.homeDirectory,
): Promise<SyncRoots> {
  const globalRoot = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const inheritedRoot = environment[HARNESS_ROOT_ENV];
  const sourceRoot = inheritedRoot
    ? cliHost.path.resolve(inheritedRoot)
    : await resolvePoConfigurationRoot(currentDirectory, homeDirectory);
  const globalOnly = typeof args === 'boolean' ? args : parseSyncArgs(args).globalOnly;
  return { globalOnly, globalRoot, sourceRoot, targetRoot: globalOnly ? globalRoot : sourceRoot };
}

const GLOBAL_SCOPE_INHERITED_KEYS = [
  HARNESS_ROOT_ENV,
  HARNESS_STATE_POINTER,
  PO_PRESET_ENV,
  PO_DOMAINS_ENV,
  PO_PROFILE_ENV,
] as const;

/** Removes workspace-only state before a global root is resolved. */
export function environmentForSyncScope(
  environment: Record<string, string | undefined>,
  globalOnly: boolean,
): Record<string, string | undefined> {
  if (!globalOnly) return environment;
  const scoped = { ...environment };
  for (const key of GLOBAL_SCOPE_INHERITED_KEYS) delete scoped[key];
  return scoped;
}

type SyncOutput = SyncProgressOutput;

export interface SyncCommandOptions {
  readonly parsed?: ParsedSyncArgs;
  /** Test/embedding override; normal CLI execution uses the process home. */
  homeDirectory?: string;
  /** Test seams for the install, build and bundle steps and the lock. */
  deps?: Partial<SyncDeps>;
}

const DIAGNOSTIC_GROUP_ORDER: readonly ConfigDiagnosticKind[] = ['unknown-key', 'invalid-value', 'scope'];

function configGroupLabel(kind: ConfigDiagnosticKind): string {
  if (kind === 'unknown-key') return cliText('cli.sync.configGroup.unknownKey', 'unknown keys');
  if (kind === 'invalid-value') return cliText('cli.sync.configGroup.invalidValue', 'invalid values');
  return cliText('cli.sync.configGroup.scope', 'out-of-scope keys');
}

/**
 * Reports config problems sync tolerated during lenient loading, grouped by kind.
 *
 * Never fatal in plain `po sync` or `--check`: valid sibling settings still load so a stray key,
 * invalid field, or out-of-scope entry does not block a build. Strict validation lives in
 * `po sync --doctor` and `po doctor`.
 */
function writeConfigDiagnostics(diagnostics: readonly ConfigDiagnostic[], output: SyncOutput): void {
  if (diagnostics.length === 0) return;
  const groups = new Map<ConfigDiagnosticKind, ConfigDiagnostic[]>();
  for (const entry of diagnostics) {
    const kind: ConfigDiagnosticKind = entry.kind ?? 'unknown-key';
    const bucket = groups.get(kind) ?? [];
    bucket.push(entry);
    groups.set(kind, bucket);
  }
  const sections: string[] = [];
  for (const kind of DIAGNOSTIC_GROUP_ORDER) {
    const entries = groups.get(kind);
    if (!entries || entries.length === 0) continue;
    const header = `  ${configGroupLabel(kind)} (${String(entries.length)}):`;
    const lines = entries.map((entry) => `    ${formatConfigDiagnostic(entry)}`);
    sections.push([header, ...lines].join('\n'));
  }
  output.write(
    cliText(
      'cli.sync.configWarnings',
      'warning:  config has {value1} problem(s); continuing with valid settings (run po sync --doctor or po doctor for strict validation)\n{value2}\n',
      { value1: String(diagnostics.length), value2: sections.join('\n') },
    ),
  );
}

/** Renders service events through the step presenter, as text for a terminal or a pipe. */
function textRenderer(output: SyncOutput): (event: SyncEvent) => void {
  const progress = new SyncProgress(output);
  const open = new Map<string, SyncStepDone>();
  return (event) => {
    if (event.type === 'start') open.set(event.label, progress.start(event.label, event.message));
    else if (event.type === 'done') {
      open.get(event.label)?.(event.summary);
      open.delete(event.label);
    } else if (event.type === 'line') progress.line(event.label, event.message);
    else output.write(formatSyncResult(event.result, cliText));
  };
}

function jsonLine(output: SyncOutput, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}

/**
 * What `--check` and `po doctor` report.
 *
 * Problems are missing packages, in this root and in the global configuration every session
 * also loads, a local package of any admitted root whose sources changed since its last build, and
 * a missing global web or native build. Warnings are roots the web build leaves out (another
 * admitted workspace whose configuration cannot be composed) and local packages sync refuses to
 * build (an untrusted workspace, a path outside it): worth saying, but not something this sync
 * can fix, so they never make the check fail.
 */
export async function syncReadiness(
  targetRoot: string,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  t: typeof cliText = (_key, fallback, vars) => formatMessage(fallback, vars),
): Promise<{ packages: string[]; local: string[]; web: string[]; native: string[]; warnings: string[] }> {
  const missingIn = async (root: string): Promise<string[]> => {
    const config = (
      await readPresetsConfigLenient(cliHost.files(), root, BACKGROUND_CONTEXT, {
        path: cliHost.path,
        homeDirectory,
        environment,
      })
    ).config;
    return missingLayerPackageSpecifiers(config, Object.keys(config.layers), createLayerResolvers(root, environment));
  };
  const globalRoot = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const packages = [
    ...(await missingIn(targetRoot)).map((specifier) =>
      t('cli.sync.packageMissing', 'configured package is not installed: {value1}', { value1: specifier }),
    ),
    ...(cliHost.path.resolve(targetRoot) === cliHost.path.resolve(globalRoot)
      ? []
      : (await missingIn(globalRoot)).map((specifier) =>
          t('cli.sync.globalPackageMissing', 'global package is not installed: {value1} (run po sync --global)', {
            value1: specifier,
          }),
        )),
  ];
  const { stale: local, refused } = await localBuildReadiness(targetRoot, homeDirectory, environment);
  const warnings = refused.map((entry) => t('cli.sync.localPackage', 'local package {value1}', { value1: entry }));
  // Plugin roots resolve from installed packages, so the build key means nothing until they are.
  if (packages.length > 0) return { packages, local, web: [], native: [], warnings };
  const pluginRoots = await globalWebPluginRoots(
    targetRoot,
    homeDirectory,
    environment,
    (message) => warnings.push(message),
    t,
  );
  const status = await readGlobalWebBuildStatus({ poHome: globalRoot, pluginRoots, environment });
  const web =
    status.status === 'missing'
      ? [t('cli.sync.webMissing', 'global web build {value1} is missing', { value1: status.key })]
      : status.status === 'failed'
        ? [t('cli.sync.webFailed', 'global web build cannot be resolved: {value1}', { value1: status.reason })]
        : [];
  const nativeStatus = await readGlobalNativeBuildStatus({ poHome: globalRoot, pluginRoots });
  const native =
    nativeStatus.status === 'missing'
      ? [t('cli.sync.nativeMissing', 'global native build {value1} is missing', { value1: nativeStatus.key })]
      : nativeStatus.status === 'failed'
        ? [
            t('cli.sync.nativeFailed', 'global native build cannot be resolved: {value1}', {
              value1: nativeStatus.reason,
            }),
          ]
        : [];
  return { packages, local, web, native, warnings };
}

/** Verify the checkout's generated SQL, snapshots, migration locks and bundles without modifying files. */
export async function migrationLockProblems(root: string): Promise<string[]> {
  const files = cliHost.files(root);
  // Never execute a checker supplied by an arbitrary workspace. Only a CLI running
  // from this checkout can verify its executable bundles; other roots stay data-only.
  const commandPath = cliHost.path
    .relative(root, import.meta.dirname)
    .split(cliHost.path.sep)
    .join('/');
  if (/^packages\/cli\/po-cli\/(?:dist(?:\/.*)?|src\/cli\/commands\/sync)$/u.test(commandPath)) {
    try {
      if (!cliHost.execPath) return ['Host executable unavailable.'];
      let stderr = '';
      const result = getOrThrow(
        await files.exec(
          [cliHost.execPath, 'scripts/check-db-migrations.mjs'],
          {
            cwd: root,
            onOutput(text, _, info) {
              if (info.stream === 'stderr') stderr = (stderr + text).slice(-65536);
            },
          },
          BACKGROUND_CONTEXT,
        ),
      );
      if (result.exitCode !== 0) return [stderr.trim() || `Migration checker exited with code ${result.exitCode}`];
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  }
  return [];
}

/**
 * Installs every root's configured packages, then ensures the global web build and the MCP app build.
 *
 * Exit codes: 0 when the sync is ok or had nothing to do, 1 when it failed or only partly
 * succeeded, 75 when another sync holds the lock. With `--json`, each progress event is one
 * JSON line and the final line is the `SyncReport`.
 */
export async function synchronize(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
  currentDirectory = process.cwd(),
  output: SyncOutput = process.stdout,
  commandOptions: SyncCommandOptions = {},
): Promise<number> {
  const parsed = commandOptions.parsed ?? parseSyncArgs(args);
  const { check, doctor, json, skipArtifactBuilds, deferArtifacts } = parsed;
  const homeDirectory = commandOptions.homeDirectory ?? environment.HOME ?? cliHost.homeDirectory;
  const { globalOnly, globalRoot, sourceRoot, targetRoot } = await resolveSyncRoots(
    parsed.globalOnly,
    environment,
    currentDirectory,
    homeDirectory,
  );
  const scopedEnvironment = environmentForSyncScope(environment, globalOnly);

  if (doctor) {
    const report = await collectConfigProblemsAsync(targetRoot, homeDirectory, scopedEnvironment);
    if (json) {
      if (report.diagnostics.length > 0) {
        jsonLine(output, { type: 'config', severity: 'error', diagnostics: report.diagnostics });
      }
      jsonLine(output, { type: 'doctor', problems: report.problems });
    } else if (report.problems.length === 0) {
      output.write(cliText('cli.sync.doctorClean', 'config:   ok (no problems found)\n'));
    } else {
      output.write(
        cliText('cli.sync.doctorFailed', 'error:    config has {value1} problem(s):\n{value2}\n', {
          value1: String(report.problems.length),
          value2: report.problems.map((problem) => `  ${problem}`).join('\n'),
        }),
      );
    }
    return report.problems.length === 0 ? 0 : 1;
  }

  if (globalOnly && !check)
    getOrThrow(
      await cliHost
        .files(globalRoot)
        .createDir(globalRoot, { recursive: true, mode: PRIVATE_DIRECTORY_MODE }, BACKGROUND_CONTEXT),
    );
  // Sync tolerates unknown keys, invalid values, and out-of-scope entries so valid settings still
  // sync. `po sync --doctor` and `po doctor` run the strict check.
  const presetsConfig = await readPresetsConfigLenient(cliHost.files(), sourceRoot, BACKGROUND_CONTEXT, {
    path: cliHost.path,
    homeDirectory,
    environment: scopedEnvironment,
  });
  const configResult = await readPoConfigLenient(cliHost.files(sourceRoot), sourceRoot, BACKGROUND_CONTEXT, {
    path: cliHost.path,
    homeDirectory,
    environment: scopedEnvironment,
  });
  const diagnostics = [...configResult.diagnostics, ...presetsConfig.diagnostics];
  if (json && diagnostics.length > 0) jsonLine(output, { type: 'config', diagnostics });
  else if (!json) writeConfigDiagnostics(diagnostics, output);
  if (check) {
    const readiness = await syncReadiness(targetRoot, homeDirectory, scopedEnvironment, cliText);
    if (!json)
      for (const warning of readiness.warnings)
        output.write(cliText('cli.sync.warning', 'warning:  {value1}\n', { value1: warning }));
    const problems = [
      ...readiness.packages,
      ...readiness.local,
      ...readiness.web,
      ...readiness.native,
      ...(await migrationLockProblems(sourceRoot)),
    ];
    if (json) {
      jsonLine(output, { type: 'check', warnings: readiness.warnings, problems });
      return problems.length === 0 ? 0 : 1;
    }
    if (problems.length === 0) {
      output.write(cliText('cli.sync.upToDate', 'po sync is up to date\n'));
      return 0;
    }
    output.write(
      cliText('cli.sync.outOfDate', 'po sync is out of date:\n{value1}\n', {
        value1: problems.map((entry) => `  ${entry}`).join('\n'),
      }),
    );
    return 1;
  }

  const origin = syncParentPid(environment) === undefined ? 'cli' : 'background';
  const onEvent = json ? (event: SyncEvent) => jsonLine(output, event) : textRenderer(output);
  const localizedErrors = new Map<string, string>();
  const report = await runSyncService(
    {
      homeDirectory,
      environment: scopedEnvironment,
      globalRoot,
      // --global covers every root but registers no repository.
      ...(globalOnly ? {} : { repoRoot: sourceRoot }),
      // A host's background job leaves a rerun marker when the lock is held instead of failing.
      origin,
      onEvent,
      ...(!json && origin === 'cli'
        ? {
            translateProgress: cliText,
            onErrorPresentation: (raw, display) => {
              localizedErrors.set(raw, display);
            },
          }
        : {}),
      ...(skipArtifactBuilds ? { skipArtifactBuilds: true } : {}),
      ...(parsed.prepareServer && origin === 'cli' ? { prepareServer: true } : {}),
      ...(deferArtifacts.length === 0 ? {} : { deferArtifacts }),
    },
    commandOptions.deps,
  );
  if (json) jsonLine(output, { type: 'report', report });
  else {
    for (const error of report.errors)
      output.write(cliText('cli.sync.error', 'error:    {value1}\n', { value1: localizedErrors.get(error) ?? error }));
    const palette = createPalette(colorEnabled(output, environment));
    if (report.roots.length) {
      const counts = { completed: 0, partial: 0, failed: 0, skipped: 0 };
      for (const root of report.roots) {
        if (report.status === 'noop') counts.skipped++;
        else if (root.status === 'ok') counts.completed++;
        else counts[root.status]++;
      }
      output.write(
        palette.heading(
          cliText(
            'cli.sync.summary',
            'Roots: {completed} completed, {skipped} skipped, {partial} partial, {failed} failed',
            {
              completed: String(counts.completed),
              skipped: String(counts.skipped),
              partial: String(counts.partial),
              failed: String(counts.failed),
            },
          ),
        ) + '\n',
      );
    }
    if (syncExitCode(report.status) !== 0) {
      const next =
        report.status === 'busy'
          ? cliText('cli.sync.retryBusy', 'Wait for the other sync to finish, then run po sync.')
          : cliText('cli.sync.retry', 'Run po doctor, fix the reported problems, then run po sync.');
      output.write(palette.warning(next) + '\n');
    }
  }
  return syncExitCode(report.status);
}

/** Compatibility API. Executables call the command function directly. */
export class SyncCommand {
  readonly name = SYNC_COMMAND;
  private readonly homeDirectory: string | undefined;

  constructor(options: SyncCommandOptions = {}) {
    this.homeDirectory = options.homeDirectory;
  }

  matches(args: string[]): boolean {
    return args[0] === this.name;
  }

  async execute(
    args: string[],
    environment: Record<string, string | undefined> = process.env,
    currentDirectory = process.cwd(),
    output: SyncOutput = process.stdout,
  ): Promise<number> {
    return synchronize(args, environment, currentDirectory, output, { homeDirectory: this.homeDirectory });
  }
}
