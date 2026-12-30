import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, getOrThrow, type FileError } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { Cause, Context, Effect, Exit, Path, References } from 'effect';

import { DIRECTORY_MODE, FILE_MODE, PROMPTS_DIR, TEMPLATE_SUFFIX } from '../../constants/promptStore';
import { PromptStoreIoError } from '../../dataTypes/promptErrors';
import type { SavedPrompt, SavedPromptStore } from '../../types/prompt';
import { buildPromptDocument, parsePromptDocument } from '../savedPromptDocument';
import type { FileSystemPromptStoreOptions } from './type';

/**
 * Saved prompts as Pi prompt templates, on whatever filesystem the host admitted.
 *
 * DESIGN PATTERNS:
 * - The only implementation of the store port that the server graph imports. It
 *   reaches files through an injected `FileSystem`, never `node:fs`, so the same
 *   code runs on Node and in a Worker. The Node entry wraps it in
 *   src/services/promptStore.
 * - The environment and the home directory are arguments with no default: this
 *   module never reads the process.
 * - Private modes go through `fs.setMode`, which applies them on POSIX hosts
 *   and is omitted on hosts without owner permission bits.
 *
 * AVOID:
 * - Turning a read fault into an empty library. Only a missing directory or
 *   template is absent; anything else is reported.
 */

/** A name holds no readable template when the open fails in one of these ways. */
const ABSENT: ReadonlySet<FileError['code']> = new Set(['not_found', 'is_directory', 'invalid']);

/** `<agentDir>/prompts`, honouring the override Pi itself reads. */
export function promptsDirectory(
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  path: Pick<Path.Path, 'join' | 'resolve'>,
): string {
  return path.join(piAgentDirectory(environment, homeDirectory, path), PROMPTS_DIR);
}

export function createFileSystemSavedPromptStore(
  { fs, directory, path }: FileSystemPromptStoreOptions,
  invocation: PoInvocation['Service'] = {
    runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')),
  },
): SavedPromptStore {
  const filePath = (name: string): string => path.join(directory, `${name}${TEMPLATE_SUFFIX}`);
  const cache = new Map<string, { readonly mtimeMs: number; readonly size: number; readonly prompt: SavedPrompt }>();

  const run = async <A, E>(program: Effect.Effect<A, E>): Promise<A> => {
    const exit = await invocation.runExit(program);
    if (Exit.isSuccess(exit)) return exit.value;
    const error = Cause.squash(exit.cause);
    if (error instanceof PromptStoreIoError) {
      throw error.cause instanceof Error ? error.cause : new Error(String(error.cause), { cause: error.cause });
    }
    throw error instanceof Error ? error : new Error('Prompt operation failed.', { cause: error });
  };
  const io = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({
      try: operation,
      catch: (cause) => new PromptStoreIoError({ cause }),
    });
  // A later listing or mutation owns the cache, even if an earlier read finishes last.
  let revision = 0;
  const invalidate = (name: string) => {
    revision++;
    cache.delete(name + TEMPLATE_SUFFIX);
  };
  const list = Effect.gen(function* () {
    const current = ++revision;
    const listing = yield* io(() => fs.listDir(directory, BACKGROUND_CONTEXT));
    if (!listing.ok) {
      if (listing.error.code !== 'not_found') return yield* Effect.fail(listing.error);
      if (current === revision) cache.clear();
      return [];
    }
    const entries = listing.value
      .filter((entry) => entry.name.endsWith(TEMPLATE_SUFFIX))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const seen = new Set<string>();
    const prompts: SavedPrompt[] = [];
    const misses: number[] = [];
    for (const [index, entry] of entries.entries()) {
      seen.add(entry.name);
      const cached = cache.get(entry.name);
      if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) prompts[index] = cached.prompt;
      else misses.push(index);
    }
    if (current === revision) for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
    if (misses.length === 0) return prompts;
    yield* Effect.forEach(
      misses,
      Effect.fnUntraced(function* (index: number) {
        const entry = entries[index]!;
        const read = yield* io(() => fs.readTextFile(path.join(directory, entry.name), BACKGROUND_CONTEXT));
        if (!read.ok) {
          if (read.error.code !== 'not_found' && read.error.code !== 'is_directory')
            return yield* Effect.fail(read.error);
          if (current === revision) cache.delete(entry.name);
          return;
        }
        const prompt = parsePromptDocument(entry.name.slice(0, -TEMPLATE_SUFFIX.length), read.value);
        if (current === revision && entry.mtimeMs !== undefined && entry.size !== undefined)
          cache.set(entry.name, { mtimeMs: entry.mtimeMs, size: entry.size, prompt });
        prompts[index] = prompt;
      }),
      { concurrency: 8, discard: true },
    );
    return prompts.filter(Boolean);
  });
  return {
    list: () => run(list),
    has: (name) =>
      run(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const opened = yield* io(() => fs.openBinaryReader(filePath(name), {}, BACKGROUND_CONTEXT));
            if (!opened.ok) return ABSENT.has(opened.error.code) ? false : yield* Effect.fail(opened.error);
            yield* io(() => opened.value.close(BACKGROUND_CONTEXT));
            return true;
          }),
        ),
      ),
    save: (prompt) =>
      run(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const setMode = fs.setMode?.bind(fs);
            if (!getOrThrow(yield* io(() => fs.exists(directory, BACKGROUND_CONTEXT)))) {
              getOrThrow(yield* io(() => fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT)));
              if (setMode !== undefined) {
                getOrThrow(yield* io(() => setMode(directory, DIRECTORY_MODE, BACKGROUND_CONTEXT)));
              }
            }
            const target = filePath(prompt.name);
            const temporary = target + '.tmp';
            yield* Effect.gen(function* () {
              // Establish private permissions before writing any prompt content.
              getOrThrow(yield* io(() => fs.writeFile(temporary, '', BACKGROUND_CONTEXT)));
              if (setMode !== undefined) {
                getOrThrow(yield* io(() => setMode(temporary, FILE_MODE, BACKGROUND_CONTEXT)));
              }
              getOrThrow(yield* io(() => fs.writeFile(temporary, buildPromptDocument(prompt), BACKGROUND_CONTEXT)));
              getOrThrow(yield* io(() => fs.renameFile(temporary, target, BACKGROUND_CONTEXT)));
            }).pipe(
              Effect.onError(() => Effect.promise(() => fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT))),
            );
            invalidate(prompt.name);
            return { name: prompt.name, path: target };
          }),
        ),
      ),
    remove: (name) =>
      run(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const removed = yield* io(() => fs.remove(filePath(name), {}, BACKGROUND_CONTEXT));
            invalidate(name);
            if (!removed.ok && removed.error.code === 'not_found') return false;
            getOrThrow(removed);
            return true;
          }),
        ),
      ),
  };
}

/**
 * The store for one mounted package, built from what its host admitted: the
 * `po/fs` filesystem (read by the caller), the environment and the home directory.
 *
 * It opens on first use, so a host that lacks one of them still mounts the
 * package and reports the missing capability where it is needed. An absent
 * environment or home is refused rather than replaced by the process's own,
 * which would send the prompts to a directory the host never chose.
 */
export function hostPromptStore(
  host: Pick<PoServerHostService, 'context'>,
  fs: () => FileSystemPromptStoreOptions['fs'],
  path: Path.Path,
  invocation?: PoInvocation['Service'],
): SavedPromptStore {
  let cached: { fs: FileSystemPromptStoreOptions['fs']; store: SavedPromptStore } | undefined;
  const open = (): SavedPromptStore => {
    const { environment, homeDirectory } = host.context;
    if (environment === undefined || homeDirectory === undefined)
      throw new Error('Saved prompts need the host-admitted environment and home directory.');
    const current = fs();
    if (cached?.fs === current) return cached.store;
    const store = createFileSystemSavedPromptStore(
      {
        fs: current,
        path,
        directory: promptsDirectory(environment, homeDirectory, path),
      },
      invocation,
    );
    cached = { fs: current, store };
    return store;
  };

  return {
    list: async () => open().list(),
    has: async (name) => open().has(name),
    save: async (prompt) => open().save(prompt),
    remove: async (name) => open().remove(name),
  };
}

/**
 * The store a routed file builds from its level's implicit grants. `po/fs` is resolved when the
 * store first opens, so a scope that binds no filesystem still mounts and reports it on use.
 */
export const scopedPromptStore = Effect.gen(function* () {
  const invocation = yield* PoInvocation;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  return hostPromptStore(
    host,
    () => {
      const fs = scope.resolve(PO_FS_CONTRACT);
      if (fs === undefined) throw new Error("The 'po/fs' service is unavailable.");
      return fs;
    },
    yield* Path.Path,
    invocation,
  );
});
