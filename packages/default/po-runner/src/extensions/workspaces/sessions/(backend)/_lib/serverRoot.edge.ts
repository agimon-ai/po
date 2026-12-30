import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_SHELL_VARIABLES_CONTRACT } from '@agimon-ai/po-core/shell';
import { Effect, Option, Path } from 'effect';

import { RUNNER_UNAVAILABLE_MESSAGE } from '../../../../../constants/runners';
import { RUNNER_RUNS_TYPE } from '../../../../../constants/webRunners';
import { RunnerSessionStartError } from '../../../../../dataTypes/runnerSessionStartError';
import type { RunnerServerScope } from '../../../../../schemas/runnerServerScope';
import { createEdgeBashTool } from '../../../../../services/edgeBash';
import type { EdgeRunnerSession } from '../../../../../services/edgeBash/type';
import { edgeRunFolder, loadEdgeRuns, retainedEdgeRun, saveEdgeRun } from '../../../../../services/edgeRunStore';
import { bindRunnerEffects, type RunnerEffects } from '../../../../../services/runnerEffects';
import { parseRunnersCommand } from '../../../../../services/runnersCommand';
import type { RunnerStartFailureView } from '../../../../../types/webRunners';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.
export {
  RUNNER_SERVER_SCOPE_CONTRACT,
  RUNNER_SERVER_SCOPE_SERVICE,
  type RunnerServerScope,
} from '../../../../../schemas/runnerServerScope';
export type RunnerServerRoot = ReturnType<typeof createRunnerServerRoot>;
interface EdgeRunnerServerRootInput {
  readonly effects: RunnerEffects;
  readonly path: Pick<Path.Path, 'join' | 'resolve'>;
  readonly fs?: FileSystem;
  readonly scope: Pick<PoServerScopeService, 'resolve'>;
  readonly signal: AbortSignal;
  readonly host?: PoServerHostService;
  readonly agent?: Pick<PoHeadlessHostService, 'context'>;
}

/**
 * Workers have no subprocess supervisor. `bash` runs foreground commands in the host's `po/shell` when it
 * binds one (a Cloudflare Computer container) and refuses otherwise; background runners stay unavailable.
 */
export const createRunnerServerRoot = ({
  effects,
  path,
  fs,
  scope,
  signal,
  host,
  agent,
}: EdgeRunnerServerRootInput) => {
  const disposal = new AbortController();
  const lifetime = AbortSignal.any([signal, disposal.signal]);
  const bus = host?.context.directEvents;
  const sessionId = agent?.context.sessionId;
  let startFailure: RunnerStartFailureView | undefined;
  let stopFailure: { id: string; runId: string; message: string } | undefined;
  // Finished runs are kept in the session's `po/fs` for six hours; a run still going when the object is evicted is lost.
  const files = fs ?? scope.resolve(PO_FS_CONTRACT);
  const home = host?.context.homeDirectory;
  const folder =
    files && sessionId && home ? edgeRunFolder(path, host?.context.environment ?? {}, home, sessionId) : undefined;
  const notice = (action: string) => (error: unknown) =>
    host?.context.onNotice?.(
      `Runner history could not be ${action}: ${error instanceof Error ? error.message : String(error)}`,
    );
  const runners: EdgeRunnerSession = {
    available: false,
    runs: new Map(),
    publish: () => {
      const now = Date.now();
      for (const [id, { run }] of runners.runs) if (!retainedEdgeRun(run, now)) runners.runs.delete(id);
      if (sessionId)
        bus?.publish(RUNNER_RUNS_TYPE, sessionId, {
          runs: Array.from(runners.runs.values(), ({ run }) => structuredClone(run)),
          sessionDirectory: host?.context.cwd,
          ...(startFailure ? { startFailure } : {}),
          ...(stopFailure ? { stopFailure } : {}),
        });
    },
    finished: async (record) => {
      if (stopFailure?.runId === record.run.id) stopFailure = undefined;
      if (files && folder) await saveEdgeRun(files, path, folder, record).catch(notice('saved'));
    },
  };
  // The first report is sent even with no runs, so a watching page can tell none from not yet known.
  if (files && folder)
    runners.history = loadEdgeRuns(files, folder)
      .then((stored) => {
        if (lifetime.aborted) return;
        // A run started meanwhile keeps its place; stored runs go first, as they are older.
        runners.runs = new Map([...stored.map((record) => [record.run.id, record] as const), ...runners.runs]);
        runners.publish();
      })
      .catch((error: unknown) => {
        notice('read')(error);
        if (!lifetime.aborted) runners.publish();
      });
  else runners.publish();
  const tool = createEdgeBashTool(effects, {
    runners,
    // Edge hosts may omit a shell, so resolve it afresh for each invocation.
    variables: () => scope.resolve(PO_SHELL_VARIABLES_CONTRACT),
    shell: () => scope.resolve(PO_SHELL_CONTRACT),
    signal: lifetime,
  });
  const command: PoHeadlessCommand = {
    name: 'runners',
    description: RUNNER_UNAVAILABLE_MESSAGE,
    execute: async (args, execution) => {
      lifetime.throwIfAborted();
      stopFailure = undefined;
      // Set once the request is a stop, so its failure lands on that run's Stop button, not the launcher.
      let stopId: string | undefined;
      try {
        const request = parseRunnersCommand(args);
        if (request.kind === 'stopAll') {
          for (const record of runners.runs.values()) if (record.run.state === 'running') record.stop();
          return;
        }
        if (request.kind === 'stop') {
          stopId = request.id ?? '';
          const record = request.id ? runners.runs.get(request.id) : undefined;
          if (record?.run.state !== 'running')
            throw new Error(`No running runner '${request.id ?? ''}' in this session.`);
          record.stop();
          return;
        }
        if (request.kind !== 'start') throw new Error(RUNNER_UNAVAILABLE_MESSAGE);
        if (!request.command) throw new Error('Expected a command.');
        startFailure = undefined;
        // Not awaited: the run outlives this command, so the session stays free for prompts and for its stop.
        void tool
          .execute(
            crypto.randomUUID(),
            { command: [request.command], interactive: request.interactive },
            undefined,
            undefined,
            // Override only cwd without touching the environment before the tool's trust check.
            Object.create(execution, { cwd: { value: request.cwd ?? execution.cwd } }),
          )
          .catch((error: unknown) => {
            startFailure = {
              id: crypto.randomUUID(),
              message: error instanceof Error ? error.message : String(error),
              code: 'start_failed',
            };
            runners.publish();
          });
      } catch (error) {
        const failure = { id: crypto.randomUUID(), message: error instanceof Error ? error.message : String(error) };
        if (stopId === undefined) startFailure = { ...failure, code: 'start_failed' };
        else stopFailure = { ...failure, runId: stopId };
        runners.publish();
        throw error instanceof Error ? error : new Error(failure.message, { cause: error });
      }
    },
  };
  // Edge sessions have no supervision to start; showing the list republishes what is known.
  const activity: PoHeadlessActivity = {
    name: 'runner',
    start: () => {
      runners.publish();
      return () => undefined;
    },
  };
  const value: RunnerServerScope & { readonly runners: EdgeRunnerSession } = {
    sequences: undefined,
    tool,
    remoteTool: tool,
    command,
    // There are no subprocess jobs to recover on this host.
    recoverCompaction: async () => undefined,
    // The log API reads the same records the tool writes.
    runners,
  };
  return {
    value,
    activity,
    onStop: () => {
      disposal.abort(new Error('Runner session is disposed.'));
      runners.runs.clear();
    },
  };
};

/** The edge session root: the same value shape as the native root, without subprocess supervision. */
export const runnerSessionRoot = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const lifetime = new AbortController();
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(PO_FS_CONTRACT));
  const effects = yield* bindRunnerEffects;
  const path = yield* Path.Path;
  const root = yield* Effect.try({
    try: () =>
      createRunnerServerRoot({
        effects,
        path,
        ...(fs === undefined ? {} : { fs }),
        scope,
        signal: lifetime.signal,
        host,
        agent,
      }),
    catch: (cause) => new RunnerSessionStartError({ cause }),
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      lifetime.abort(new Error('Runner session is disposed.'));
      root.onStop();
    }),
  );
  return root;
});
