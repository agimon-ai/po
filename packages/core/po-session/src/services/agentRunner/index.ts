import { holdsSettledSession } from '@agimon-ai/po-core/backgroundWork';
import {
  MAX_LAUNCH_PROFILE_NAME_LENGTH,
  type PoAgentRunInput,
  type PoAgentRunResult,
  type PoAgentRunService,
  type PoHubSessionSelection,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '@agimon-ai/po-core/hubChannel';
import { Clock, Effect, Schedule } from 'effect';

import { AgentRunFailure } from '../../dataTypes/sessionErrors';
import type { AgentRunDependencies } from './type';

export type { AgentRunApprovals, AgentRunDependencies } from './type';

export const DEFAULT_AGENT_RUN_TIMEOUT_MS = 10 * 60_000;
export const MAX_AGENT_RUN_TIMEOUT_MS = 2 * 60 * 60_000;
const POLL_MS = 1_000;
const NAME_MAX = 60;
const INPUT_KEYS = new Set([
  'task',
  'systemPrompt',
  'preset',
  'modes',
  'profile',
  'domains',
  'model',
  'thinking',
  'cwd',
  'timeoutMs',
]);
const LAST_CONTROL_CODE = 0x1f;
const DELETE_CODE = 0x7f;

function hasControl(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= LAST_CONTROL_CODE || code === DELETE_CODE) return true;
  }
  return false;
}
/** A turn ended by these never produced a reply the caller can use. */
const UNFINISHED_STOPS = new Set(['error', 'aborted', 'toolUse']);

type ParsedInput = PoAgentRunInput & { readonly timeoutMs: number };

/** A value that becomes a harness flag argument on Node: no leading dash, no control characters, bounded. */
function name(field: string, value: unknown, list = false): string {
  if (typeof value !== 'string') throw new TypeError(`agent: ${field} must be a string.`);
  const text = value.trim();
  if (
    text === '' ||
    text.length > MAX_LAUNCH_PROFILE_NAME_LENGTH ||
    text.startsWith('-') ||
    hasControl(text) ||
    (list && text.includes(','))
  )
    throw new TypeError(`agent: ${field} '${value.slice(0, 40)}' is not a valid name.`);
  return text;
}

function names(field: string, value: unknown): string[] {
  if (!Array.isArray(value)) throw new TypeError(`agent: ${field} must be an array of names.`);
  return [...new Set(value.map((entry) => name(field, entry, true)))];
}

/** Validates an agent run request at the trust boundary. Throws a TypeError naming the bad field. */
export function parseAgentRunInput(value: unknown): ParsedInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('agent: input must be an object with a task.');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key === 'majorMode' || key === 'minorModes') throw new TypeError(`agent: '${key}' is retired; use modes.`);
    if (!INPUT_KEYS.has(key)) throw new TypeError(`agent: unknown field '${key}'.`);
  }
  const { task, systemPrompt, cwd, timeoutMs, profile } = record;
  if (typeof task !== 'string' || task.trim() === '') throw new TypeError('agent: task must be a non-empty string.');
  if (systemPrompt !== undefined && typeof systemPrompt !== 'string')
    throw new TypeError('agent: systemPrompt must be a string.');
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.startsWith('/') || hasControl(cwd)))
    throw new TypeError('agent: cwd must be an absolute path.');
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_AGENT_RUN_TIMEOUT_MS)
  )
    throw new TypeError(`agent: timeoutMs must be an integer from 1 to ${MAX_AGENT_RUN_TIMEOUT_MS}.`);
  return {
    task,
    ...(systemPrompt === undefined || systemPrompt === '' ? {} : { systemPrompt }),
    ...(record.preset === undefined ? {} : { preset: name('preset', record.preset) }),
    ...(record.modes === undefined ? {} : { modes: names('modes', record.modes) }),
    ...(profile === undefined ? {} : { profile: profile === null ? null : name('profile', profile) }),
    ...(record.domains === undefined ? {} : { domains: names('domains', record.domains) }),
    ...(record.model === undefined ? {} : { model: name('model', record.model) }),
    ...(record.thinking === undefined ? {} : { thinking: name('thinking', record.thinking) }),
    ...(cwd === undefined ? {} : { cwd }),
    timeoutMs: (timeoutMs as number | undefined) ?? DEFAULT_AGENT_RUN_TIMEOUT_MS,
  };
}

/** Same request, same hash: the parsed input with its keys in a fixed order, so `profile: null` and unset differ. */
export async function agentRunHash(input: ParsedInput): Promise<string> {
  const ordered = Object.fromEntries(
    [...INPUT_KEYS].filter((key) => key in input).map((key) => [key, input[key as keyof ParsedInput]]),
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(ordered)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

type Reply = { status: 'completed'; text: string } | { status: 'failed' | 'stopped'; error: string } | undefined;

/** Over message entries newest first, the newest assistant message decides: a finished reply, an error or abort, or nothing usable. */
export function finalReply(entries: readonly unknown[]): Reply {
  for (const item of entries) {
    const entry = item as { type?: unknown; message?: Record<string, unknown> } | null;
    const message = entry?.type === 'message' ? entry.message : undefined;
    if (message?.role !== 'assistant') continue;
    const stop = typeof message.stopReason === 'string' ? message.stopReason : '';
    if (stop === 'error')
      return {
        status: 'failed',
        error: typeof message.errorMessage === 'string' ? message.errorMessage : 'The agent run failed.',
      };
    if (stop === 'aborted') return { status: 'stopped', error: 'The agent run was stopped.' };
    if (UNFINISHED_STOPS.has(stop)) return undefined;
    const content = message.content;
    const text = (
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter(
                (part): part is { type: 'text'; text: string } =>
                  part?.type === 'text' && typeof part.text === 'string',
              )
              .map((part) => part.text)
              .join('')
          : ''
    ).trim();
    return text === '' ? undefined : { status: 'completed', text };
  }
  return undefined;
}

function selectionOf(input: ParsedInput): PoHubSessionSelection | undefined {
  const selection = {
    ...(input.preset === undefined ? {} : { preset: input.preset }),
    ...(input.modes === undefined ? {} : { modes: input.modes }),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    ...(input.domains === undefined ? {} : { domains: input.domains }),
  };
  return Object.keys(selection).length === 0 ? undefined : selection;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Settles with `work`, or fails once `signal` aborts; no timer or listener outlives it. */
function until<T, E>(work: Promise<T>, signal: AbortSignal, onError: (cause: unknown) => E): Effect.Effect<T, E> {
  const aborted = Effect.callback<never, E>((resume) => {
    if (signal.aborted) {
      resume(Effect.fail(onError(signal.reason)));
      return;
    }
    const stop = () => resume(Effect.fail(onError(signal.reason)));
    signal.addEventListener('abort', stop, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', stop));
  });
  return Effect.raceFirst(Effect.tryPromise({ try: () => work, catch: onError }), aborted);
}

/**
 * Runs tasks in unattended child sessions of one owning session. A child keeps the workflow-step provenance, so it
 * stays out of the rail and reads like a step session once released.
 */
export function createAgentRunService(dependencies: AgentRunDependencies): PoAgentRunService {
  const { sessionId: parentSessionId, sessions } = dependencies;
  const pollMs = dependencies.pollMs ?? POLL_MS;
  const failure = (cause: unknown) => new AgentRunFailure({ cause });
  const run = Effect.fn('po_session.agent_run', { captureStackTrace: false })(function* (
    input: ParsedInput,
    options: NonNullable<Parameters<PoAgentRunService['run']>[1]>,
  ) {
    const hash = yield* Effect.promise(() => agentRunHash(input));
    const cwd = input.cwd ?? dependencies.cwd;
    if (!sessions?.prompt || !sessions.readExecutionState || !sessions.readMessages || cwd === undefined)
      return {
        status: 'failed',
        output: '',
        error: 'This host cannot run agent sessions.',
      } satisfies PoAgentRunResult;
    const timer = new AbortController();
    const timeout = timer.signal;
    yield* Effect.forkScoped(
      Effect.never.pipe(
        Effect.timeout(input.timeoutMs),
        Effect.catchTag('TimeoutError', () => Effect.sync(() => timer.abort())),
      ),
      { startImmediately: true },
    );
    const signal = AbortSignal.any([
      dependencies.lifetime,
      timeout,
      ...(options.signal === undefined ? [] : [options.signal]),
    ]);
    const owned = { parentSessionId };
    let sessionId: string | undefined;
    const execute = Effect.gen(function* () {
      const selection = selectionOf(input);
      const scope = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            sessions.create({
              cwd,
              name: `Agent: ${input.task.trim().split('\n', 1)[0]!.slice(0, NAME_MAX)}`,
              parentSessionId,
              // Keeps the child out of the rail, hidden once released, and never revived on restart.
              sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
              interaction: 'unattended',
              ...(options.requireCodeMode ? { requireCodeMode: true } : {}),
              ...(selection === undefined ? {} : { selection }),
              ...(input.model === undefined ? {} : { model: input.model }),
              ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
              ...(input.systemPrompt === undefined ? {} : { appendSystemPrompt: input.systemPrompt }),
              signal,
            }),
          catch: failure,
        }),
        ({ sessionId: child }) =>
          Effect.promise(async () => {
            // Cleanup failures are reported, never in place of the run's own outcome.
            const cleanup = async (step: () => Promise<unknown> | undefined) => {
              try {
                await step();
              } catch (error) {
                dependencies.onError?.(error);
              }
            };
            if (signal.aborted) await cleanup(() => sessions.abort?.(child, owned));
            await cleanup(() => dependencies.approvals()?.abandon(child));
            await cleanup(() => sessions.release?.(child, owned));
          }),
      );
      sessionId = scope.sessionId;
      const child = scope.sessionId;
      const receipt = yield* Effect.tryPromise({
        catch: failure,
        try: async () => {
          signal.throwIfAborted();
          options.onStarted?.(child, hash);
          return await sessions.prompt!(child, input.task, { ...owned, signal });
        },
      });
      yield* until(receipt.settled, signal, failure);
      const settled = Effect.tryPromise({
        catch: failure,
        try: async () => {
          signal.throwIfAborted();
          const state = await sessions.readExecutionState!(child, owned);
          return (
            state.isIdle &&
            !state.hasPendingMessages &&
            !(state.backgroundWork?.items.some(holdsSettledSession) ?? false) &&
            ((await dependencies.approvals()?.unsettled(child))?.length ?? 0) === 0
          );
        },
      });
      yield* settled.pipe(Effect.repeat(Schedule.spaced(pollMs).pipe(Schedule.while((step) => !step.input))));
      const reply = yield* Effect.tryPromise({
        catch: failure,
        try: async () => {
          signal.throwIfAborted();
          return finalReply(await sessions.readMessages!(child, { ...owned, limit: 20 }));
        },
      });
      return (
        reply === undefined
          ? { sessionId: child, status: 'failed', output: '', error: 'The agent ended without a reply.' }
          : reply.status === 'completed'
            ? { sessionId: child, status: 'completed', output: reply.text }
            : { sessionId: child, status: reply.status, output: '', error: reply.error }
      ) satisfies PoAgentRunResult;
    });
    return yield* execute.pipe(
      Effect.catchTag('AgentRunFailure', ({ cause }) =>
        Effect.succeed<PoAgentRunResult>({
          ...(sessionId === undefined ? {} : { sessionId }),
          status: signal.aborted && !timeout.aborted ? 'stopped' : 'failed',
          output: '',
          error: timeout.aborted ? `The agent did not finish within ${input.timeoutMs}ms.` : errorText(cause),
        }),
      ),
    );
  });
  return {
    async run(raw, options = {}) {
      const work = Effect.scoped(run(parseAgentRunInput(raw), options));
      return await Effect.runPromise(
        dependencies.clock ? Effect.provideService(work, Clock.Clock, dependencies.clock) : work,
      );
    },
  };
}
