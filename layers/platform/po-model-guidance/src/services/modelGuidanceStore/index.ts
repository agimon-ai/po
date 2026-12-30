import { poConfigCandidates, readPoConfigSourcesAsync } from '@agimon-ai/po-config/layeredConfig';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cache, Deferred, Effect, Exit, Path, Ref } from 'effect';

import { DEFAULT_GUIDANCE } from '../../constants/modelGuidance';
import { GuidanceParseError } from '../../dataTypes/guidanceErrors';
import type { ModelGuidanceDocument, ModelGuidanceMap } from '../../types/modelGuidance';
import { DEFAULT_MODEL_GUIDANCE_PRESET, MAX_GUIDANCE_LENGTH, mergeModelGuidance } from '../modelGuidance';
import type { ModelGuidanceTrust } from './type';

export const GUIDANCE_FILE = 'model-guidance.yaml';

interface Input {
  repositoryRoot: string | undefined;
  homeDirectory: string | undefined;
  environment: Readonly<{ PO_HOME?: string }>;
  warn: (body: string) => void | Promise<void>;
  signal?: AbortSignal;
}

interface Revision {
  files: Array<{ path: string; text: string | undefined; result: Awaited<ReturnType<FileSystem['readTextFile']>> }>;
  parse: Effect.Effect<ModelGuidanceMap, GuidanceParseError>;
}

interface Batch {
  done: Deferred.Deferred<ModelGuidanceMap>;
  pending?: Input;
}

function approvedRevision(trust: ModelGuidanceTrust | undefined, root: string) {
  const decision = trust?.resolve(root);
  const approved = decision?.approved;
  if (
    approved?.identity.trim() &&
    approved.revision.trim() &&
    approved.identity === decision?.current.identity &&
    approved.revision === decision.current.revision
  ) {
    return JSON.stringify([approved.identity, approved.revision]);
  }
  return undefined;
}

// Bound work before the shared YAML parser, including flow nesting and alias expansion.
function checkYaml(text: string) {
  if (
    text.length > 32768 ||
    new TextEncoder().encode(text).length > 32768 ||
    text.split(/\r\n?|\n/).length > 256 ||
    (text.match(/[[{]/g)?.length ?? 0) > 32 ||
    /(?:^|[\s[{,:-])[&*!]\S/m.test(text) ||
    (text.match(/:/g)?.length ?? 0) > 256
  ) {
    throw new Error('Unsupported guidance YAML');
  }
}

/** One owner per mounted session. Before-agent-start is the safe prompt replacement boundary. */
export function loadModelGuidance(fs: FileSystem | undefined, trust?: ModelGuidanceTrust) {
  return Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const configPath = yield* Path.Path;
    const cache = yield* Cache.makeWith((revision: Revision) => revision.parse, {
      capacity: 1,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? 'Infinity' : 0),
    });
    const active = yield* Ref.make<Batch | undefined>(undefined);
    // Only the batch leader parses, in owner then repository order. Never log paths or parser errors.
    let source = 'configuration';
    let previous: Revision | undefined;

    const refresh = Effect.fn('modelGuidance.refresh')(function* (input: Input) {
      const { repositoryRoot, homeDirectory, environment, signal } = input;
      if (!fs || !repositoryRoot || !homeDirectory || signal?.aborted) return DEFAULT_GUIDANCE;
      const trusted = approvedRevision(trust, repositoryRoot);
      const candidates = poConfigCandidates(GUIDANCE_FILE, repositoryRoot, homeDirectory, environment, configPath);
      if (!trusted && candidates[0].filePath === candidates[1]?.filePath) return DEFAULT_GUIDANCE;
      const provenance = (path: string) => (path === candidates[0].filePath ? 'owner' : 'repository');
      const files = yield* Effect.forEach(
        trusted ? candidates : candidates.slice(0, 1),
        ({ filePath: path }) =>
          Effect.gen(function* () {
            const result = yield* Effect.tryPromise({
              try: (interrupt) =>
                fs.readTextFile(
                  path,
                  withAbortSignal(signal ? AbortSignal.any([signal, interrupt]) : interrupt, BACKGROUND_CONTEXT),
                ),
              catch: () => ({ _tag: 'GuidanceReadFailed' as const }),
            });
            if (!result.ok && result.error.code !== 'not_found') return yield* Effect.fail(result.error);
            return { path, text: result.ok ? result.value : undefined, result };
          }),
        { concurrency: 2 },
      );
      if ((yield* Ref.get(active))?.pending || signal?.aborted) return DEFAULT_GUIDANCE;
      const prior = previous?.files;
      if (
        !previous ||
        prior?.length !== files.length ||
        files.some(({ path, text }, i) => path !== prior[i].path || text !== prior[i].text)
      ) {
        for (const file of files) {
          source = provenance(file.path);
          if (file.text) checkYaml(file.text);
        }
        // Replay the compared bytes through the standard layered YAML reader.
        const snapshot = {
          ...fs,
          async readTextFile(path: string) {
            const file = files.find((file) => file.path === path);
            if (!file) return { ok: true as const, value: '' };
            source = provenance(path);

            return file.result;
          },
        };
        const parse = Effect.tryPromise({
          try: () =>
            readPoConfigSourcesAsync<ModelGuidanceDocument>(
              snapshot,
              GUIDANCE_FILE,
              repositoryRoot,
              BACKGROUND_CONTEXT,
              homeDirectory,
              environment,
              configPath,
            ),
          catch: () => new GuidanceParseError(),
        }).pipe(
          Effect.map((sources) => {
            for (const { document, filePath } of sources) {
              const entries = document.modelGuidance;
              if (
                !entries ||
                typeof entries !== 'object' ||
                Array.isArray(entries) ||
                Object.values(entries).some((value) => typeof value === 'string' && value.length > MAX_GUIDANCE_LENGTH)
              ) {
                source = provenance(filePath);
                throw new Error('Invalid guidance document');
              }
            }
            return Object.freeze(
              mergeModelGuidance([DEFAULT_MODEL_GUIDANCE_PRESET, ...sources.map((source) => source.document)]),
            );
          }),
        );
        previous = { files, parse };
      }
      const result = yield* Cache.get(cache, previous);
      if (trusted && approvedRevision(trust, repositoryRoot) !== trusted) return DEFAULT_GUIDANCE;
      return signal?.aborted ? DEFAULT_GUIDANCE : result;
    });

    const load = Effect.fn('modelGuidance.load')(function* (input: Input, done: Deferred.Deferred<ModelGuidanceMap>) {
      if (input.signal?.aborted) return DEFAULT_GUIDANCE;

      const batch = yield* Ref.modify(active, (current) => [
        current,
        current ? { ...current, pending: input } : { done },
      ]);
      if (batch) return yield* Deferred.await(batch.done);

      // Only the leader refreshes. Atomically take the newest turn or close admission.
      let next: Input | undefined = input;
      let result: ModelGuidanceMap = DEFAULT_GUIDANCE;
      while (next) {
        const turn: Input = next;
        source = 'configuration';
        const exit = yield* Effect.exit(refresh(turn));
        result = Exit.isSuccess(exit) ? exit.value : DEFAULT_GUIDANCE;
        if (Exit.isFailure(exit) && !turn.signal?.aborted && !(yield* Ref.get(active))?.pending) {
          yield* Effect.tryPromise({
            try: async () => turn.warn(`Could not read ${source} ${GUIDANCE_FILE}. Using built-in guidance.`),
            catch: () => new GuidanceParseError(),
          }).pipe(Effect.catch(() => Effect.logWarning('Could not deliver the model guidance fallback notice.')));
        }
        next = yield* Ref.modify(active, (current) => [current?.pending, current?.pending ? { done } : undefined]);
      }
      yield* Deferred.succeed(done, result);
      return result;
    });
    return async (input: Input): Promise<ModelGuidanceMap> => {
      const exit = await invocation.runExit(
        Effect.flatMap(Deferred.make<ModelGuidanceMap>(), (done) =>
          load(input, done).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                // An interrupted generation must not strand waiters or clear a newer batch.
                yield* Ref.update(active, (current) => (current?.done === done ? undefined : current));
                yield* Deferred.succeed(done, DEFAULT_GUIDANCE);
              }),
            ),
          ),
        ),
      );
      return Exit.isSuccess(exit) ? exit.value : DEFAULT_GUIDANCE;
    };
  });
}
