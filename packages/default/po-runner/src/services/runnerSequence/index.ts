import { BACKGROUND_SERVICE_STATUS, type BackgroundProviderWorkItem } from '@agimon-ai/po-core/backgroundWork';
import type { PoHeadlessExecutionContext, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { PoShellEnvironmentBinding, PoShellVariables } from '@agimon-ai/po-core/shell';
import { Deferred, Effect, Semaphore } from 'effect';
import { Value } from 'typebox/value';

import { MAX_SEQUENCE_COMMANDS, MAX_SEQUENCE_COMMAND_LENGTH, SEQUENCE_PREFIX } from '../../constants/runnerSequence';
import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerBoundaryFailure, runnerErrorFailure } from '../../models/runnerBoundaryFailure';
import { BashParamsSchema, type BashParams } from '../../schemas/bashTool';
import type { LogSummarizer } from '../../types/bashResult';
import type { BashRunResult } from '../../types/bashRunService';
import type { RunnerSequenceRecord, RunnerSequenceStage } from '../../types/runnerSequence';
import type { QueuedSequenceView } from '../../types/webRunners';
import { bashFailure, bashFailureError, bashFailureReason, formatRunResult, parseResultPragma } from '../bashResult';
import {
  ENVIRONMENT_CHANGED_MESSAGE,
  assertEnvironmentBinding,
  isEnvironmentChangedError,
  readShellBinding,
} from '../environmentBinding';
import { getBackgroundThresholdMs } from '../runnerConfig';
import type { RunnerDependencies } from '../runnerDependencies/type';
import type { RunnerEffects } from '../runnerEffects';
import type { RunnerSequenceStore } from '../runnerSequenceStore';

interface SequenceOptions {
  effects: Pick<RunnerEffects, 'run'>;
  dependencies: RunnerDependencies;
  variables?: () => PoShellVariables | undefined;
  store: RunnerSequenceStore;
  sessionId: string;
  signal?: AbortSignal;
  runWork?: <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  summarizeLog: LogSummarizer;
  onChange(): void;
  onComplete?(record: RunnerSequenceRecord): Promise<void>;
  onWarning(message: string): void;
}

export function validateSequenceCommands(command: unknown): asserts command is string[] {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.length > MAX_SEQUENCE_COMMANDS ||
    command.some((item) => typeof item !== 'string' || !item.trim() || item.length > MAX_SEQUENCE_COMMAND_LENGTH)
  )
    throw bashFailureError(
      `command must contain 1 to ${MAX_SEQUENCE_COMMANDS} nonempty Bash strings, each at most ${MAX_SEQUENCE_COMMAND_LENGTH} characters.`,
      'invalid_arguments',
    );
}

function validateTimeout(timeout: unknown): void {
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0))
    throw bashFailureError('A sequence timeout must be a finite positive number of seconds.', 'invalid_arguments');
}

const isUnfinished = ({ state }: RunnerSequenceStage): boolean =>
  state === 'pending' || state === 'queued' || state === 'starting' || state === 'running';

type Transition = <T>(f: () => Promise<T>) => Promise<T>;

const textResult = (text: string, details?: Record<string, unknown>, isError = false): PoHeadlessToolResult => ({
  content: [{ type: 'text', text }],
  ...(details ? { details } : {}),
  ...(isError ? { isError: true } : {}),
});

function interrupt(record: RunnerSequenceRecord): void {
  record.state = 'completed';
  record.outcome = 'interrupted';
  for (const stage of record.stages) if (isUnfinished(stage)) stage.state = 'cancelled';
  record.notificationPending = record.promoted && record.notify;
  record.result = textResult(
    'Sequence interrupted because its owning runtime ended. Pending commands were not replayed.',
    { id: record.id, sequenceId: record.id, sequence: true },
    true,
  );
}

/** The session owns continuation, not the tool-call signal that expires on promotion. */
export function createRunnerSequenceService(options: SequenceOptions) {
  const { dependencies, store } = options;
  const owner = crypto.randomUUID();
  // A recovered completion still needs delivery but no longer has a running command.
  const active = new Map<
    string,
    { record: RunnerSequenceRecord; service?: boolean; controller?: AbortController; work?: Promise<void> }
  >();
  const notifications = new Map<string, Promise<void>>();
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let refreshing: Promise<void> | undefined;
  const assertAvailable = () => {
    if (disposed) throw new Error('Runner sequence service is disposed.');
    options.signal?.throwIfAborted();
  };
  const save = async (record: RunnerSequenceRecord) => {
    await store.save(record);
    options.onChange();
  };
  let recovery: Promise<void> | undefined;
  const recover = (): Promise<void> => {
    recovery ??= (async () => {
      // One writer owns the manifests. Once recovered, only its active IDs and external stop files can need polling.
      for (const record of await store.list(true)) {
        if (disposed) return;
        if (record.state === 'running') {
          interrupt(record);
          await save(record);
        }
        if (record.notificationPending) active.set(record.id, { record });
      }
    })().catch((error: unknown) => {
      recovery = undefined;
      throw error;
    });
    return recovery;
  };
  const notify = (record: RunnerSequenceRecord): Promise<void> => {
    const pending = notifications.get(record.id);
    if (pending) return pending;
    if (!record.notificationPending || !record.result || disposed || options.signal?.aborted) return Promise.resolve();
    const work = (async () => {
      try {
        if (!options.onComplete) throw new Error('Sequence completion delivery is unavailable.');
        await options.onComplete(record);
        await store.acknowledgeNotification(record.id);
        record.notificationPending = false;
        options.onChange();
      } catch (error) {
        options.onWarning(`Could not report sequence ${record.id}: ${String(error)}`);
      }
    })().finally(() => notifications.delete(record.id));
    notifications.set(record.id, work);
    return work;
  };
  const details = (record: RunnerSequenceRecord, tail = '') => ({
    id: record.id,
    sequenceId: record.id,
    sequence: true,
    runner: record.name,
    stages: structuredClone(record.stages),
    tail,
  });

  const execute = async (
    record: RunnerSequenceRecord,
    controller: AbortController,
    params: BashParams,
    context: PoHeadlessExecutionContext,
    toolCallId: string,
    transition: Transition,
    checkCancellation: (signal?: AbortSignal) => Promise<void>,
    commitHandoff: (queued: boolean) => void,
    lifetime: AbortSignal | undefined,
    onUpdate?: (result: PoHeadlessToolResult) => void,
  ) => {
    let last: PoHeadlessToolResult = textResult('No command was executed.');
    let finalArgs: Record<string, unknown> = {
      ...params,
      command: record.stages[0]!.command,
      background: false,
      interactive: false,
    };
    const continuation = context.toolContinuation!;
    let sequenceBinding: PoShellEnvironmentBinding | undefined;
    const verifySequenceBinding = async (): Promise<void> => {
      if (!sequenceBinding) return;
      const current = await options.effects.run(readShellBinding(options.variables?.()), {
        signal: controller.signal,
      });
      assertEnvironmentBinding(sequenceBinding, current);
    };
    try {
      sequenceBinding = await options.effects.run(readShellBinding(options.variables?.()), {
        signal: controller.signal,
      });
      for (const stage of record.stages) {
        await checkCancellation();
        await verifySequenceBinding();
        const interactive = params.interactive === true && stage.index === record.stages.length - 1;
        finalArgs = { ...params, command: stage.command, background: false, interactive };
        const args = await continuation.admit({
          toolCallId: `${toolCallId}:${record.id}:${stage.index}`,
          toolName: 'bash',
          args: finalArgs,
          signal: controller.signal,
        });
        if (
          typeof args.command !== 'string' ||
          !Value.Check(BashParamsSchema, { ...args, command: [args.command] }) ||
          (args.interactive === true && !interactive) ||
          args.background === true
        )
          throw bashFailureError(
            'A sequence hook must return one foreground Bash command; only the last may be interactive.',
            'invalid_arguments',
          );
        validateSequenceCommands([args.command]);
        validateTimeout(args.timeout);
        const command = args.command;
        finalArgs = args;
        await transition(async () => {
          await checkCancellation();
          stage.command = command;
        });
        const result: BashRunResult = await dependencies.bashRunService.run({
          command: stage.command,
          cwd: context.cwd,
          sessionId: options.sessionId,
          ...(sequenceBinding ? { expectedBinding: sequenceBinding } : {}),
          waitForExit: true,
          interactive: args.interactive === true,
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          signal: controller.signal,
          ...(typeof args.timeout === 'number' ? { timeoutMs: args.timeout * 1000 } : {}),
          onQueued: ({ buckets }, signal) =>
            transition(async () => {
              await checkCancellation(signal);
              const queued: RunnerSequenceStage = {
                ...stage,
                state: 'queued',
                queuedAt: new Date(dependencies.clock.now()).toISOString(),
                queuedBuckets: [...buckets],
              };
              await store.save({
                ...record,
                promoted: true,
                stages: record.stages.map((item) => (item === stage ? queued : item)),
              });
              // Abort can arrive during persistence. Do not hand ownership off after it wins.
              await checkCancellation(signal);
              Object.assign(stage, queued);
              commitHandoff(true);
            }),
          onStarting: () =>
            transition(async () => {
              await checkCancellation();
              await verifySequenceBinding();
              if (stage.state === 'starting') return;
              await store.save({
                ...record,
                stages: record.stages.map((item) => (item === stage ? { ...stage, state: 'starting' } : item)),
              });
              await checkCancellation();
              stage.state = 'starting';
              options.onChange();
            }),
          onStarted: (run) =>
            transition(async () => {
              stage.state = 'running';
              stage.id = run.id;
              stage.logPath = run.logPath;
              // Persist promotion and registered identity together for an interactive handoff.
              const interactiveHandoff = args.interactive === true && !record.promoted && !controller.signal.aborted;
              await store.save({ ...record, promoted: record.promoted || interactiveHandoff });
              if (interactiveHandoff && !controller.signal.aborted) commitHandoff(false);
              else {
                options.onChange();
                if (!record.promoted && !params.background && !controller.signal.aborted)
                  onUpdate?.(
                    textResult(
                      `Running command ${stage.index + 1}/${record.stages.length}: ${stage.command}`,
                      details(record),
                    ),
                  );
              }
            }),
        });
        const expectedExitCode = params.expectedExitCodes?.[stage.index] ?? 0;
        try {
          last = await formatRunResult(
            result,
            parseResultPragma(stage.command),
            options.summarizeLog,
            dependencies.settings,
            dependencies.environment,
            false,
            expectedExitCode,
          );
        } catch (error) {
          last = textResult(
            error instanceof Error ? error.message : String(error),
            { failure: bashFailure(bashFailureReason(error, 'result_format_failed')) },
            true,
          );
        }
        const succeeded =
          result.kind === 'completed' &&
          (result.exitCode === 0 || result.exitCode === expectedExitCode) &&
          result.signal === null &&
          !result.timedOut &&
          !result.aborted;
        await transition(async () => {
          stage.state = succeeded ? 'completed' : controller.signal.aborted ? 'cancelled' : 'failed';
          if (result.kind === 'completed') stage.exitCode = result.exitCode;
          const envChanged = result.kind === 'failed' && result.error === ENVIRONMENT_CHANGED_MESSAGE;
          if (envChanged) {
            stage.state = 'cancelled';
            record.outcome = 'interrupted';
          } else if (!succeeded) {
            record.outcome = controller.signal.aborted
              ? 'cancelled'
              : result.kind === 'completed' && result.timedOut
                ? 'timed_out'
                : 'failed';
          } else await save(record);
        });
        if (!succeeded) {
          if (result.kind === 'failed' && result.error === ENVIRONMENT_CHANGED_MESSAGE) {
            last = textResult(ENVIRONMENT_CHANGED_MESSAGE, { interrupted: true }, true);
            break;
          }
          last.isError = true;
          if (result.kind === 'promoted')
            last = textResult(
              `Could not stop command ${stage.index + 1}; runner ${result.id} remains supervised.`,
              { failure: bashFailure('stop_failed') },
              true,
            );
          break;
        }
      }
    } catch (error) {
      // Only a policy block is a denial; any other throw is reported as what it was.
      if (isEnvironmentChangedError(error)) {
        await transition(async () => {
          record.outcome = 'interrupted';
          const stage = record.stages.find(isUnfinished);
          if (stage) stage.state = 'cancelled';
        });
        last = textResult(ENVIRONMENT_CHANGED_MESSAGE, { interrupted: true }, true);
      } else {
        const reason = controller.signal.aborted ? 'cancelled' : bashFailureReason(error, 'internal_error');
        const state = reason === 'cancelled' ? 'cancelled' : reason === 'approval_denied' ? 'denied' : 'failed';
        await transition(async () => {
          record.outcome = state;
          const stage = record.stages.find(isUnfinished);
          if (stage) stage.state = state;
        });
        last = textResult(
          error instanceof Error ? error.message : String(error),
          { failure: bashFailure(reason) },
          true,
        );
      }
    }
    await transition(async () => {
      record.outcome ??= 'completed';
      for (const stage of record.stages) if (isUnfinished(stage)) stage.state = 'cancelled';
    });
    const ownerEnded = () => disposed || options.signal?.aborted || lifetime?.aborted;
    const finishInterrupted = async () => {
      interrupt(record);
      await store.save(record);
    };
    if (ownerEnded()) return transition(finishInterrupted);
    const lastDetails =
      typeof last.details === 'object' && last.details !== null ? (last.details as Record<string, unknown>) : {};
    const tail =
      typeof lastDetails.tail === 'string'
        ? lastDetails.tail
        : last.content.map((part) => ('text' in part ? part.text : '')).join('\n');
    const manifest = record.stages
      .filter((stage) => stage.logPath)
      .map((stage) => `${stage.index + 1}. ${stage.logPath}`)
      .join('\n');
    const aggregate: PoHeadlessToolResult = {
      ...last,
      content: [
        {
          type: 'text',
          text: [
            manifest ? `Command logs:\n${manifest}` : 'No command logs were created.',
            last.content.map((part) => ('text' in part ? part.text : '')).join('\n'),
          ].join('\n\n'),
        },
      ],
      details: {
        ...lastDetails,
        ...details(record, tail),
        expected_exit_count: record.stages.filter(
          (stage) => stage.state === 'completed' && typeof stage.exitCode === 'number' && stage.exitCode !== 0,
        ).length,
        ...(record.outcome === 'timed_out' ? { timedOut: true } : {}),
      },
      ...(record.outcome !== 'completed' ? { isError: true } : {}),
    };
    // Do not publish raw output if the host's result policy cannot complete.
    let result: PoHeadlessToolResult;
    let finalizationFailed = false;
    try {
      result = await continuation.finalize({
        toolCallId: `${toolCallId}:${record.id}:result`,
        toolName: 'bash',
        args: finalArgs,
        result: aggregate,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (ownerEnded()) return transition(finishInterrupted);
      finalizationFailed = true;
      result = textResult(
        `Sequence ${record.id} finished. Execution: ${record.outcome}. Output unavailable under session result policy. Continue without waiting for this sequence.`,
        { id: record.id, sequenceId: record.id, sequence: true, failure: bashFailure('result_policy_failed') },
        true,
      );
      options.onWarning(`Could not finalize sequence ${record.id}: ${String(error)}`);
    }
    await transition(async () => {
      if (ownerEnded()) return finishInterrupted();
      const completed: RunnerSequenceRecord = {
        ...record,
        ...(finalizationFailed ? { outcome: 'finalization_failed' } : {}),
        result,
        state: 'completed',
        notificationPending: record.promoted && record.notify,
      };
      await store.save(completed);
      if (ownerEnded()) return finishInterrupted();
      Object.assign(record, completed);
      options.onChange();
    });
    await notify(record);
  };

  return {
    store,
    recover,
    async run(
      params: BashParams,
      context: PoHeadlessExecutionContext,
      toolCallId: string,
      signal?: AbortSignal,
      onUpdate?: (result: PoHeadlessToolResult) => void,
      wakeOnExit = true,
    ): Promise<PoHeadlessToolResult> {
      assertAvailable();
      if (context.sessionId !== options.sessionId) throw new Error('Sequence belongs to another session.');
      validateSequenceCommands(params.command);
      validateTimeout(params.timeout);
      if (!context.toolContinuation) throw new Error('This host does not support guarded Bash command sequences.');
      signal?.throwIfAborted();
      await recover();
      assertAvailable();
      signal?.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const ownerAbort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener('abort', ownerAbort, { once: true });
      const record: RunnerSequenceRecord = {
        id: `${SEQUENCE_PREFIX}${crypto.randomUUID()}`,
        owner,
        sessionId: options.sessionId,
        name: params.name ?? 'command-sequence',
        state: 'running',
        promoted: false,
        // Long-lived services do not hold the turn open, but still report their exit.
        notify: wakeOnExit,
        notificationPending: false,
        createdAt: new Date(dependencies.clock.now()).toISOString(),
        stages: params.command.map((command, index) => ({ index, command, state: 'pending' })),
      };
      const mutex = Semaphore.makeUnsafe(1);
      const transition: Transition = (f) =>
        options.effects
          .run(
            mutex.withPermit(
              Effect.tryPromise({
                try: f,
                catch: runnerErrorFailure,
              }),
            ),
          )
          .catch(rethrowRunnerCause);
      const checkCancellation = async (admission?: AbortSignal): Promise<void> => {
        admission?.throwIfAborted();
        controller.signal.throwIfAborted();
        if (await store.stopRequested(record.id)) controller.abort(new Error('Sequence stop requested.'));
        admission?.throwIfAborted();
        controller.signal.throwIfAborted();
      };
      const handoff = Deferred.makeUnsafe<PoHeadlessToolResult, RunnerBoundaryFailure>();
      const resolveHandoff = (result: PoHeadlessToolResult) => Deferred.doneUnsafe(handoff, Effect.succeed(result));
      const rejectHandoff = (error: unknown) => Deferred.doneUnsafe(handoff, Effect.fail(runnerBoundaryFailure(error)));
      // Call only within a transition, after the promoted manifest has been persisted.
      const commitHandoff = (queued: boolean): void => {
        if (!record.promoted) {
          record.promoted = true;
          signal?.removeEventListener('abort', abort);
          resolveHandoff(
            textResult(
              [
                queued
                  ? `Sequence ${record.name} (${record.id}) is queued for host capacity. Inspect its status before retrying.`
                  : `Sequence ${record.name} (${record.id}) continues in the background. Inspect its status before retrying.`,
                ...(params.interactive
                  ? [
                      ...(queued ? ['Terminal input is unavailable until the interactive stage is registered.'] : []),
                      'Only the last command is interactive. Inspect its stage runner ID and logs, then send input with runner.input or po-runner input using that stage ID, not the sequence ID.',
                    ]
                  : []),
              ].join('\n'),
              { ...details(record), promoted: true, ...(queued ? { queued: true } : {}) },
            ),
          );
        }
        options.onChange();
      };
      const promote = async (): Promise<void> => {
        if (record.promoted || record.outcome || controller.signal.aborted) return;
        await store.save({ ...record, promoted: true });
        if (!controller.signal.aborted) commitHandoff(false);
      };
      const cancelTimer = params.background
        ? undefined
        : dependencies.clock.after(getBackgroundThresholdMs(dependencies.environment), () => {
            void transition(promote).catch((error: unknown) => {
              controller.abort(error);
              rejectHandoff(error);
            });
          });
      const entry = { record, controller, service: params.background === true, work: Promise.resolve() };
      active.set(record.id, entry);
      let workLifetime: AbortSignal | undefined;
      const work = async (lifetime?: AbortSignal): Promise<void> => {
        workLifetime = lifetime;
        const close = () => controller.abort(lifetime?.reason);
        if (lifetime?.aborted) close();
        lifetime?.addEventListener('abort', close, { once: true });
        try {
          await transition(async () => {
            await save(record);
            if (params.background) await promote();
          });
          await execute(
            record,
            controller,
            params,
            context,
            toolCallId,
            transition,
            checkCancellation,
            commitHandoff,
            lifetime,
            onUpdate,
          );
        } finally {
          lifetime?.removeEventListener('abort', close);
        }
      };
      entry.work = (options.runWork ? options.runWork(work) : work())
        .catch(async (error: unknown) => {
          // Once handed off, rejecting the foreground promise no longer reaches the assistant.
          if (!record.promoted || !record.notify || disposed || options.signal?.aborted || record.state === 'completed')
            throw error;
          interrupt(record);
          record.result = textResult(
            `Sequence ${record.id} interrupted by a runner error. Verify the outcome before retrying.`,
            { id: record.id, sequenceId: record.id, sequence: true, failure: bashFailure('internal_error') },
            true,
          );
          try {
            await store.save(record);
          } finally {
            await notify(record);
            options.onChange();
          }
          throw error;
        })
        .finally(() => {
          options.signal?.removeEventListener('abort', ownerAbort);
          if (!record.notificationPending || disposed || options.signal?.aborted) active.delete(record.id);
        });
      // Observe retained failures even after the foreground caller has received its ID.
      void entry.work.then(
        () => resolveHandoff(record.result!),
        (error) => {
          rejectHandoff(error);
          // Closing the session interrupts its sequences on purpose; the next start recovers and reports them.
          if (disposed || options.signal?.aborted || workLifetime?.aborted) return;
          options.onWarning(`Sequence ${record.id} failed: ${String(error)}`);
        },
      );
      try {
        return await options.effects.run(Deferred.await(handoff)).catch(rethrowRunnerCause);
      } finally {
        cancelTimer?.();
        signal?.removeEventListener('abort', abort);
      }
    },
    async stop(id: string, reason?: string) {
      const requested = await store.requestStop(id, reason);
      active.get(id)?.controller?.abort(new Error(reason ?? 'Sequence stop requested.'));
      return requested;
    },
    list: (includeCompleted?: boolean) => store.list(includeCompleted),
    get: (id: string) => store.get(id),
    queuedSequences(): QueuedSequenceView[] {
      return [...active.values()].flatMap(({ record }) => {
        const stage = record.state === 'running' && record.stages.find((item) => item.state === 'queued');
        return stage && stage.queuedAt
          ? [{ id: record.id, name: record.name, queuedAt: stage.queuedAt, stageIndex: stage.index }]
          : [];
      });
    },
    activeWork(): BackgroundProviderWorkItem[] {
      return [...active.values()]
        .filter(({ record }) => record.state === 'running' || record.notificationPending)
        .map(({ record, service }) => ({
          id: record.id,
          sessionId: record.sessionId,
          label: record.name,
          ...(record.state === 'running'
            ? { status: service || !record.notify ? BACKGROUND_SERVICE_STATUS : 'running' }
            : {}),
        }));
    },
    refresh(): Promise<void> {
      if (disposed) return Promise.resolve();
      refreshing ??= (async () => {
        await recover();
        for (const { record, controller } of active.values()) {
          if (disposed) return;
          if (record.state === 'running' && controller && (await store.stopRequested(record.id)))
            controller.abort(new Error('Sequence stop requested.'));
          await notify(record);
          if (record.state === 'completed' && !record.notificationPending) active.delete(record.id);
        }
      })().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    },
    async recoveryText(): Promise<string> {
      const records = await store.list();
      return records
        .map(
          (record) =>
            `Active sequence ${record.name} (${record.id}), inspect runner.status({ id: ${JSON.stringify(record.id)} }).`,
        )
        .join('\n');
    },
    dispose(): Promise<void> {
      if (disposal) return disposal;
      disposed = true;
      for (const { controller } of active.values()) controller?.abort(new Error('Runner session ended.'));
      disposal = Promise.allSettled([recovery, refreshing, ...[...active.values()].map(({ work }) => work)]).then(
        () => undefined,
      );
      return disposal;
    },
  };
}

export type RunnerSequenceService = ReturnType<typeof createRunnerSequenceService>;
