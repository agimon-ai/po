import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { PoHostCryptoService } from '@agimon-ai/po-core/sessionProtocol';

import { VaultError } from '../../dataTypes/VaultError';
import {
  PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT,
  PO_PLUGIN_VAULT_CONTRACT,
  PO_SESSION_PLUGIN_VAULT_CONTRACT,
  PO_WORKSPACE_PLUGIN_VAULT_CONTRACT,
  PO_VAULT_ENVIRONMENTS_CONTRACT,
} from '../../schemas/contracts';
import { vaultChain } from '../vaultChain';
import { createLayeredPluginVault, type PluginChain } from './layeredPluginVault';
import type {
  PluginStorage,
  PluginEnvironmentVault,
  PluginVault,
  VaultEnvironments,
  VaultBroker,
  VaultEnvironmentSelection,
} from './type';

type Own = (dispose: () => void) => void;
type Context = { level: string; sessionId?: string; workspaceId?: string };
export function pluginNamespace(packageName: string, mode: 'pg' | 'pe', hostCrypto: PoHostCryptoService) {
  if (!hostCrypto.sha256Sync) throw new Error('Plugin vaults require synchronous SHA-256.');
  const slug = packageName
    .slice(packageName.lastIndexOf('/') + 1)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-/u, '')
    .slice(0, 27)
    .replace(/-$/u, '');
  const hash = hostCrypto.sha256Sync(new TextEncoder().encode(packageName));
  const digest = Array.from(hash.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [mode, slug, digest].filter(Boolean).join('.');
}

function projection(
  broker: VaultBroker,
  lifetime: AbortSignal,
  caller: string,
  active: () => boolean,
  own: Own,
  hostCrypto: PoHostCryptoService,
  environments?: VaultEnvironments,
  sessionId?: string,
) {
  const namespace = pluginNamespace(caller, environments ? 'pe' : 'pg', hostCrypto);
  const callerLife = new AbortController();
  own(() => callerLife.abort());
  const live = AbortSignal.any([lifetime, callerLife.signal]);
  function check(signal: AbortSignal) {
    if (signal.aborted || !active()) throw new VaultError({ code: 'revoked' });
  }
  async function validateTarget(id: string, signal: AbortSignal) {
    check(signal);
    if (!environments || typeof id !== 'string' || !id) throw new VaultError({ code: 'denied' });
    await environments.validate(id);
    check(signal);
  }
  function bind(pinnedId?: string) {
    async function run<T>(
      operation: (storage: PluginStorage, selection?: VaultEnvironmentSelection) => Promise<T>,
      recordKey?: string,
      requested?: AbortSignal,
    ) {
      const pending = new AbortController();
      const signal = AbortSignal.any(requested ? [live, pending.signal, requested] : [live, pending.signal]);
      check(signal);
      const selected = pinnedId === undefined ? await environments?.current(sessionId, signal) : undefined;
      check(signal);
      const targetId = pinnedId ?? selected?.profile.id ?? 'default';
      const generation = selected?.generation;
      async function recheck() {
        check(signal);
        if (!environments) return;
        if (pinnedId !== undefined) return validateTarget(pinnedId, signal);
        const latest = await environments.current(sessionId, signal);
        check(signal);
        if (latest.generation !== generation || latest.profile.id !== targetId)
          throw new VaultError({ code: 'conflict' });
      }
      const stop = environments?.subscribe(() => {
        void recheck().catch(() => pending.abort());
      });
      try {
        const storage = broker.pluginStorage(namespace, async () => {
          await recheck();
          return {
            targetId,
            signal,
            async authorize(sourceId, key, holderId) {
              if (!holderId || key !== recordKey || (sourceId !== targetId && sourceId !== 'default'))
                throw new VaultError({ code: 'denied' });
              await recheck();
            },
          };
        });
        const result = await operation(storage, selected);
        await recheck();
        return result;
      } finally {
        pending.abort();
        stop?.();
      }
    }
    const storage: PluginStorage = {
      get: (key) => run((s) => s.get(key), key),
      put: (key, value, options) => run((s) => s.put(key, value, options), key),
      delete: (key, options) => run((s) => s.delete(key, options), key),
      withLock: (key, op, signal, mode) => run((s) => s.withLock(key, op, signal, mode), key, signal),
      withSharedLock: (key, op, signal) => run((s) => s.withSharedLock(key, op, signal), key, signal),
    };
    return { storage, run };
  }
  async function pluginStorage(environmentId: string) {
    await validateTarget(environmentId, live);
    return bind(environmentId).storage;
  }
  return { ...bind(), pluginStorage, live, check };
}

export function createPluginVaultProvider(broker: VaultBroker, lifetime: AbortSignal, hostCrypto: PoHostCryptoService) {
  return {
    forCaller(caller: string, active: () => boolean, own: Own) {
      return projection(broker, lifetime, caller, active, own, hostCrypto).storage;
    },
  };
}
export function createPluginEnvironmentVaultProvider(
  broker: VaultBroker,
  environments: VaultEnvironments,
  lifetime: AbortSignal,
  hostCrypto: PoHostCryptoService,
) {
  return {
    forCaller(caller: string, active: () => boolean, own: Own, context: Context): PluginEnvironmentVault | undefined {
      if (context.level !== 'host' && (context.level !== 'session' || !context.sessionId || !context.workspaceId))
        return undefined;
      const { storage, run, pluginStorage, live, check } = projection(
        broker,
        lifetime,
        caller,
        active,
        own,
        hostCrypto,
        environments,
        context.level === 'session' ? context.sessionId : undefined,
      );
      return {
        ...storage,
        pluginStorage,
        async listEnvironments(signal) {
          const combined = signal ? AbortSignal.any([live, signal]) : live;
          check(combined);
          const profiles = await environments.listEnvironments(combined);
          check(combined);
          return profiles;
        },
        current: (signal) =>
          run(
            async (_, selected) => {
              if (!selected) throw new VaultError({ code: 'unavailable' });
              return selected;
            },
            undefined,
            signal,
          ),
        subscribe(listener) {
          check(live);
          const unsubscribe = environments.subscribe(() => {
            if (!live.aborted && active()) listener();
          });
          let stopped = false;
          function stop() {
            if (stopped) return;
            stopped = true;
            live.removeEventListener('abort', stop);
            unsubscribe();
          }
          live.addEventListener('abort', stop, { once: true });
          own(stop);
          return stop;
        },
      };
    },
  };
}

/**
 * Layered plugin vaults. Session callers read as their session (all eight layers); workspace callers reach the
 * workspace and host layers, with the session's environment in a session or the host default otherwise.
 */
export function createLayeredPluginVaultProvider(
  broker: VaultBroker,
  environments: VaultEnvironments | undefined,
  lifetime: AbortSignal,
  reach: 'session' | 'workspace',
  hostCrypto: PoHostCryptoService,
) {
  return {
    forCaller(caller: string, active: () => boolean, own: Own, context: Context): PluginVault {
      const callerLife = new AbortController();
      own(() => callerLife.abort());
      const live = AbortSignal.any([lifetime, callerLife.signal]);
      const guard = () => {
        if (live.aborted || !active()) throw new VaultError({ code: 'revoked' });
      };
      const keep = (owner: string) => reach === 'session' || owner === 'workspace' || owner === 'host';
      const chain: PluginChain = async (signal) => {
        guard();
        if (context.level === 'session' && context.sessionId) {
          const { stores, check } = await broker.pluginChain(context.sessionId)();
          guard();
          return { stores: stores.filter((store) => keep(store.layer.owner)), check };
        }
        const workspaceId = context.workspaceId;
        if (reach === 'session' || !workspaceId || !environments) throw new VaultError({ code: 'unavailable' });
        const read = async () => {
          const selection = await environments.current(undefined, signal);
          guard();
          return selection;
        };
        const first = await read();
        const layers = await vaultChain({
          environment: { id: first.profile.id, key: first.profile.key },
          workspace: workspaceId,
        });
        const vault = broker.hostVault();
        return {
          stores: layers.map((layer) => ({ layer, vault })),
          async check() {
            const next = await read();
            if (next.generation !== first.generation || next.profile.id !== first.profile.id)
              throw new VaultError({ code: 'conflict' });
          },
        };
      };
      return createLayeredPluginVault(pluginNamespace(caller, 'pe', hostCrypto), chain, live);
    },
  };
}

/** Only the scope's verified caller projection converts these internal factories into storage. */
export async function providePluginVaults(
  scope: Pick<PoServerScopeService, 'provide' | 'follow'>,
  broker: VaultBroker,
  /** Receives binding failures, which happen in the background where no caller can catch them. */
  report: (message: string, error: unknown) => void,
  hostCrypto: PoHostCryptoService,
) {
  const lifetime = new AbortController();
  const release = await scope.provide(
    PO_PLUGIN_VAULT_CONTRACT,
    createPluginVaultProvider(broker, lifetime.signal, hostCrypto) as unknown as PluginStorage,
  );
  let pending = Promise.resolve();
  function attach(environments: VaultEnvironments) {
    const binding = new AbortController();
    let withdraw: (() => Promise<void>) | undefined;
    const attached = pending.then(async () => {
      if (binding.signal.aborted) return;
      const provider = createPluginEnvironmentVaultProvider(broker, environments, binding.signal, hostCrypto);
      const releases = [
        await scope.provide(PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT, provider as unknown as PluginEnvironmentVault),
        await scope.provide(
          PO_SESSION_PLUGIN_VAULT_CONTRACT,
          createLayeredPluginVaultProvider(
            broker,
            environments,
            binding.signal,
            'session',
            hostCrypto,
          ) as unknown as PluginVault,
        ),
        await scope.provide(
          PO_WORKSPACE_PLUGIN_VAULT_CONTRACT,
          createLayeredPluginVaultProvider(
            broker,
            environments,
            binding.signal,
            'workspace',
            hostCrypto,
          ) as unknown as PluginVault,
        ),
      ];
      withdraw = async () => {
        for (const release of releases.reverse()) await release();
      };
    });
    // A failed attach leaves nothing to withdraw; stop that binding and say why.
    pending = attached.catch((error: unknown) => {
      binding.abort();
      report('Could not attach the layered plugin vaults', error);
    });
    return () => {
      binding.abort();
      pending = pending
        .then(async () => withdraw?.())
        .catch((error: unknown) => report('Could not withdraw the layered plugin vaults', error));
    };
  }
  try {
    const stop = scope.follow(PO_VAULT_ENVIRONMENTS_CONTRACT, attach);
    return async () => {
      lifetime.abort();
      try {
        stop();
        await pending;
      } finally {
        await release();
      }
    };
  } catch (error) {
    lifetime.abort();
    await release();
    throw error;
  }
}
