import type { HarnessTelemetry } from '../composition/runtimeLogSinkTelemetry';
import type { HarnessOptions } from '../composition/types/harness';
import type { BaseCommand } from './commands/baseCommand';
import { cliText } from './locale';
import { parseHarnessArgs } from './options';
import { runProgram } from './program';

/**
 * Main CLI Application
 *
 * Owns command registration and dispatch. Preparation is shared: the context
 * is built once and handed to whichever command claims the run.
 */
async function selectHarnessCommand(
  options: HarnessOptions,
): Promise<
  (context: import('../builders/cli/harnessContext').HarnessContext, telemetry: HarnessTelemetry) => Promise<number>
> {
  if (options.emitMcp) return (await import('./commands/emit-mcp')).runEmitMcp;
  if (options.explain) return (await import('./commands/explain')).runExplain;
  throw new Error(
    cliText(
      'cli.error.noHarnessCommand',
      'No harness command selected: pass --explain or --emit-mcp, or run po to start po-web.',
    ),
  );
}
async function selectLegacyCommand(options: HarnessOptions): Promise<BaseCommand> {
  if (options.emitMcp) {
    const { EmitMcpCommand } = await import('./commands/emit-mcp');
    return new EmitMcpCommand();
  }
  if (options.explain) {
    const { ExplainCommand } = await import('./commands/explain');
    return new ExplainCommand();
  }
  throw new Error(
    cliText(
      'cli.error.noHarnessCommand',
      'No harness command selected: pass --explain or --emit-mcp, or run po to start po-web.',
    ),
  );
}
/**
 * The terminal app reads only what sync prepared. Packages the selected layers name that do not
 * resolve yet start a detached background sync from the repository, which registers it as a
 * workspace so sync covers its packages, and they arrive on the next launch.
 */
export async function requestUnsyncedPackages(
  repoRoot: string,
  context: Pick<
    import('../builders/cli/harnessContext').HarnessContext,
    'presetsConfig' | 'selectedLayers' | 'environment'
  >,
): Promise<void> {
  const [{ missingLayerPackageSpecifiers }, { createLayerResolvers }, { createBackgroundSync }] = await Promise.all([
    import('../composition/layerPackageInstaller'),
    import('../builders/cli/extensionAssembler'),
    import('../builders/server/backgroundSync'),
  ]);
  const missing = missingLayerPackageSpecifiers(
    context.presetsConfig,
    context.selectedLayers,
    createLayerResolvers(repoRoot, context.environment),
  );
  if (missing.length === 0) return;
  const notice = (message: string): void => {
    process.stderr.write(`${message}\n`);
  };
  const started = await createBackgroundSync({
    environment: context.environment,
    onNotice: notice,
    detached: true,
    repoRoot,
  }).request('the terminal app found unsynced packages');
  notice(
    started
      ? cliText(
          'cli.packages.backgroundSync',
          'Po is syncing {packages} in the background; they arrive on the next launch.',
          { packages: missing.join(', ') },
        )
      : missing.length === 1
        ? cliText('cli.packages.unsyncedOne', '{packages} is not synced; run po sync to prepare them.', {
            packages: missing.join(', '),
          })
        : cliText('cli.packages.unsyncedMany', '{packages} are not synced; run po sync to prepare them.', {
            packages: missing.join(', '),
          }),
  );
}
/** Only the diagnostic commands consume a harness context; bare `po` runs po-web. */
function wantsHarnessCommand(options: Pick<HarnessOptions, 'emitMcp' | 'explain'>): boolean {
  return Boolean(options.emitMcp) || options.explain;
}
function createCliApplication(initialTelemetry?: HarnessTelemetry) {
  let telemetry = initialTelemetry;
  let ownsTelemetry = false;
  let disposeObservability: (() => Promise<void>) | undefined;
  async function getTelemetry(
    suppliedEnvironment: Record<string, string | undefined> | undefined,
    cwd: string,
    cliLogLevel?: import('@agimon-ai/po-contract/observability').PoLogLevel,
  ): Promise<HarnessTelemetry> {
    if (telemetry) return telemetry;
    const [
      { createHarnessTelemetry },
      { resolvePoLogLevel },
      { cliHost },
      { isNamedPoEnvironment, readHostServerLogLevel },
    ] = await Promise.all([
      import('../composition/runtimeLogSinkTelemetry'),
      import('@agimon-ai/po-contract/observability'),
      import('../bin/hostBootstrap'),
      import('../builders/server/hostTelemetry'),
    ]);
    const environment = suppliedEnvironment ?? cliHost.runtime.environment ?? {};
    const namedEnvironment = isNamedPoEnvironment(environment);
    const configLogLevel = await readHostServerLogLevel(environment.HOME ?? cliHost.homeDirectory, environment);
    const resolvedLogLevel = resolvePoLogLevel({
      cliLogLevel,
      env: environment,
      configLogLevel,
      namedEnvironment,
    });
    const notice = (message: string): void => {
      process.stderr.write(`${message}\n`);
    };
    if (resolvedLogLevel.invalidEnvValue !== undefined) {
      notice(
        `[po] Invalid PO_LOG_LEVEL=${JSON.stringify(resolvedLogLevel.invalidEnvValue)}; using ${resolvedLogLevel.level}.`,
      );
    }
    if (environment.PO_TELEMETRY_BACKEND === 'effect') {
      const [{ HostTelemetry }, { NodeObservabilityLive }, { ManagedRuntime }, { resolveHostTelemetry }] =
        await Promise.all([
          import('@agimon-ai/po-contract'),
          import('../bin/hostBootstrap').then(({ cliHost }) => cliHost.drivers),
          import('effect'),
          import('../builders/server/hostTelemetry'),
        ]);
      const settings = await resolveHostTelemetry({
        cwd,
        env: environment,
        notice,
        serviceName: 'po',
        minimumLogLevel: resolvedLogLevel.level,
        consoleLogs: namedEnvironment,
      });
      if (settings === undefined) throw new Error('Effect telemetry was selected without host settings.');
      const runtime = ManagedRuntime.make(NodeObservabilityLive(settings));
      disposeObservability = () => runtime.dispose();
      const host = await runtime.runPromise(HostTelemetry);
      telemetry = createHarnessTelemetry({
        env: environment,
        cwd,
        host,
        minimumLogLevel: resolvedLogLevel.level,
        warn: notice,
      });
    } else {
      // Legacy startup callbacks and lifecycle events buffer until shutdown to preserve launcher latency.
      telemetry = createHarnessTelemetry({
        env: environment,
        cwd,
        minimumLogLevel: resolvedLogLevel.level,
        deferSpans: true,
      });
    }
    ownsTelemetry = true;
    return telemetry;
  }

  async function runHarness(options: HarnessOptions): Promise<number> {
    const telemetry = await getTelemetry(options.environment, options.cwd, options.logLevel);
    const [{ buildHarnessContext }, { HARNESS_EVENT }] = await Promise.all([
      import('../builders/cli/harnessContext'),
      import('../composition/runtimeLogSinkTelemetry'),
    ]);
    return telemetry.runInSpan(
      'po_pi.run',
      {
        'harness.preset': options.preset,
        'harness.domain_count': options.domains.length,
        'harness.agents': options.agents,
        'harness.mcp': options.mcp,
        ...(options.profile ? { 'harness.profile': options.profile } : {}),
      },
      async () => {
        const context = await buildHarnessContext(options, telemetry);
        try {
          await requestUnsyncedPackages(options.repoRoot, context);
          const command = await selectHarnessCommand(context.options);
          // Selection uses the same resolved options used to build the context.
          return await command(context, telemetry);
        } catch (error) {
          await telemetry.recordError(HARNESS_EVENT.cliFailed, error);
          throw error instanceof Error ? error : new Error('Po harness failed.', { cause: error });
        } finally {
          await context.cleanup();
        }
      },
    );
  }

  async function run(args: string[]): Promise<number> {
    if (args[0] === 'compat')
      throw new Error(cliText('cli.error.retiredCompat', 'po compat has been retired. Use native Po sessions.'));
    const code = await runProgram(args);
    if (code !== undefined) return code;
    const initial = parseHarnessArgs(args);
    // Bare po sets up a new home, then serves the web console.
    // so they pass through untouched and never reach repository configuration here.
    if (!wantsHarnessCommand(initial.options)) {
      const { runStart } = await import('./commands/start');
      return runStart(args);
    }
    const telemetry = await getTelemetry(initial.options.environment, initial.options.cwd, initial.options.logLevel);
    const [{ resolveHarnessOptions }, { toFailureReporter }] = await Promise.all([
      import('./harnessOptions'),
      import('../composition/runtimeLogSinkTelemetry'),
    ]);
    const options = await resolveHarnessOptions({ args, report: toFailureReporter(telemetry) });
    return runHarness(options);
  }

  async function shutdown(): Promise<void> {
    try {
      if (ownsTelemetry) await telemetry?.shutdown();
    } finally {
      await disposeObservability?.();
    }
  }
  return { run, runHarness, shutdown };
}
/** Public compatibility API; execution is implemented by the application functions. */
export class CliApp {
  private readonly app: ReturnType<typeof createCliApplication>;
  constructor(telemetry?: HarnessTelemetry) {
    this.app = createCliApplication(telemetry);
  }
  selectCommand(options: HarnessOptions): Promise<BaseCommand> {
    return selectLegacyCommand(options);
  }
  runHarness(options: HarnessOptions): Promise<number> {
    return this.app.runHarness(options);
  }
  run(args: string[]): Promise<number> {
    return this.app.run(args);
  }
  shutdown(): Promise<void> {
    return this.app.shutdown();
  }
}

/**
 * Convenience wrapper kept so the binary and tests need no CliApp knowledge.
 *
 * Telemetry is shut down here rather than inside runHarness, because this is
 * the only scope that owns the process: flushing earlier would drop the records
 * a later command still emits.
 */
export async function runCli(args: string[]): Promise<number> {
  const app = createCliApplication();
  try {
    return await app.run(args);
  } finally {
    await app.shutdown();
  }
}

/** Runs an already-resolved option set, skipping argument parsing. */
export async function runHarness(options: HarnessOptions): Promise<number> {
  const app = createCliApplication();
  try {
    return await app.runHarness(options);
  } finally {
    await app.shutdown();
  }
}
