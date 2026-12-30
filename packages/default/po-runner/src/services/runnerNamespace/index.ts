import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Effect } from 'effect';

import { MAX_INPUT_CHARS, MAX_LINES } from '../../constants/runnerLogApi';
import type { RunnerSequenceRecord } from '../../types/runnerSequence';
import type { RunnerEffects } from '../runnerEffects';
import { runnerId, type RunnerOperations } from '../runnerOperations';
import { isSequenceId } from '../runnerSequenceStore';

export interface RunnerNamespaceOptions {
  effects: Pick<RunnerEffects, 'run'>;
  sessionId: string;
  operations: RunnerOperations;
  sequences?: {
    list(all?: boolean): Promise<RunnerSequenceRecord[]>;
    get(id: string): Promise<RunnerSequenceRecord | undefined>;
    stop(id: string, reason?: string): Promise<unknown>;
  };
  assertAvailable(): void;
}

const DECLARATIONS = `declare namespace Runner {
  interface Record {
    id: string; name: string; command: string; cwd: string; sessionId: string;
    state: 'running' | 'completed'; backend: 'rmux' | 'tmux' | 'native';
    pid: number; logPath: string; interactive: boolean; startedAt: string; promoted: boolean;
    exit?: { reason: string; code: number | null; signal: string | null; finishedAt: string; stopReason?: string };
  }
  interface Stage {
    index: number; command: string; state: 'pending' | 'queued' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'denied';
    id?: string; logPath?: string; exitCode?: number | null; queuedAt?: string; queuedBuckets?: string[];
  }
  interface Result { content: { type: string; text?: string }[]; details?: {
    id?: string; sequenceId?: string; sequence?: true; runner?: string; stages?: Stage[]; tail?: string;
    timedOut?: true; exitCode?: number | null; logPath?: string;
  }; isError?: boolean; }
  interface Sequence {
    id: string; sessionId: string; name: string; state: 'running' | 'completed';
    outcome?: string; promoted: boolean; queued?: true; createdAt: string; stages?: Stage[]; result?: Result;
  }
  interface Logs {
    text: string; lineCount: number; totalLines: number; fileSize: number; completeBytes: number;
    path: string; exists: boolean; truncated: boolean; lineNumbers?: number[];
  }
  interface Stop { id: string; stopped?: boolean; requested?: boolean; reason?: string; }
}
declare const runner: {
  /** Active runners and sequences in this session; all includes retained history. */
  list(input?: { all?: boolean }): Promise<(Runner.Record | Runner.Sequence)[]>;
  /** Active sequences expose stages, including queued stages without a process ID. Completed sequences expose only the guarded result, including its allowed manifest. */
  status(input: { id: string }): Promise<Runner.Record | Runner.Sequence>;
  /** Finite process log snapshot (last N lines via lines or tail), or a sequence manifest with its guarded final result. */
  logs(input: { id: string; grep?: string; ignoreCase?: boolean; contextLines?: number } & ({ lines?: number; tail?: never } | { tail?: number; lines?: never })): Promise<Runner.Logs | Runner.Sequence>;
  /** Stop a process or request cancellation of an entire sequence, including while queued. Requested is not confirmed stopped. */
  stop(input: { id: string; reason?: string }): Promise<Runner.Stop>;
  /** Stop this session's active work. Outcomes are per ID, not unconditional success. */
  stopAll(input?: { reason?: string }): Promise<Runner.Stop[]>;
  /** Send input to a running interactive process, never to a sequence. */
  input(input: { id: string; text?: string; enter?: boolean }): Promise<{ id: string; delivered: boolean }>;
};`;

function invalidRunnerArgs(message: string): Error {
  return Object.assign(new Error(message), { code: 'member/invalid_args', ran: false });
}

function parameters(input: unknown, fields: readonly string[], optional = false): Record<string, unknown> {
  if (input === undefined && optional) return {};
  // A bare id string is unambiguous for the members that take one.
  if (typeof input === 'string' && fields.includes('id')) return { id: input };
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw invalidRunnerArgs(`Expected an object with the documented runner fields: ${fields.join(', ')}.`);
  for (const key of Object.keys(input))
    if (!fields.includes(key)) throw invalidRunnerArgs(`Unknown runner field: ${key}. Allowed: ${fields.join(', ')}.`);
  return input as Record<string, unknown>;
}

function optionalString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value !== undefined && (typeof value !== 'string' || value.length > MAX_INPUT_CHARS))
    throw invalidRunnerArgs(`${field} must be a string of at most ${MAX_INPUT_CHARS} characters.`);
  return value as string | undefined;
}

function optionalBoolean(record: Record<string, unknown>, field: string): boolean | undefined {
  const value = record[field];
  if (value !== undefined && typeof value !== 'boolean') throw invalidRunnerArgs(`${field} must be a boolean.`);
  return value as boolean | undefined;
}

function sequenceView(record: RunnerSequenceRecord) {
  const { id, sessionId, name, state, outcome, promoted, createdAt, stages, result } = record;
  return {
    id,
    sessionId,
    name,
    state,
    outcome,
    promoted,
    createdAt,
    ...(state === 'running'
      ? { stages, ...(stages.some((stage) => stage.state === 'queued') ? { queued: true } : {}) }
      : {}),
    result,
  };
}

export function createRunnerNamespace(options: RunnerNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'runner',
    // Stopping this session's own runs is session state; input reaches a live process, so it is a write.
    access: {
      effect: 'read',
      members: { stop: { effect: 'session' }, stopAll: { effect: 'session' }, input: { effect: 'write' } },
    },
    promptPriority: 30,
    promptGuideline: 'Inspect runs with runner.logs({ id, lines?, tail?, grep?, ignoreCase?, contextLines? }).',
    summary:
      'Inspect supervised Bash processes and sequential command groups, read saved logs, provide interactive input, and stop unused work.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Runner namespace belongs to another session.');
      const disposal = new AbortController();
      const signal = AbortSignal.any([run.signal, disposal.signal]);
      run.onDispose(() => disposal.abort(new Error('Runner namespace run is disposed.')));
      const check = () => {
        signal.throwIfAborted();
        options.assertAvailable();
      };
      const operations = options.operations.programs;
      const sequences = options.sequences;
      const detached = <T>(work: Effect.Effect<T>) =>
        options.effects.run(
          Effect.gen(function* () {
            check();
            const value = yield* work;
            check();
            return JSON.parse(JSON.stringify(value)) as T;
          }),
        );
      const sequence = Effect.fnUntraced(function* (id: string) {
        if (!sequences || !isSequenceId(id)) return undefined;
        const record = yield* Effect.promise(() => sequences.get(id));
        check();
        if (record && (record.id !== id || record.sessionId !== options.sessionId))
          throw new Error('Sequence belongs to another session.');
        return record;
      });
      const stop = Effect.fnUntraced(function* (id: string, reason?: string) {
        if (yield* sequence(id)) return yield* Effect.promise(() => sequences!.stop(id, reason));
        check();
        return yield* operations.stop(id, reason, check);
      });
      const members: Record<string, unknown> = Object.create(null);
      members.list = (input: unknown) =>
        detached(
          Effect.gen(function* () {
            const record = parameters(input, ['all'], true);
            const all = optionalBoolean(record, 'all');
            const processes = yield* operations.list(all);
            check();
            const records = sequences ? yield* Effect.promise(() => sequences.list(all)) : [];
            for (const item of records)
              if (item.sessionId !== options.sessionId) throw new Error('Sequence belongs to another session.');
            return [...processes, ...records.map(sequenceView)];
          }),
        );
      members.status = (input: unknown) =>
        detached(
          Effect.gen(function* () {
            const record = parameters(input, ['id']);
            const id = runnerId(record.id);
            const found = yield* sequence(id);
            return found ? sequenceView(found) : yield* operations.status(id);
          }),
        );
      members.logs = (input: unknown) =>
        detached(
          Effect.gen(function* () {
            const record = parameters(input, ['id', 'lines', 'tail', 'grep', 'ignoreCase', 'contextLines']);
            const id = runnerId(record.id);
            const grep = optionalString(record, 'grep');
            const ignoreCase = optionalBoolean(record, 'ignoreCase');
            if (record.lines !== undefined && record.tail !== undefined)
              throw invalidRunnerArgs('Specify either lines or tail, not both.');
            for (const [field, minimum] of [
              ['lines', 1],
              ['tail', 1],
              ['contextLines', 0],
            ] as const) {
              const value = record[field];
              if (
                value !== undefined &&
                (!Number.isInteger(value) || Number(value) < minimum || Number(value) > MAX_LINES)
              )
                throw invalidRunnerArgs(`${field} must be an integer between ${minimum} and ${MAX_LINES}.`);
            }
            const lines = (record.lines ?? record.tail) as number | undefined;
            const found = yield* sequence(id);
            if (found) return sequenceView(found);
            return yield* operations.logs(
              id,
              {
                lines,
                contextLines: record.contextLines as number | undefined,
                grep,
                ignoreCase,
              },
              check,
            );
          }),
        );
      members.stop = (input: unknown) =>
        detached(
          Effect.gen(function* () {
            const record = parameters(input, ['id', 'reason']);
            return yield* stop(runnerId(record.id), optionalString(record, 'reason'));
          }),
        );
      members.stopAll = (input: unknown) =>
        detached(
          Effect.gen(function* () {
            const record = parameters(input, ['reason'], true);
            const reason = optionalString(record, 'reason');
            const outcomes: unknown[] = [];
            const records = sequences ? yield* Effect.promise(() => sequences.list()) : [];
            for (const item of records) {
              check();
              if (item.sessionId !== options.sessionId) throw new Error('Sequence belongs to another session.');
              outcomes.push(
                yield* Effect.tryPromise({
                  try: () => sequences!.stop(item.id, reason),
                  catch: (error) => ({ id: item.id, stopped: false, reason: String(error) }),
                }).pipe(Effect.catch((outcome) => Effect.succeed(outcome))),
              );
            }
            check();
            return [...outcomes, ...(yield* operations.stopAll(reason, check))];
          }),
        );
      members.input = (input: unknown) =>
        detached(
          Effect.gen(function* () {
            const record = parameters(input, ['id', 'text', 'enter']);
            const id = runnerId(record.id);
            const text = optionalString(record, 'text');
            const enter = optionalBoolean(record, 'enter');
            const found = yield* sequence(id);
            if (found?.state === 'running' && found.stages.some((stage) => stage.state === 'queued'))
              throw new Error(
                'Terminal input is unavailable while queued. Use the interactive stage runner ID once it is registered.',
              );
            if (found) throw new Error('Input is only available for an interactive process, not a sequence.');
            return yield* operations.input(id, text, enter, check);
          }),
        );
      return members;
    },
  };
}
