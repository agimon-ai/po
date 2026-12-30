import {
  BackgroundProviderWorkItemSchema,
  PO_BACKGROUND_WORK_CHANGED_EVENT,
  PO_BACKGROUND_WORK_CONTRACT,
  type BackgroundWorkProvider,
  type BackgroundWorkProviderHandle,
  type PoBackgroundWorkService,
  type PoBackgroundWorkSnapshot,
} from '@agimon-ai/po-core/backgroundWork';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Layer } from 'effect';
import { Check } from 'typebox/value';

import { BackgroundWorkProvideError } from '../../dataTypes/sessionServiceErrors';

interface ProviderRegistration {
  readonly token: symbol;
  readonly generation: string;
  readonly provider: BackgroundWorkProvider;
}

/** Creates the generation-bound, pull-based coordinator shared by session extensions. */
export function createBackgroundWorkService(
  scope: Pick<PoServerScopeService, 'emit'>,
): PoBackgroundWorkService & { close(): void } {
  const registrations = new Map<string, ProviderRegistration>();
  const generation = `po-background-work:${crypto.randomUUID()}`;
  let closed = false;

  const changed = (
    provider: string,
    providerGeneration: string,
    kind: 'registered' | 'updated' | 'unregistered',
  ): void => {
    scope.emit(PO_BACKGROUND_WORK_CHANGED_EVENT, { provider, generation: providerGeneration, kind });
  };

  const service: PoBackgroundWorkService & { close(): void } = {
    generation,
    close() {
      closed = true;
      registrations.clear();
    },
    register(provider): BackgroundWorkProviderHandle {
      if (closed) throw new Error('Background work is closed.');
      if (!provider || typeof provider !== 'object' || typeof provider.listActiveWork !== 'function') {
        throw new TypeError('A background-work provider must expose listActiveWork().');
      }
      const name = provider.provider.trim();
      if (!name || name !== provider.provider) {
        throw new TypeError('A background-work provider requires a trimmed, non-empty name.');
      }
      const token = Symbol(name);
      const providerGeneration = `${name}:${crypto.randomUUID()}`;
      registrations.set(name, { token, generation: providerGeneration, provider });
      changed(name, providerGeneration, 'registered');
      let disposed = false;
      return Object.freeze({
        provider: name,
        generation: providerGeneration,
        update(): void {
          if (!disposed && registrations.get(name)?.token === token) {
            changed(name, providerGeneration, 'updated');
          }
        },
        dispose(): void {
          if (disposed) return;
          disposed = true;
          if (registrations.get(name)?.token !== token) return;
          registrations.delete(name);
          changed(name, providerGeneration, 'unregistered');
        },
      });
    },
    snapshot(sessionId?: string): PoBackgroundWorkSnapshot {
      const items: PoBackgroundWorkSnapshot['items'][number][] = [];
      const errors: PoBackgroundWorkSnapshot['errors'][number][] = [];
      for (const [provider, registration] of registrations) {
        try {
          const current = registration.provider.listActiveWork();
          if (!Array.isArray(current)) throw new TypeError('listActiveWork() must return an array.');
          for (const item of current) {
            if (!Check(BackgroundProviderWorkItemSchema, item)) {
              throw new TypeError('listActiveWork() returned an invalid item.');
            }
            if (sessionId === undefined || item.sessionId === sessionId) items.push({ provider, ...item });
          }
        } catch (error) {
          errors.push({ provider, message: error instanceof Error ? error.message : String(error) });
        }
      }
      return Object.freeze({ items: Object.freeze(items), errors: Object.freeze(errors) });
    },
  };
  return Object.freeze(service);
}

const ScopedBackgroundWork = defineServiceContract<PoBackgroundWorkService>()('po/session/background-work-runtime', {
  scope: 'session',
  description: 'Generation-scoped background work registration.',
});

export const mountBackgroundWorkService = (scope: Pick<PoServerScopeService, 'emit' | 'provide'>) =>
  Layer.build(
    Layer.effect(
      ScopedBackgroundWork,
      Effect.gen(function* () {
        const service = yield* Effect.acquireRelease(
          Effect.sync(() => createBackgroundWorkService(scope)),
          (value) => Effect.sync(() => value.close()),
        );
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => scope.provide(PO_BACKGROUND_WORK_CONTRACT, service),
            catch: (cause) => new BackgroundWorkProvideError({ cause }),
          }),
          (release) => Effect.promise(async () => release()),
        );
        return service;
      }),
    ),
  ).pipe(Effect.asVoid);

/** Binds one coordinator at the session scope until the calling generation releases it. */
export async function provideBackgroundWorkService(
  scope: Pick<PoServerScopeService, 'emit' | 'provide'>,
): Promise<() => Promise<void>> {
  const service = createBackgroundWorkService(scope);
  const release = await scope.provide(PO_BACKGROUND_WORK_CONTRACT, service);
  return async () => {
    try {
      await release();
    } finally {
      service.close();
    }
  };
}
