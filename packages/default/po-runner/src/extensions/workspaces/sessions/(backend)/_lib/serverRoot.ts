import { PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessActivity, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_SESSION_TEMP_DIR, type FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation, type PoInvocationService } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoHostTerminalService,
  type PoServerHostService,
  type PoServerResources,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  PO_SHELL_VARIABLES_CONTRACT,
  PO_SUPERVISED_SHELL_CONTRACT,
  type PoSupervisedShell,
} from '@agimon-ai/po-core/shell';
import { sanitizeTelemetryAttributes, type PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { PO_WORKFLOW_CONTEXT_CONTRACT } from '@agimon-ai/po-core/workflow';
import { PO_RUNNER_LAUNCH_CONTRACT, type PoRunnerLaunchService } from '@agimon-ai/po-session/runnerLaunch';
import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent';
import { Cause, Effect, Exit, Logger, Option, Path, Queue } from 'effect';

import runnerHostRoot from '../../../../(backend)/root.server';
import {
  HISTORY_SWEEP_INTERVAL_MS,
  RUNNER_FINISHED_MESSAGE,
  RUNNER_STATUS_POLL_MS,
} from '../../../../../constants/runnerRuntime';
import { RUNNER_SETTINGS_FILE } from '../../../../../constants/runnerSettings';
import { RunnerSessionStartError } from '../../../../../dataTypes/runnerSessionStartError';
import { runnerBoundaryCause, runnerBoundaryFailure } from '../../../../../models/runnerBoundaryFailure';
import type { RunnerServerScope } from '../../../../../schemas/runnerServerScope';
import { SystemClock } from '../../../../../services/clock';
import { createBoundHeadlessRunnersCommand, createHeadlessBashTool } from '../../../../../services/headless';
import { LifelineObserver } from '../../../../../services/lifeline';
import { summarizeLog } from '../../../../../services/logReader';
import { createRunnerDependencies } from '../../../../../services/runnerDependencies/sync';
import { bindRunnerEffects, type RunnerEffects } from '../../../../../services/runnerEffects';
import { createRunnerHost } from '../../../../../services/runnerHost';
import { createRunnerLaunch } from '../../../../../services/runnerLaunch';
import { createRunnerNamespace } from '../../../../../services/runnerNamespace';
import { createRunnerOperations } from '../../../../../services/runnerOperations';
import {
  tryResolveRunnerHostPlatformFromEffects,
  tryResolveRunnerHostPlatformFromScope,
  type RunnerHostPlatform,
} from '../../../../../services/runnerPlatform';
import { sessionResources } from '../../../../../services/runnerResourcePool';
import { createRunnerSequenceService } from '../../../../../services/runnerSequence';
import { createRunnerSequenceStore } from '../../../../../services/runnerSequenceStore';
import { createRunnerServerRuntime } from '../../../../../services/runnerServerRuntime';
import { RunnerSettingsLoader } from '../../../../../services/runnerSettings';
import { createRunnerHostTeardown, type RunnerHostTeardown } from '../../../../../services/runnerTeardown';
export {
  RUNNER_SERVER_SCOPE_CONTRACT,
  RUNNER_SERVER_SCOPE_SERVICE,
  type RunnerServerScope,
} from '../../../../../schemas/runnerServerScope';

/** What one runner session reads: optional contracts through `scope`, the shared store through `resources`. */
interface RunnerServerRootInput {
  readonly effects: RunnerEffects;
  readonly invocation?: PoInvocationService;
  readonly path: Pick<Path.Path, 'join' | 'resolve' | 'dirname'>;
  readonly fs?: FileSystem;
  readonly terminal?: Pick<PoHostTerminalService, 'emitWarning'>;
  readonly scope: Pick<PoServerScopeService, 'resolve' | 'follow'>;
  readonly host: PoServerHostService;
  /** Absent in a session without an agent (remote MCP only). */
  readonly agent?: Pick<PoHeadlessHostService, 'context'>;
  readonly signal: AbortSignal;
  readonly resources: PoServerResources;
  readonly hostPlatform?: Omit<RunnerHostPlatform, 'fs'>;
  readonly telemetry?: Pick<PoTelemetry, 'recordEvent'>;
}

/** One runner session: its routed value, the launch it publishes, the activity and its cleanup. */
export interface RunnerServerRoot {
  readonly value: RunnerServerScope;
  readonly supervised: PoSupervisedShell | undefined;
  readonly launch: PoRunnerLaunchService | undefined;
  readonly activity: PoHeadlessActivity;
  attachBackgroundWork: ReturnType<typeof createRunnerServerRuntime>['attachBackgroundWork'];
  /** Package install is on the session-create path; bash awaits supervision itself. */
  readonly onStart: (() => void) | undefined;
  onStop(): Promise<void>;
}

// Host callbacks can be synchronous or return a promise. Preserve synchronous withdrawal during shutdown.
const runHook = (hook: () => void | Promise<void>) =>
  Effect.suspend(() => {
    const pending = hook();
    return pending ? Effect.promise(() => pending) : Effect.void;
  });

const openRunnerServerRoot = Effect.fnUntraced(function* ({
  effects,
  path,
  fs: providedFs,
  terminal: providedTerminal,
  invocation,
  scope,
  host,
  agent,
  signal,
  resources,
  hostPlatform,
  telemetry,
}: RunnerServerRootInput) {
  if (!host.context.directEvents) throw new Error('Runner server plugin requires the session direct event bus.');
  if (!host.context.cwd || !host.context.environment) {
    throw new Error('Runner server plugin requires session cwd and environment.');
  }
  // Inherit the current headless Pi bridge's isProjectTrusted: () => true.
  // This preserves runner configuration parity, not a new general trust policy.
  const fs = providedFs ?? scope.resolve(PO_FS_CONTRACT);
  const terminal =
    providedTerminal ??
    scope.resolve(PO_HOST_TERMINAL_CONTRACT) ??
    Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_TERMINAL_CONTRACT));
  let teardown: RunnerHostTeardown | undefined;
  /**
   * The session's own access ends before its cleanup finishes, and before the housekeeping loop sessions share does.
   * From then on the host reports, because callers are promise handlers nobody awaits.
   */
  const emitWarning = (message: string): void => {
    try {
      terminal?.emitWarning?.(message);
    } catch (error) {
      if (!teardown) throw error;
      teardown.emitWarning(message);
    }
  };
  const cwd = host.context.cwd;
  const loaded = yield* Effect.promise(() => new RunnerSettingsLoader(fs, path, CONFIG_DIR_NAME).load(cwd, true));
  const settings = Object.freeze({
    ...loaded.settings,
    ...(loaded.settings.errorPatterns ? { errorPatterns: Object.freeze([...loaded.settings.errorPatterns]) } : {}),
  });
  for (const issue of loaded.issues) emitWarning(`${RUNNER_SETTINGS_FILE}: ${issue}`);
  const environment = host.context.environment;
  if (!environment[PO_SESSION_TEMP_DIR])
    throw new Error('Runner requires the host-admitted session temporary directory.');
  const platform =
    tryResolveRunnerHostPlatformFromScope(scope, effects, fs) ?? tryResolveRunnerHostPlatformFromEffects(effects, fs);
  // The shared observer outlives individual sessions and tears down during session disposal (after session grant
  // revocation, before host grant revocation), so it must bind to the host-level platform grant when present.
  const observerPlatform =
    hostPlatform !== undefined && fs !== undefined ? ({ ...hostPlatform, fs } satisfies RunnerHostPlatform) : platform;
  // One per build in the hub: every session shares the host grant and the loop that
  // keeps house for it, and the last session to close disposes them.
  const runnerHost = yield* Effect.promise(() =>
    resources.acquire(
      ['runner-host'],
      () =>
        createRunnerHost({
          processRegistry: observerPlatform?.hostRegistries,
          clock: new SystemClock(),
          statusPollMs: RUNNER_STATUS_POLL_MS,
          historySweepMs: HISTORY_SWEEP_INTERVAL_MS,
          onWarning: emitWarning,
        }),
      (shared) => shared.dispose(),
    ),
  );
  // One observer process cleans up after every session of the registry, rather than one each.
  const lifelineObserver = yield* Effect.promise(() =>
    resources.acquire(
      ['runner-lifeline-observer'],
      () => new LifelineObserver({ ...environment }, observerPlatform, effects),
      (shared) => shared.close(),
    ),
  );
  const execution = agent?.context;
  const dependencies = createRunnerDependencies({
    effects,
    settings,
    cwd: host.context.cwd,
    environment,
    ...(platform === undefined ? {} : { platform }),
    variables: () => scope.resolve(PO_SHELL_VARIABLES_CONTRACT),
    processRegistry: runnerHost.processRegistry,
    lifelineObserver,
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(host.context.executionBudget === undefined ? {} : { executionBudget: host.context.executionBudget }),
  });
  const complete = execution?.session.bindCompletion?.();
  const wakeAgent =
    execution &&
    ((content: string, requestId: string, notice: string) =>
      effects.run(
        Effect.gen(function* () {
          const admission = yield* Effect.exit(
            Effect.promise(() => {
              // 'steer' joins a running turn and starts one on an idle session.
              // Reuse completion identity across retries and acknowledge admission, not settlement.
              // A custom message, not a prompt: the model reads it as input, while the
              // transcript shows the notice as an event rather than as the person's words.
              if (complete)
                return complete(
                  { type: RUNNER_FINISHED_MESSAGE, text: content, display: true, details: { notice } },
                  requestId,
                );
              if (!execution.session.admitMessage) throw new Error('The session cannot admit a runner notification.');
              return execution.session.admitMessage(
                { type: RUNNER_FINISHED_MESSAGE, text: content, display: true, details: { notice } },
                'steer',
                requestId,
              );
            }),
          );
          if (Exit.isFailure(admission)) {
            const error = Cause.squash(admission.cause);
            // Keep completion ownership with the watcher until admission succeeds.
            const notification = yield* Effect.exit(
              runHook(() => execution.client.notify({ body: String(error), level: 'warning' })),
            );
            // A failed advisory notice cannot replace the admission error or change retry ownership.
            if (Exit.isFailure(notification) && telemetry)
              yield* runHook(() =>
                telemetry.recordEvent('po_runner.completion_notice_failed', { outcome: 'failed' }),
              ).pipe(
                Effect.catchCause(() =>
                  Effect.sync(() => emitWarning('Runner completion notice telemetry could not be recorded.')),
                ),
                Effect.forkIn(effects.scope),
              );
            throw error instanceof Error ? error : new Error('Runner completion admission failed.', { cause: error });
          }
        }),
      ));
  // Teardown runs after session host grants expire and before host grants expire.
  // Keep all session operations on the revocable session platform and pass only a private,
  // least-authority host cleanup bound to this session's owned processes and generation directory.
  teardown =
    hostPlatform !== undefined && fs !== undefined
      ? createRunnerHostTeardown({
          hostPlatform,
          fs,
          environment,
          ...(execution?.sessionId === undefined ? {} : { expectedSessionId: execution.sessionId }),
        })
      : undefined;
  const runtime = createRunnerServerRuntime(
    effects,
    dependencies,
    runnerHost,
    host.context.directEvents,
    wakeAgent,
    execution,
    telemetry,
    teardown,
  );
  // Acquire a request independent of the submitting tool before returning a queue ID.
  const runWork: typeof runtime.runWork = (work) => {
    if (!invocation) return runtime.runWork(work);
    return invocation
      .runExit(
        Effect.tryPromise({
          try: (lease) => runtime.runWork((lifetime) => work(AbortSignal.any([lease, lifetime]))),
          catch: runnerBoundaryFailure,
        }),
        { detached: true, awaitPublication: true, signal },
      )
      .then((exit) => {
        if (Exit.isFailure(exit)) throw runnerBoundaryCause(Cause.squash(exit.cause));
        return exit.value;
      });
  };
  const sequences =
    fs && execution
      ? createRunnerSequenceService({
          effects,
          dependencies,
          variables: () => scope.resolve(PO_SHELL_VARIABLES_CONTRACT),
          store: createRunnerSequenceStore(effects, fs, path, dependencies.paths, execution.sessionId),
          sessionId: execution.sessionId,
          signal,
          runWork,
          summarizeLog: (path, lines, bytes, tokens) => summarizeLog(path, lines, bytes, tokens, settings, platform),
          onChange: () => runtime.sequenceChanged(),
          onWarning: emitWarning,
          onComplete: async (record) => {
            if (!record.result) return;
            await wakeAgent?.(
              [
                `Sequence ${record.id} finished: ${record.outcome ?? record.state}.`,
                ...record.result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
              ].join('\n'),
              `runner-sequence-finished:${JSON.stringify([record.sessionId, record.id])}`,
              `Command sequence ${record.name} finished: ${record.outcome ?? record.state}`,
            );
          },
        })
      : undefined;
  if (sequences) runtime.setSequences(sequences);
  const bash = (wakeOnExit: boolean) =>
    createHeadlessBashTool(
      sequences
        ? (params, context, toolCallId, callSignal, onUpdate) =>
            effects.run(
              Effect.gen(function* () {
                yield* Effect.promise(() => runtime.ensureSession(context.sessionId));
                return yield* Effect.promise(() =>
                  sequences.run(params, context, toolCallId, callSignal, onUpdate, wakeOnExit),
                );
              }),
            )
        : undefined,
      dependencies.environment,
    );
  const command = (lifetime?: AbortSignal) =>
    createBoundHeadlessRunnersCommand(path.resolve, dependencies, {
      translate: (key, fallback, vars) =>
        scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
        formatMessage(fallback, vars),
      // Without the platform fs a missing folder still fails, only at spawn and less plainly.
      fs,
      sequences,
      onStart: (startedSessionId, failure, code) => runtime.reportStart(startedSessionId, failure, code),
      onStopFailure: (stoppedSessionId, runId, message) => runtime.reportStopFailure(stoppedSessionId, runId, message),
      ...(lifetime ? { signal: lifetime } : {}),
    });
  const value: RunnerServerScope = {
    sequences,
    tool: bash(true),
    // Remote MCP runners must not wake the local agent; the remote caller polls instead.
    remoteTool: bash(false),
    command: {
      ...command(),
      execute: (args, context) =>
        runtime.runWork((lifetime) =>
          effects.run(
            Effect.gen(function* () {
              yield* Effect.promise(() => runtime.ensureSession(context.sessionId));
              return yield* runHook(() => command(lifetime).execute(args, context));
            }),
          ),
        ),
    },
    recoverCompaction: runtime.recoverCompaction,
    ...(platform === undefined ? {} : { platform }),
  };
  let controlsDisposed = false;
  let supervised: PoSupervisedShell | undefined;
  let launch: ReturnType<typeof createRunnerLaunch> | undefined;
  let unregisterOwner: (() => void) | undefined;
  let stopCodemode: (() => void) | undefined;
  if (fs && execution) {
    const operations = createRunnerOperations({
      effects,
      ...dependencies,
      registry: dependencies.runnerRegistry,
      fs,
      sessionId: execution.sessionId,
    });
    const assertAvailable = () => {
      signal?.throwIfAborted();
      if (controlsDisposed) throw new Error('Runner session is disposed.');
    };
    supervised = {
      async run(command, callSignal, expectedBinding) {
        assertAvailable();
        await runtime.ensureSession(execution.sessionId);
        assertAvailable();
        return runWork(async (lifetime) => {
          const result = await dependencies.bashRunService.run({
            command,
            cwd,
            sessionId: execution.sessionId,
            signal: AbortSignal.any([callSignal, lifetime]),
            wakeOnExit: true,
            ...(expectedBinding === undefined ? {} : { expectedBinding }),
          });
          if (result.kind === 'failed') throw new Error(result.error);
          if (result.kind === 'promoted') runtime.watchRunner(result.id);
          else if (result.aborted) throw new DOMException('Operation aborted', 'AbortError');
          return result;
        });
      },
    };
    launch = createRunnerLaunch({
      sessionId: execution.sessionId,
      // Only the trusted step-session bootstrap binds the workflow context. A plain session owns itself.
      ownerSessionId: scope.resolve(PO_WORKFLOW_CONTEXT_CONTRACT)?.run.ownerSessionId ?? execution.sessionId,
      getOwner: (ownerSessionId) => runnerHost.getOwner(ownerSessionId),
      runService: {
        run: (request) =>
          runWork((lifetime) =>
            dependencies.bashRunService.run({
              ...request,
              signal: request.signal ? AbortSignal.any([request.signal, lifetime]) : lifetime,
            }),
          ),
      },
      registry: dependencies.runnerRegistry,
      operations,
      ensureSession: (sessionId) => runtime.ensureSession(sessionId),
      watchRunner: (id) => runtime.watchRunner(id),
      assertAvailable,
    });
    // Sessions of this hub and build reach this session's runners through its local launch only.
    unregisterOwner = runnerHost.registerOwner(execution.sessionId, launch);
    const namespace = createRunnerNamespace({
      effects,
      sessionId: execution.sessionId,
      operations,
      sequences,
      assertAvailable,
    });
    stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const registration = codemode.register('@agimon-ai/po-runner', namespace);
      return () => registration.dispose();
    });
  }
  return {
    value,
    supervised,
    launch,
    activity: runtime.activity,
    attachBackgroundWork: runtime.attachBackgroundWork,
    onStart: execution
      ? () => {
          void runtime.ensureSession(execution.sessionId).catch((error: unknown) => {
            emitWarning(`Could not initialize headless runner supervision: ${String(error)}`);
          });
        }
      : undefined,
    onStop: () =>
      effects.run(
        Effect.gen(function* () {
          // Before any await: no routed call may reach an owner that is going away.
          controlsDisposed = true;
          runtime.beginShutdown();
          const failures: unknown[] = [];
          // Withdraw synchronously, then drain launches and release runners even if a cleanup fails.
          const releases: ((() => void | Promise<void>) | undefined)[] = [
            unregisterOwner,
            stopCodemode,
            () => launch?.dispose(),
            () => runtime.dispose(),
          ];
          for (const release of releases) {
            if (!release) continue;
            const result = yield* Effect.exit(runHook(release));
            if (Exit.isFailure(result)) failures.push(Cause.squash(result.cause));
          }
          if (failures.length === 1 && failures[0] instanceof Error) throw failures[0];
          if (failures.length) throw new AggregateError(failures, 'Runner session cleanup failed.');
        }),
      ),
  } satisfies RunnerServerRoot;
});

export const createRunnerServerRoot = (input: RunnerServerRootInput): Promise<RunnerServerRoot> =>
  input.effects.run(openRunnerServerRoot(input));

const runnerEvent = (name: string, attributes?: Record<string, unknown>) =>
  Effect.logDebug(name).pipe(
    Effect.annotateLogs(sanitizeTelemetryAttributes(attributes)),
    Effect.updateService(
      Logger.CurrentLoggers,
      (loggers) => new Set([...loggers].filter((log) => log !== Logger.defaultLogger)),
    ),
    // Do not retry a failed exporter through the default stdout logger.
    Effect.catchCause(() => Effect.void),
  );

/** Publishes the session runner and supervises it until its generation closes. */
export const runnerSessionRoot = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const hostResources = yield* runnerHostRoot.tag;
  const shared = sessionResources(hostResources.pool);
  // Register before setup so failed or interrupted acquisition also releases the leases.
  yield* Effect.addFinalizer(() => Effect.promise(() => shared.release()));
  const lifetime = new AbortController();
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(PO_FS_CONTRACT));
  const terminal = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_TERMINAL_CONTRACT));
  // Supervision starts before PoInvocation is admitted. Scope the borrowed logger's bounded mailbox to the mount.
  const events = agent && (yield* Queue.dropping<Effect.Effect<void>>(16));
  if (events) yield* Queue.take(events).pipe(Effect.flatten, Effect.forever, Effect.forkScoped);
  // Bind before acquiring the root so its ordered shutdown runs before child scopes close.
  const effects = yield* bindRunnerEffects;
  const root = yield* Effect.acquireRelease(
    openRunnerServerRoot({
      effects,
      path: yield* Path.Path,
      invocation: yield* PoInvocation,
      ...(fs === undefined ? {} : { fs }),
      ...(terminal === undefined ? {} : { terminal }),
      scope,
      host,
      ...(agent === undefined ? {} : { agent }),
      ...(events && {
        telemetry: {
          async recordEvent(name, attributes) {
            Queue.offerUnsafe(events, runnerEvent(name, attributes));
          },
        },
      }),
      signal: lifetime.signal,
      resources: shared.resources,
      ...(hostResources.platform === undefined ? {} : { hostPlatform: hostResources.platform }),
    }).pipe(Effect.catchCause((cause) => Effect.fail(new RunnerSessionStartError({ cause: Cause.squash(cause) })))),
    (opened) =>
      Effect.promise(async () => {
        lifetime.abort(new Error('Runner session is disposed.'));
        await opened.onStop();
      }).pipe(Effect.ensuring(agent ? runnerEvent('po_runner.session_finished', { outcome: 'stopped' }) : Effect.void)),
  );
  const stopBackground = scope.follow(PO_BACKGROUND_WORK_CONTRACT, root.attachBackgroundWork);
  yield* Effect.addFinalizer(() => Effect.sync(stopBackground));
  const withdraw: (() => Promise<void>)[] = [];
  if (root.supervised) {
    const { supervised } = root;
    withdraw.push(yield* Effect.promise(() => scope.provide(PO_SUPERVISED_SHELL_CONTRACT, supervised)));
  }
  if (root.launch) {
    const { launch } = root;
    withdraw.push(yield* Effect.promise(() => scope.provide(PO_RUNNER_LAUNCH_CONTRACT, launch)));
  }
  if (withdraw.length > 0) {
    yield* Effect.addFinalizer(() =>
      Effect.forEach(withdraw, (release) => Effect.promise(release), { concurrency: 'unbounded', discard: true }),
    );
  }
  root.onStart?.();
  return root;
});
