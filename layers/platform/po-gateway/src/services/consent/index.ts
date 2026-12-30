import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, type Path, Semaphore } from 'effect';

import { asGatewayError } from '../../dataTypes/gatewayErrors';
import { invoke, type Invocation } from '../gatewayIO';

/** Per-host consent. A failed disable stays suspended until a later explicit enable. */
export const createGatewayConsent = Effect.fnUntraced(function* (options: {
  invocation: Invocation;
  fs: FileSystem;
  path: Pick<Path.Path, 'dirname'>;
  file: string;
  onDisable: (provider: string) => void;
}) {
  const text = yield* Effect.promise(() => readTextIfExists(options.fs, options.file, BACKGROUND_CONTEXT));
  const saved: unknown = text === undefined ? [] : JSON.parse(text);
  if (!Array.isArray(saved) || !saved.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 512))
    throw new Error('Invalid model sharing consent. Sharing has not started.');
  const persisted = new Set<string>(saved);
  const active = new Set(persisted);
  const revisions = new Map<string, number>();
  const writes = yield* Semaphore.make(1);
  return {
    shared: (id: string) => active.has(id),
    async set(id: string, shared: boolean): Promise<void> {
      const revision = (revisions.get(id) ?? 0) + 1;
      revisions.set(id, revision);
      if (!shared) {
        active.delete(id);
        options.onDisable(id);
      }
      const write = Effect.gen(function* () {
        const next = new Set(persisted);
        if (shared) next.add(id);
        else next.delete(id);
        yield* Effect.tryPromise({
          try: () =>
            writeFileAtomic(
              options.fs,
              options.file,
              JSON.stringify([...next].sort()),
              BACKGROUND_CONTEXT,
              options.path,
            ),
          catch: (error) => asGatewayError(error),
        });
        persisted.clear();
        for (const provider of next) persisted.add(provider);
        if (shared && revisions.get(id) === revision) active.add(id);
      });
      await invoke(options.invocation, Effect.uninterruptible(writes.withPermit(write)));
    },
    drain: () => invoke(options.invocation, writes.withPermit(Effect.void)),
  };
});
