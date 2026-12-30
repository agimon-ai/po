import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoHostContributionActivation,
} from '@agimon-ai/po-core/serverPlugin';
import { type ScopedPoDbNamespace, usePoDb } from '@agimon-ai/po-db';
import {
  PO_ENVIRONMENT_MCP_ADMIN_CONTRACT,
  PO_VAULT_BROKER_CONTRACT,
  PO_VAULT_ENVIRONMENTS_CONTRACT,
  type VaultBroker,
} from '@agimon-ai/po-vault';
import { Effect, Exit, Logger } from 'effect';

import { bindCapabilities, createEnvironmentService } from '../../../services/environmentService';
import { createEnvironmentSettingsApi } from '../../../services/environmentSettingsApi';
import {
  createEnvironmentStore,
  prepareEnvironment,
  removeEnvironmentSession,
} from '../../../services/environmentStore';
import { PO_ENVIRONMENT_CATALOG_CONTRACT } from '../../../types/environmentContract';

export const SOURCE = '@agimon-ai/po-environment';

/**
 * The elected copy publishes only while its host database is available: each po/db binding provides its own catalog
 * and withdraws it before the next. An unavailable po/db is reported instead of waited on.
 */
async function activateHost(
  activation: PoHostContributionActivation,
  mountApi: boolean,
  invocation: typeof PoInvocation.Service,
) {
  const { scope, host, signal } = activation;
  if (mountApi)
    host.registerApi(
      createEnvironmentSettingsApi(
        () => {
          const catalog = scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT) as
            | { ownerStore?: () => ReturnType<typeof createEnvironmentStore> }
            | undefined;
          return catalog?.ownerStore?.();
        },
        invocation,
        signal,
      ),
    );
  async function report(operation: 'bind' | 'withdraw', active: AbortSignal): Promise<void> {
    if (active.aborted) return;
    const diagnostic = Effect.logWarning('environment.database.binding_failed').pipe(
      Effect.annotateLogs({ operation }),
      Effect.updateService(
        Logger.CurrentLoggers,
        (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
      ),
      Effect.withSpan('environment.database.diagnostic', { attributes: { operation } }),
    );
    // Keep provider failures and diagnostic causes out of the person-facing notice.
    let recorded: boolean;
    try {
      recorded = Exit.isSuccess(await invocation.runExit(diagnostic, { signal: active }));
    } catch {
      recorded = false;
    }
    if (active.aborted) return;
    const message =
      operation === 'bind'
        ? 'Environments could not be made available. Check the Po database and try again.'
        : 'The old environment provider could not be withdrawn. Restart Po before changing environments.';
    try {
      host.context.onNotice(recorded ? message : `${message} Po could not record the diagnostic.`);
    } catch {
      // The host may be closing. Notice delivery must not reject the detached observer.
      return;
    }
  }
  // The current binding's withdrawal; disposal waits for it and fails if it failed.
  let released: Promise<boolean> = Promise.resolve(true);
  const stop = usePoDb(scope, {
    onSessionRemoved: removeEnvironmentSession,
    // An unavailable po/db, a failed migration and a refused binding all read the same to the person.
    onUnavailable: () => void report('bind', signal),
    onBind: async (db) => {
      await prepareEnvironment(db);
      let settle!: (error?: unknown) => void;
      released = new Promise<boolean>((resolve) => {
        settle = (error) => resolve(error === undefined);
      });
      try {
        return await bindCatalog(db, settle);
      } catch (error) {
        settle();
        throw error;
      }
    },
  });
  async function bindCatalog(db: ScopedPoDbNamespace, settle: (error?: unknown) => void) {
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, lifetime.signal]);
    if (active.aborted) return settle();
    const catalog = createEnvironmentStore({
      onListenerFailure: () =>
        host.context.onNotice('Environment updates paused. Reload to check the current selection.'),
      db: () => (active.aborted ? undefined : db),
      verifyUnused: async (tx, id) => (await scope.resolve(PO_VAULT_BROKER_CONTRACT)?.verifyUnused(tx, id)) === true,
    });
    const service = { ...createEnvironmentService(catalog), ownerStore: () => catalog };
    const releaseCatalog = await activation.provide(PO_ENVIRONMENT_CATALOG_CONTRACT, service);
    const releaseTargets = await activation
      .provide(PO_VAULT_ENVIRONMENTS_CONTRACT, {
        async listEnvironments(signal?: AbortSignal) {
          const combined = signal ? AbortSignal.any([active, signal]) : active;
          combined.throwIfAborted();
          const { profiles } = await catalog.snapshot(combined);
          combined.throwIfAborted();
          return profiles.map(({ id, key, label }) => ({ id, key, label }));
        },
        async current(sessionId?: string, signal?: AbortSignal) {
          const combined = signal ? AbortSignal.any([active, signal]) : active;
          combined.throwIfAborted();
          if (sessionId !== undefined) {
            const { profile, generation } = await catalog.resolve(sessionId, combined);
            combined.throwIfAborted();
            return { profile, generation };
          }
          const snapshot = await catalog.snapshot(combined);
          combined.throwIfAborted();
          return { profile: snapshot.default, generation: snapshot.revision };
        },
        subscribe(listener: () => void) {
          active.throwIfAborted();
          return catalog.subscribe(() => {
            if (!active.aborted) listener();
          });
        },
        async validate(id: string) {
          active.throwIfAborted();
          const snapshot = await catalog.snapshot();
          active.throwIfAborted();
          if (!snapshot.profiles.some((profile) => profile.id === id)) throw new Error('Environment unavailable.');
        },
      })
      .catch(async (error: unknown) => {
        await releaseCatalog();
        throw error;
      });
    const withdraw = async () => {
      try {
        await releaseTargets();
      } finally {
        await releaseCatalog();
      }
    };
    if (active.aborted) {
      await withdraw();
      return settle();
    }
    return async () => {
      lifetime.abort();
      try {
        if (!signal.aborted) await withdraw();
        settle();
      } catch (error) {
        settle(error ?? new Error('withdraw failed'));
        void report('withdraw', signal);
      }
    };
  }
  const disconnect = bindCapabilities<VaultBroker>(
    (attach) => scope.follow(PO_VAULT_BROKER_CONTRACT, attach),
    async (broker, lifetime, own) => {
      const admin = broker.session(
        async () => ({ profile: { id: 'default' }, generation: 1 }),
        () => {
          lifetime.throwIfAborted();
          signal.throwIfAborted();
        },
      );
      own(
        await activation.provide(PO_ENVIRONMENT_MCP_ADMIN_CONTRACT, {
          ...admin.mcp,
          async forTarget(id: string) {
            const catalog = scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT);
            if (!catalog) throw new Error('Environment unavailable.');
            const check = () => {
              lifetime.throwIfAborted();
              signal.throwIfAborted();
              if (scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT) !== catalog) throw new Error('Environment changed.');
            };
            const select = async () => {
              check();
              const state = await catalog.snapshot();
              check();
              if (!state.profiles.some((profile) => profile.id === id)) throw new Error('Environment unavailable.');
              return { profile: { id }, generation: state.revision };
            };
            await select();
            return broker.session(select, check).mcp;
          },
        }),
      );
    },
    () => host.context.onNotice('Workspace sign-ins are unavailable. Check Vault.'),
  );
  return async function dispose() {
    stop();
    const [disconnected, withdrawn] = await Promise.all([
      disconnect().then(
        () => true,
        () => false,
      ),
      released,
    ]);
    if (!disconnected || !withdrawn) {
      throw new Error('The environment provider could not be withdrawn.');
    }
  };
}

export const offerEnvironmentHost = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  if (host.scope === 'session') return;
  const invocation = yield* PoInvocation;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const stop = scope.follow(PO_HOST_SERVICES_CONTRACT, (contributions) =>
    contributions.register(
      host,
      {
        packageName: SOURCE,
        activate: (activation) => activateHost(activation, host.scope !== 'host', invocation),
      },
      {
        owner: scope.owner,
        contracts: [PO_ENVIRONMENT_CATALOG_CONTRACT, PO_ENVIRONMENT_MCP_ADMIN_CONTRACT, PO_VAULT_ENVIRONMENTS_CONTRACT],
      },
    ),
  );
  yield* Effect.addFinalizer(() => Effect.sync(stop));
});
