import type { PoHostExecutionBudget } from '@agimon-ai/po-core/packageApi';
import type { PoShellVariables } from '@agimon-ai/po-core/shell';
import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';

import { BashRunService } from '../bashRunService';
import { SystemClock } from '../clock';
import { Launcher } from '../launcher';
import { type LifelineObserver, NodeLifeline } from '../lifeline';
import { LogFile } from '../logFile';
import { LogReader } from '../logReader';
import { NodeProcessControl } from '../processControl';
import { PtyBackendChain } from '../ptyBackendChain';
import { PtyHost } from '../ptyHost';
import { NodePtySpawner } from '../ptySpawner';
import { RmuxBackend } from '../rmuxBackend';
import { RtkProcessor } from '../rtkProcessor';
import type { RunnerEffects } from '../runnerEffects';
import { RunnerNamer } from '../runnerNamer';
import { RunnerPaths } from '../runnerPaths';
import { tryResolveRunnerHostPlatformFromEffects } from '../runnerPlatform';
import { RunnerRegistry } from '../runnerRegistry';
import { NodeSpawner } from '../spawner';
import { TmuxBackend } from '../tmuxBackend';
import type { RunnerDependencies } from './type';
/** Build once on first access, then hand back the same instance. */
function memoize<T>(build: () => T): () => T {
  let value: T | undefined;
  let built = false;
  return () => {
    if (!built) {
      value = build();
      built = true;
    }
    return value as T;
  };
}

/**
 * Builds the extension's service graph.
 *
 * A factory rather than a module-level singleton: the extension owns one graph
 * per session, and tests get a fresh one they can substitute ports on through
 * `overrides` without leaking state between cases.
 *
 * Every slot resolves lazily and memoizes, which keeps the previous container's
 * behaviour: nothing is constructed until it is asked for, so opening the SQLite
 * process registry stays deferred until something actually needs a runner.
 */
export function buildRunnerDependencies(
  overrides: Partial<RunnerDependencies> & {
    effects: RunnerEffects;
    environment: Readonly<Record<string, string | undefined>>;
    cwd?: string;
    variables?: () => PoShellVariables | undefined;
    executionBudget?: PoHostExecutionBudget;
    /** Shared by the sessions of one owner; without it the lifeline starts an observer of its own. */
    lifelineObserver?: LifelineObserver;
    /** Where finished runners are recorded; the CLI records its own invocation instead. */
    telemetry?: Pick<PoTelemetry, 'recordEvent'>;
  },
  defaultBudget: (environment: Readonly<Record<string, string | undefined>>) => PoHostExecutionBudget,
): RunnerDependencies {
  const settings =
    overrides.settings === undefined
      ? undefined
      : Object.freeze({
          ...overrides.settings,
          ...(overrides.settings?.errorPatterns
            ? { errorPatterns: Object.freeze([...overrides.settings.errorPatterns]) }
            : {}),
        });
  const environment = { ...overrides.environment };
  const cwd = overrides.cwd;
  const platform = overrides.platform ?? tryResolveRunnerHostPlatformFromEffects(overrides.effects);
  const clock = memoize(() => overrides.clock ?? new SystemClock());
  const spawner = memoize(() => overrides.spawner ?? new NodeSpawner(platform));
  const processControl = memoize(() => overrides.processControl ?? new NodeProcessControl(platform));
  const ptySpawner = memoize(() => overrides.ptySpawner ?? new NodePtySpawner());
  const paths = memoize(() => {
    if (overrides.paths) return overrides.paths;
    if (!cwd) throw new Error('Runner paths require an admitted working directory.');
    return new RunnerPaths(cwd, environment, platform, overrides.effects);
  });
  const lifeline = memoize(
    () =>
      overrides.lifeline ??
      new NodeLifeline(paths(), environment, overrides.lifelineObserver, platform, overrides.effects),
  );
  const processRegistry = memoize(() => overrides.processRegistry ?? platform?.hostRegistries);
  const runnerRegistry = memoize(
    () =>
      overrides.runnerRegistry ??
      new RunnerRegistry(
        overrides.effects,
        paths(),
        processControl(),
        processRegistry(),
        environment,
        overrides.telemetry,
        platform,
      ),
  );
  const namer = memoize(() => overrides.namer ?? new RunnerNamer(runnerRegistry()));
  const logFile = memoize(() => overrides.logFile ?? new LogFile(paths(), platform));
  const logReader = memoize(() => overrides.logReader ?? new LogReader(platform));
  const launcher = memoize(
    () =>
      overrides.launcher ??
      new Launcher(
        spawner(),
        processControl(),
        logFile(),
        clock(),
        paths(),
        lifeline(),
        environment,
        settings,
        platform,
        overrides.effects,
      ),
  );
  const rmuxBackend = memoize(
    () =>
      overrides.rmuxBackend ??
      new PtyBackendChain(
        new RmuxBackend(overrides.effects, paths(), environment, settings, lifeline(), platform),
        new TmuxBackend(overrides.effects, paths(), undefined, environment, settings, lifeline(), platform),
      ),
  );
  const rtkProcessor = memoize(
    () =>
      overrides.rtkProcessor ??
      new RtkProcessor(undefined, undefined, environment, settings, platform, overrides.effects),
  );
  const ptyHost = memoize(
    () =>
      overrides.ptyHost ??
      new PtyHost(
        ptySpawner(),
        logFile(),
        processControl(),
        clock(),
        environment,
        settings,
        platform,
        overrides.effects,
      ),
  );
  const bashRunService = memoize(
    () =>
      overrides.bashRunService ??
      new BashRunService(
        overrides.effects,
        launcher(),
        rmuxBackend(),
        namer(),
        runnerRegistry(),
        clock(),
        rtkProcessor(),
        cwd,
        environment,
        overrides.executionBudget ?? defaultBudget(environment),
        overrides.variables,
      ),
  );

  return {
    settings,
    ...(platform === undefined ? {} : { platform }),
    environment,
    get clock() {
      return clock();
    },
    get spawner() {
      return spawner();
    },
    get processControl() {
      return processControl();
    },
    get ptySpawner() {
      return ptySpawner();
    },
    get paths() {
      return paths();
    },
    get lifeline() {
      return lifeline();
    },
    get processRegistry() {
      return processRegistry();
    },
    get runnerRegistry() {
      return runnerRegistry();
    },
    get namer() {
      return namer();
    },
    get logFile() {
      return logFile();
    },
    get logReader() {
      return logReader();
    },
    get launcher() {
      return launcher();
    },
    get rmuxBackend() {
      return rmuxBackend();
    },
    get rtkProcessor() {
      return rtkProcessor();
    },
    get ptyHost() {
      return ptyHost();
    },
    get bashRunService() {
      return bashRunService();
    },
  };
}
