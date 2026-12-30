import type { PoServerResourceKey, PoServerResources } from '@agimon-ai/po-core/serverPlugin';

interface Shared {
  readonly value: Promise<unknown>;
  holders: number;
  closing?: Promise<void>;
  readonly dispose: ((value: unknown) => void | Promise<void>) | undefined;
}

/** One held share of a pooled value; releasing it twice is a no-op. */
export interface RunnerResourceLease<T> {
  readonly value: T;
  release(): Promise<void>;
}

/**
 * Values every session of one build in a hub shares (the runner host, the lifeline observer), reference
 * counted: the last session to release a value disposes it.
 */
export interface RunnerResourcePool {
  lease<T>(
    key: PoServerResourceKey,
    create: () => T | Promise<T>,
    dispose?: (value: T) => void | Promise<void>,
  ): Promise<RunnerResourceLease<T>>;
}

const nameOf = (key: PoServerResourceKey): string => JSON.stringify(typeof key === 'string' ? [key] : key);

export function createRunnerResourcePool(): RunnerResourcePool {
  const values = new Map<string, Shared>();
  return {
    async lease<T>(
      key: PoServerResourceKey,
      create: () => T | Promise<T>,
      dispose?: (value: T) => void | Promise<void>,
    ): Promise<RunnerResourceLease<T>> {
      const name = nameOf(key);
      let shared = values.get(name);
      if (shared?.closing) {
        await shared.closing.catch(() => undefined);
        return this.lease(key, create, dispose);
      }
      if (shared === undefined) {
        const created: Shared = {
          value: Promise.resolve().then(create),
          holders: 0,
          dispose: dispose === undefined ? undefined : (value) => dispose(value as T),
        };
        values.set(name, created);
        // A value that could not be created is not kept, so the next lease creates it again.
        created.value.catch(() => {
          if (values.get(name) === created) values.delete(name);
        });
        shared = created;
      }
      const held = shared;
      held.holders += 1;
      let value: T;
      try {
        value = (await held.value) as T;
      } catch (error) {
        held.holders -= 1;
        throw error instanceof Error ? error : new Error('Runner resource could not be acquired.', { cause: error });
      }
      let released = false;
      return {
        value,
        release: async () => {
          if (released) return;
          released = true;
          held.holders -= 1;
          if (held.holders > 0 || values.get(name) !== held) return;
          held.closing = Promise.resolve()
            .then(() => held.dispose?.(value))
            .finally(() => {
              if (values.get(name) === held) values.delete(name);
            });
          await held.closing;
        },
      };
    },
  };
}

/**
 * One session's view of the pool as `PoServerResources`: every value it acquires is released, in reverse
 * order, when `release` runs (the session's cleanup).
 */
export function sessionResources(pool: RunnerResourcePool): {
  readonly resources: PoServerResources;
  release(): Promise<void>;
} {
  const leases: RunnerResourceLease<unknown>[] = [];
  const closedMessage = 'Runner session resources are closed.';
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  return {
    resources: {
      acquire(key, create, dispose) {
        if (closed) return Promise.reject(new Error(closedMessage));
        const acquiring = (async () => {
          const lease = await pool.lease(
            key,
            () => {
              if (closed) throw new Error(closedMessage);
              return create();
            },
            dispose,
          );
          leases.push(lease);
          if (closed) throw new Error(closedMessage);
          return lease.value;
        })();
        pending.add(acquiring);
        void acquiring.finally(() => pending.delete(acquiring)).catch(() => undefined);
        return acquiring;
      },
    },
    release() {
      closed = true;
      closing ??= (async () => {
        await Promise.allSettled(pending);
        const failures: unknown[] = [];
        for (const lease of leases.splice(0).reverse()) {
          try {
            await lease.release();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length === 1) {
          const [failure] = failures;
          throw failure instanceof Error ? failure : new Error('Runner resource did not release.', { cause: failure });
        }
        if (failures.length > 1) throw new AggregateError(failures, 'Runner shared resources did not release.');
      })();
      return closing;
    },
  };
}
