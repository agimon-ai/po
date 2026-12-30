import { Effect } from 'effect';

import { AWAITED_INLINE_CHILD_GUIDANCE, AWAITED_INLINE_RESUME_NOTE } from '../../constants/awaitedInlineRun';
import { PoTeamOperationError } from '../../dataTypes/teamErrors';
import { availableModelInfos } from '../modelInfo';
import { MAIN_AGENT_SENDER, parseRunIdentity } from '../nativeRunCoordinator';
import type { NativeRunWaiter } from '../nativeRunCoordinator/type';
import { DEADLINE_SENDER, DEADLINE_TRANSCRIPT_ENTRIES, deadlineWarning, timedOutResult } from '../runDeadline';
import { runTeamEffect } from '../runWithConcurrency';
import { createSessionScope } from '../sessionPaths';
import { webSha256Hex } from '../sha256Hex';
import type { AwaitedInlineInput, AwaitedInlineOptions, AwaitedInlineResult } from './type';

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'stopped']);

function validate(input: unknown): AwaitedInlineInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('team.run requires an object.');
  const value = input as Record<string, unknown>;
  const resuming = value.resumeRunId !== undefined;
  if (resuming && (typeof value.resumeRunId !== 'string' || !value.resumeRunId.trim()))
    throw new Error('team.run resumeRunId must be a nonblank run ID.');
  if (resuming && (value.systemPrompt !== undefined || value.model !== undefined))
    throw new Error(
      'team.run resumeRunId continues a run with its own prompt and model: pass only resumeRunId, task and timeoutMs.',
    );
  for (const key of resuming ? (['task'] as const) : (['systemPrompt', 'task'] as const)) {
    if (typeof value[key] !== 'string' || !value[key].trim()) throw new Error(`team.run requires a nonblank ${key}.`);
  }
  if (value.model !== undefined && (typeof value.model !== 'string' || !value.model.trim()))
    throw new Error('team.run model must be a nonblank string.');
  if (
    value.timeoutMs !== undefined &&
    (typeof value.timeoutMs !== 'number' ||
      !Number.isSafeInteger(value.timeoutMs) ||
      value.timeoutMs <= 0 ||
      value.timeoutMs > MAX_TIMEOUT_MS)
  )
    throw new Error(`team.run timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  return {
    ...(resuming ? { resumeRunId: (value.resumeRunId as string).trim() } : {}),
    ...(typeof value.systemPrompt === 'string' ? { systemPrompt: value.systemPrompt.trim() } : {}),
    task: (value.task as string).trim(),
    ...(typeof value.model === 'string' ? { model: value.model.trim() } : {}),
    ...(typeof value.timeoutMs === 'number' ? { timeoutMs: value.timeoutMs } : {}),
  };
}

/** Session-owned adapter over the existing planner and coordinator, with no child completion messages. */
export function createAwaitedInlineRunner(options: AwaitedInlineOptions) {
  const lifetime = new AbortController();
  const active = new Set<Promise<AwaitedInlineResult>>();
  const emitWarning = (message: string): void => {
    try {
      options.warn?.(message);
    } catch {
      // A failing warning sink is only an observer and must not disrupt run execution or cleanup.
    }
  };

  /** Continues an earlier run on its own conversation, or undefined when it cannot and the call starts fresh. */
  const resumeRun = async (runId: string, task: string): Promise<NativeRunWaiter | undefined> => {
    const { coordinator, execution } = options;
    const earlier = coordinator.status(execution.sessionId, runId);
    if (earlier?.identity === undefined) return undefined;
    let waiter: NativeRunWaiter | undefined;
    try {
      waiter = coordinator.waitFor(execution.sessionId, runId);
      await coordinator.resume(
        execution.sessionId,
        createSessionScope(execution.sessionId),
        { runId, agent: earlier.agent, task, cwd: execution.cwd },
        { text: `${AWAITED_INLINE_RESUME_NOTE}\n\n${task}`, sender: MAIN_AGENT_SENDER },
        { identity: earlier.identity, inline: true, awaited: true, delivery: 'silent' },
      );
      return waiter;
    } catch (error) {
      // Still active, no longer kept, or this host cannot resume: log and start a fresh run instead.
      emitWarning(`Could not resume inline run '${runId}': ${error instanceof Error ? error.message : String(error)}`);
      waiter?.dispose();
      return undefined;
    }
  };

  /** Continues the finished awaited run the caller named, or throws why it cannot; never starts a fresh run. */
  const resumeNamed = async (runId: string, task: string): Promise<NativeRunWaiter> => {
    const { coordinator, execution } = options;
    if (!coordinator.canResume()) throw new Error('This host cannot resume finished runs; start a new team.run.');
    const status = coordinator.status(execution.sessionId, runId);
    if (status && !TERMINAL_STATUSES.has(status.status))
      throw new Error(`Run '${runId}' is still running; wait for its result before resuming it.`);
    const reported = await coordinator.reported(runId);
    if (!reported) throw new Error(`No finished team.run matches '${runId}'; start a new team.run.`);
    const identity = parseRunIdentity(reported.meta);
    if (!identity)
      throw new Error(`Run '${runId}' is no longer kept for resume; start a new team.run with the work so far.`);
    if (!identity.awaited)
      throw new Error(
        `Run '${runId}' is a background run: continue it with team.steer({ id: "${runId}", message: "<next step>" }).`,
      );
    const waiter = coordinator.waitFor(execution.sessionId, runId);
    try {
      await coordinator.resume(
        execution.sessionId,
        createSessionScope(execution.sessionId),
        { runId, agent: reported.agent ?? status?.agent ?? 'inline', task, cwd: execution.cwd },
        // The caller wrote this follow-up for the run, so it needs no rerun note.
        { text: task, sender: MAIN_AGENT_SENDER },
        { identity: identity.identity, inline: true, awaited: true, delivery: 'silent' },
      );
      return waiter;
    } catch (error) {
      waiter.dispose();
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Run '${runId}' could not resume: ${reason} Start a new team.run with the work so far.`);
    }
  };

  const execute = async (input: unknown, parentSignal: AbortSignal): Promise<AwaitedInlineResult> => {
    const result = await executeLeg(input, parentSignal);
    if (!options.recordResult || !result.runId) return result;
    const request = (input ?? {}) as { task?: unknown; resumeRunId?: unknown };
    try {
      await options.recordResult({
        runId: result.runId,
        invocationId: crypto.randomUUID(),
        status: result.status,
        task: typeof request.task === 'string' ? request.task : '',
        output: result.output,
        ...(result.error === undefined ? {} : { error: result.error }),
        resumed: typeof request.resumeRunId === 'string',
      });
    } catch (error) {
      emitWarning(`Could not record the inline run result: ${error instanceof Error ? error.message : String(error)}`);
    }
    return result;
  };

  const executeLeg = async (input: unknown, parentSignal: AbortSignal): Promise<AwaitedInlineResult> => {
    let runId: string | undefined;
    let promptHash: string | undefined;
    const notify = (status: 'running' | AwaitedInlineResult['status']) => {
      if (!runId) return;
      try {
        options.emit?.({
          sessionId: options.execution.sessionId,
          runId,
          status,
          ...(status === 'running' && promptHash ? { promptHash } : {}),
        });
      } catch (error) {
        // Lifecycle observers must not prevent launch, cleanup, or completion acknowledgement.
        emitWarning(`Inline run observer failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const finish = (result: AwaitedInlineResult): AwaitedInlineResult => {
      notify(result.status);
      return result;
    };
    let waiter: ReturnType<AwaitedInlineOptions['coordinator']['waitFor']> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let warningTimer: ReturnType<typeof setTimeout> | undefined;
    let removeAbort: (() => void) | undefined;
    let signal: AbortSignal | undefined;
    try {
      const params = validate(input);
      const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const deadline = new AbortController();
      // The warning counts from here too, so a slow model lookup or spawn cannot push it past the deadline.
      const deadlineAt = Date.now() + timeoutMs;
      timer = setTimeout(() => deadline.abort(new Error(`Inline agent timed out after ${timeoutMs}ms.`)), timeoutMs);
      timer.unref?.();
      signal = AbortSignal.any([parentSignal, lifetime.signal, deadline.signal]);
      signal.throwIfAborted();
      const execution = options.execution;
      const models = await availableModelInfos(execution);
      signal.throwIfAborted();
      let previous: string | undefined;
      if (params.resumeRunId !== undefined) {
        previous = params.resumeRunId;
        waiter = await resumeNamed(previous, params.task);
      } else {
        promptHash = await (options.sha256Hex ?? webSha256Hex)(
          JSON.stringify([params.systemPrompt, params.task, params.model ?? null]),
        );
        signal.throwIfAborted();
        // A rerun workflow step continues the run its earlier execution started for the same ask.
        previous = options.previousRun?.(execution.sessionId, promptHash);
        waiter = previous === undefined ? undefined : await resumeRun(previous, params.task);
      }
      if (previous !== undefined && waiter) {
        runId = previous;
        notify('running');
      } else {
        runId = crypto.randomUUID();
        notify('running');
        waiter = options.coordinator.waitFor(execution.sessionId, runId);
        const plan = await options.planner.spawn(
          {
            single: {
              agent: 'inline',
              inlineAgent: { systemPrompt: `${params.systemPrompt}\n\n${AWAITED_INLINE_CHILD_GUIDANCE}` },
              task: params.task,
              ...(params.model ? { model: params.model } : {}),
            },
            cwd: execution.cwd,
            agentScope: 'both',
            sessionScope: createSessionScope(execution.sessionId),
            environment: execution.environment,
            parentSessionId: execution.sessionId,
            parentSelection: execution.selection,
            ...(execution.model ? { parentModel: execution.model } : {}),
            availableModels: models,
            preallocatedRunIds: [runId],
            awaitedInline: true,
            signal,
          },
          options.config,
        );
        const outcome = plan.outcomes[0];
        if (!outcome?.runId) throw new Error(outcome?.error ?? 'The inline agent did not start.');
      }
      const childRunId = runId;
      const warning = deadlineWarning(timeoutMs);
      warningTimer = setTimeout(
        () =>
          // A run that ended before its notice needs none; the deadline still stops whatever remains.
          void options.coordinator
            .steer(execution.sessionId, childRunId, { text: warning.text, sender: DEADLINE_SENDER })
            .catch((error) => {
              emitWarning(
                `Could not send deadline warning to inline run '${childRunId}': ${error instanceof Error ? error.message : String(error)}`,
              );
            }),
        Math.max(0, deadlineAt - warning.leadMs - Date.now()),
      );
      warningTimer.unref?.();
      const currentWaiter = waiter!;
      const completion = await runTeamEffect(
        Effect.raceFirst(
          Effect.tryPromise({ try: () => currentWaiter.result, catch: (cause) => new PoTeamOperationError({ cause }) }),
          Effect.callback<undefined>((resume) => {
            const abort = () => resume(Effect.undefined);
            signal!.addEventListener('abort', abort, { once: true });
            removeAbort = () => signal!.removeEventListener('abort', abort);
            if (signal!.aborted) abort();
            return Effect.sync(() => {
              signal!.removeEventListener('abort', abort);
            });
          }),
        ),
        options.invocation,
      ).catch((error) => {
        throw error instanceof PoTeamOperationError ? error.cause : error;
      });
      if (completion) return finish(completion);
      const reason = signal.reason instanceof Error ? signal.reason.message : 'The inline agent was cancelled.';
      const child = options.coordinator.get(execution.sessionId, runId);
      if (child) await child.stop(reason);
      // The child and its completion acknowledgement must finish before its owner can release the hold.
      const stopped = await waiter.result;
      if (stopped.status === 'failed') return finish(stopped);
      if (signal.reason !== deadline.signal.reason) return finish({ ...stopped, status: 'stopped', error: reason });
      // Timed out: hand back the child's work so far and how to continue the same run.
      const entries = await options.coordinator
        .readTranscript(execution.sessionId, runId, DEADLINE_TRANSCRIPT_ENTRIES)
        .catch(() => undefined);
      const timedOut = timedOutResult(runId, timeoutMs, entries, {
        mode: 'awaited',
        canResume: options.coordinator.canResume(),
      });
      return finish({ ...stopped, status: 'stopped', error: timedOut.error, output: timedOut.output ?? '' });
    } catch (error) {
      let cleanupError: unknown;
      if (runId) {
        const child = options.coordinator.get(options.execution.sessionId, runId);
        if (child) {
          try {
            await child.stop('The owning inline run failed or was cancelled.');
          } catch (stopError) {
            cleanupError = stopError;
          }
        }
        const status = options.coordinator.status(options.execution.sessionId, runId)?.status;
        // A stop may throw after publishing its terminal event. Still retain ownership through acknowledgement.
        if (status === 'completed' || status === 'failed' || status === 'stopped') await waiter?.result;
      }
      const failure = cleanupError ?? error;
      return finish({
        ...(runId ? { runId } : {}),
        status: cleanupError ? 'failed' : signal?.aborted ? 'stopped' : 'failed',
        output: '',
        error: failure instanceof Error ? failure.message : String(failure),
      });
    } finally {
      clearTimeout(timer);
      clearTimeout(warningTimer);
      removeAbort?.();
      waiter?.dispose();
    }
  };

  return {
    run(input: unknown, signal: AbortSignal): Promise<AwaitedInlineResult> {
      const pending = execute(input, signal);
      active.add(pending);
      void pending.finally(() => active.delete(pending));
      return pending;
    },
    async close(): Promise<void> {
      lifetime.abort(new Error('The owning Team session is shutting down.'));
      await Promise.all(active);
    },
  };
}
