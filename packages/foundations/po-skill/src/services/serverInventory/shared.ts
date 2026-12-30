import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Exit, Fiber, Scope } from 'effect';

import { SkillDiscoveryError } from '../../dataTypes/skillDiscoveryErrors';
import type { ServerSkillInventory } from '../../types/skills';

type Scan = Effect.Effect<ServerSkillInventory, SkillDiscoveryError>;
interface Entry {
  readonly result: Scan;
  waiters: number;
  readonly workerThreads?: Set<PoWorkerThreadsService>;
  readonly close?: Effect.Effect<void>;
}

// Hosted sessions may share paths but never files across filesystem identities.
const discoveries = new WeakMap<FileSystem, Map<string, Entry>>();

export const inventoryDiscovery = Effect.fnUntraced(function* (
  fs: FileSystem,
  key: readonly unknown[],
  window: number,
  eligible: boolean,
  refresh: boolean,
  signal: AbortSignal | undefined,
  discover: (signal: AbortSignal, workerThreads?: PoWorkerThreadsService) => Scan,
  workerThreads?: PoWorkerThreadsService,
) {
  const id = JSON.stringify(key);
  // An edit can affect multiple cwd and skill-directory selections in this tenant.
  if (refresh) discoveries.delete(fs);
  if (!eligible || refresh) return yield* discover(signal ?? new AbortController().signal, workerThreads);
  let shared = discoveries.get(fs);
  if (!shared) discoveries.set(fs, (shared = new Map()));
  for (const existing of shared.keys()) if (!existing.endsWith(`,${window}]`)) shared.delete(existing);
  // A shared scan belongs to its waiters, not to the session that happened to start it.
  return yield* Effect.acquireUseRelease(
    Effect.gen(function* () {
      const previous = shared.get(id);
      if (previous) {
        previous.waiters++;
        if (workerThreads) previous.workerThreads?.add(workerThreads);
        return previous;
      }
      const scope = yield* Scope.make();
      const controller = new AbortController();
      const activeWorkers = new Set<PoWorkerThreadsService>();
      if (workerThreads) activeWorkers.add(workerThreads);
      const sharedWorkerThreads: PoWorkerThreadsService | undefined = workerThreads
        ? {
            start(options) {
              const current = activeWorkers.values().next().value;
              return current
                ? current.start(options)
                : Effect.fail(
                    new SkillDiscoveryError({ message: 'WorkerThreads host service is required', cause: undefined }),
                  );
            },
            loadSkills(options) {
              for (const current of activeWorkers) {
                if (!current.loadSkills) continue;
                try {
                  return current.loadSkills(options);
                } catch (error) {
                  if ((error as { _tag?: string } | null)?._tag === 'HostGrantExpired') {
                    activeWorkers.delete(current);
                    continue;
                  }
                  throw error;
                }
              }
              return Promise.reject(new Error('WorkerThreads host service is required for off-thread skill discovery'));
            },
          }
        : undefined;
      const fiber = yield* Effect.forkIn(discover(controller.signal, sharedWorkerThreads), scope);
      const entry: Entry = {
        waiters: 1,
        result: Fiber.join(fiber),
        workerThreads: activeWorkers,
        close: Scope.close(scope, Exit.void),
      };
      shared.set(id, entry);
      fiber.addObserver((exit) => {
        if (Exit.isSuccess(exit)) {
          // A refresh can replace this key while its old waiters finish.
          if (shared.get(id) === entry) shared.set(id, { result: Effect.succeed(exit.value), waiters: 0 });
        } else {
          controller.abort();
          if (shared.get(id) === entry) shared.delete(id);
        }
      });
      return entry;
    }),
    (entry) => entry.result,
    (entry) => {
      if (workerThreads) entry.workerThreads?.delete(workerThreads);
      if (--entry.waiters !== 0 || !entry.close) return Effect.void;
      // Do not admit a new waiter while the abandoned fiber is being interrupted.
      if (shared.get(id) === entry) shared.delete(id);
      return entry.close;
    },
  );
});
