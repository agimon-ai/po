import {
  BACKGROUND_CONTEXT,
  fileMutationRunner,
  getOrThrow,
  readBoundedFile,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { parse, stringify } from 'yaml';

import { runGoal, goalIo, type GoalInvocation } from '../goalEffects';
import { validateObjective } from '../parser';

export interface SavedGoal {
  name: string;
  objective: string;
}

const programs = Symbol('saved-goal-effects');
interface SavedGoalEffects {
  list(): Effect.Effect<SavedGoal[], Error>;
  add(input: SavedGoal, assertAvailable?: () => void): Effect.Effect<SavedGoal[], Error>;
  remove(input: { name: string }, assertAvailable?: () => void): Effect.Effect<SavedGoal[], Error>;
}

export interface SavedGoalsStore {
  readonly [programs]?: SavedGoalEffects;
  list(): Promise<SavedGoal[]>;
  add(input: { name: string; objective: string }, assertAvailable?: () => void): Promise<SavedGoal[]>;
  remove(input: { name: string }, assertAvailable?: () => void): Promise<SavedGoal[]>;
}

/** Mounted callers compose the store in their existing scope. Externally
 * supplied stores retain their original Promise contract. */
export function savedGoalEffects(store: SavedGoalsStore): SavedGoalEffects {
  return (
    store[programs] ?? {
      list: () => goalIo(() => store.list()),
      add: (input, guard) => goalIo(() => store.add(input, guard)),
      remove: (input, guard) => goalIo(() => store.remove(input, guard)),
    }
  );
}

const MAX_GOALS = 20;
const MAX_BYTES = 1024 * 1024;
const io = BACKGROUND_CONTEXT;

function nameOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60)
    throw new Error('Saved goal name must contain 1 to 60 characters.');
  return value.trim();
}

function goalOf(value: unknown): SavedGoal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed saved goal.');
  const entry = value as Record<string, unknown>;
  if (Object.keys(entry).some((key) => key !== 'name' && key !== 'objective'))
    throw new Error('Malformed saved goal fields.');
  const name = nameOf(entry.name);
  if (typeof entry.objective !== 'string') throw new Error('Saved goal objective must be text.');
  const objective = entry.objective.trim();
  const error = validateObjective(objective);
  if (error) throw new Error(error);
  return { name, objective };
}

/**
 * Workspace catalog over the injected filesystem, never the session cwd.
 * Cooperating writers share the platform queue by filesystem namespace and canonical root.
 * This is an in-process queue, not a cross-process or cross-Durable-Object lock.
 */
export function createSavedGoalsStore(fs: FileSystem, repoRoot: string, invocation?: GoalInvocation): SavedGoalsStore {
  const location = Effect.fnUntraced(function* () {
    const root = getOrThrow(yield* goalIo(() => fs.canonicalPath(repoRoot, io)));
    const directory = getOrThrow(yield* goalIo(() => fs.joinPath([root, '.po'], io)));
    const file = getOrThrow(yield* goalIo(() => fs.joinPath([directory, 'goals.yaml'], io)));
    const assertBound = Effect.fnUntraced(function* () {
      const prefix = `${root.replaceAll('\\', '/').replace(/\/$/u, '')}/`;
      for (const path of [directory, file]) {
        const canonical = yield* goalIo(() => fs.canonicalPath(path, io));
        if (!canonical.ok && canonical.error.code === 'not_found') continue;
        const resolved = getOrThrow(canonical).replaceAll('\\', '/');
        if (!resolved.startsWith(prefix)) throw new Error('Saved goals path escapes the workspace.');
      }
    });
    yield* assertBound();
    const canonical = yield* goalIo(() => fs.canonicalPath(file, io));
    const keyPath = !canonical.ok && canonical.error.code === 'not_found' ? file : getOrThrow(canonical);
    return { file, directory, key: `${fs.id}:${keyPath}`, assertBound };
  });
  const read = Effect.fnUntraced(function* (file: string) {
    const bytes = yield* goalIo(() => readBoundedFile(fs, file, MAX_BYTES, io)).pipe(
      // Match the normalized code, not FileError identity: duplicated package
      // copies construct distinct classes for the same missing-file result.
      Effect.catchIf(
        (error) => error.code === 'not_found',
        () => Effect.undefined,
      ),
    );
    if (!bytes) return [];
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const document: unknown = parse(content, { maxAliasCount: 0 });
    if (!document || typeof document !== 'object' || Array.isArray(document))
      throw new Error('Malformed saved goals document.');
    const record = document as Record<string, unknown>;
    if (Object.keys(record).some((key) => key !== 'goals') || !Array.isArray(record.goals))
      throw new Error('Malformed saved goals document.');
    if (record.goals.length > MAX_GOALS) throw new Error('At most 20 saved goals are allowed.');
    const goals = record.goals.map(goalOf);
    if (new Set(goals.map((goal) => goal.name)).size !== goals.length)
      throw new Error('Saved goal names must be unique.');
    return goals;
  });
  const mutate = Effect.fnUntraced(function* (
    update: (goals: SavedGoal[]) => SavedGoal[],
    assertAvailable?: () => void,
  ) {
    const { file, directory, key, assertBound } = yield* location();
    yield* fileMutationRunner.acquireTurn(key);
    assertAvailable?.();
    yield* assertBound();
    const goals = update(yield* read(file));
    const content = stringify({ goals });
    if (new TextEncoder().encode(content).length > MAX_BYTES) throw new Error('Saved goals exceed storage limit.');
    assertAvailable?.();
    getOrThrow(yield* goalIo(() => fs.createDir(directory, { recursive: true }, io)));
    // Revalidate after staging, immediately before publication. Neither the
    // writer nor the queue may outlive cleanup of a failed temporary file.
    const temporary = file + '.' + crypto.randomUUID() + '.tmp';
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        getOrThrow(yield* goalIo(() => fs.writeFile(temporary, content, io)));
        yield* assertBound();
        assertAvailable?.();
        getOrThrow(yield* goalIo(() => fs.renameFile(temporary, file, io)));
      }).pipe(
        Effect.onError(() =>
          Effect.promise(async () => {
            getOrThrow(await fs.remove(temporary, { force: true }, io));
          }),
        ),
      ),
    );
    return goals;
  }, Effect.scoped);
  const effects: SavedGoalEffects = {
    list: () => Effect.flatMap(location(), ({ file }) => read(file)),
    add: (input, assertAvailable) =>
      mutate((goals) => {
        const goal = goalOf(input);
        if (goals.some((entry) => entry.name === goal.name)) throw new Error('Saved goal name already exists.');
        if (goals.length >= MAX_GOALS) throw new Error('At most 20 saved goals are allowed.');
        return [...goals, goal];
      }, assertAvailable),
    remove: (input, assertAvailable) =>
      mutate((goals) => {
        const name = nameOf(input.name);
        return goals.filter((goal) => goal.name !== name);
      }, assertAvailable),
  };
  return {
    [programs]: effects,
    list: () => runGoal(effects.list(), invocation),
    add: (input, guard) => runGoal(effects.add(input, guard), invocation),
    remove: (input, guard) => runGoal(effects.remove(input, guard), invocation),
  };
}
