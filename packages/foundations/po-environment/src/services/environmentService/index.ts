import type { PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoShellEnvironmentBinding, PoShellVariablesSnapshot } from '@agimon-ai/po-core/shell';
import { VaultError, type VaultBroker } from '@agimon-ai/po-vault';
import { Effect } from 'effect';

import { EnvironmentError } from '../../dataTypes/environmentStoreErrors';
import { supportsProbe } from '../../services/workspaceEngine';
import type { PoEnvironmentService, SessionEnvironment } from '../../types/environmentContract';
import { createEnvironmentGrants } from '../environmentGrants';
import type { EnvironmentStore } from '../environmentStore';

/** Each invocation owns its reads. Never reuse a generation across a committed switch. */
export function readEnvironment(source: PoEnvironmentService, sessionId: string) {
  return Effect.all(
    {
      effective: Effect.tryPromise({
        try: (signal) => source.resolve(sessionId, signal),
        catch: (cause) =>
          cause instanceof EnvironmentError ? cause : new EnvironmentError('unavailable', 'Environment unavailable.'),
      }),
      snapshot: Effect.tryPromise({
        try: (signal) => source.snapshot(signal),
        catch: (cause) =>
          cause instanceof EnvironmentError ? cause : new EnvironmentError('unavailable', 'Environment unavailable.'),
      }),
    },
    { concurrency: 2 },
  );
}

/** The read-only face other packages resolve. Changes stay with Settings and the session menu. */
export function createEnvironmentService(store: EnvironmentStore): PoEnvironmentService {
  return {
    snapshot: async (signal) => structuredClone(await store.snapshot(signal)),
    resolve: async (sessionId, signal) => structuredClone(await store.resolve(sessionId, signal)),
    subscribe: (listener) => store.subscribe(listener),
    settings: store.settings,
  };
}

export function sessionEnvironment(
  catalog: () => PoEnvironmentService | undefined,
  sessionId: string,
  assertActive: () => void,
  access?: {
    engine?: { supportsProbe: typeof supportsProbe };
    ownerSignal?: AbortSignal;
    followCatalog?(attach: (catalog: PoEnvironmentService) => () => void): () => void;
    workspaceId: string | undefined;
    store(): EnvironmentStore | undefined;
    broker(): VaultBroker | undefined;
    approval(): PoApprovalService | undefined;
    request?: (url: string, init: RequestInit) => Promise<Response>;
  },
) {
  function service() {
    assertActive();
    return requireCatalog();
  }
  function requireCatalog() {
    const active = catalog();
    if (!active) throw new Error('Environment catalog unavailable.');
    return active;
  }
  function forCaller(
    packageName: string,
    isActive: () => boolean,
    own?: (dispose: () => void) => void,
  ): SessionEnvironment {
    function track(dispose: () => void) {
      own?.(dispose);
      return dispose;
    }
    function check() {
      assertActive();
      checkCaller();
    }
    function checkCaller() {
      if (!packageName || !isActive()) throw new Error('Environment access expired.');
    }
    return {
      async current(signal) {
        check();
        const owner = service();
        const effective = await owner.resolve(sessionId, signal);
        check();
        if (owner !== service()) throw new Error('Environment catalog changed.');
        return effective;
      },
      subscribe(listener) {
        // Scope followers bind during selection. Invalidation carries no data and must
        // still reach caches while dispatch is blocked.
        function checkLifetime() {
          if (access?.ownerSignal) access.ownerSignal.throwIfAborted();
          else assertActive();
          checkCaller();
        }
        checkLifetime();
        const notify = () => {
          checkLifetime();
          listener();
        };
        if (!access?.followCatalog) return track(requireCatalog().subscribe(notify));
        // Session consumers subscribe before their initial read. The host database may
        // arrive later or be replaced; never keep a listener on a withdrawn catalog.
        let subscribed = false;
        const release = access.followCatalog((active) => {
          const stop = active.subscribe(notify);
          if (subscribed) notify();
          return () => {
            stop();
            if (subscribed && !access.ownerSignal?.aborted && isActive()) notify();
          };
        });
        subscribed = true;
        return track(() => {
          subscribed = false;
          release();
        });
      },
      declareSettings(declarations) {
        check();
        const settings = service().settings;
        if (!settings) throw new Error('Settings store unavailable.');
        return track(settings.declare(packageName, declarations));
      },
      variables() {
        return Effect.tryPromise({
          async try() {
            check();
            const owner = service();
            const store = access?.store();
            if (!store) throw new EnvironmentError('unavailable', 'Variable store unavailable.');
            const variables = await store.resolveVariables(sessionId);
            check();
            if (owner !== service()) throw new EnvironmentError('unavailable', 'Environment catalog changed.');
            return variables;
          },
          catch: () =>
            new EnvironmentError(
              'unavailable',
              'Environment variables unavailable. Check the active environment and try again.',
            ),
        });
      },
      async setting(key) {
        check();
        const owner = service();
        const start = await owner.resolve(sessionId);
        if (!owner.settings) throw new Error('Settings store unavailable.');
        const state = await owner.settings.lookup({ caller: packageName, profileId: start.profile.id, key });
        const latest = await owner.resolve(sessionId);
        check();
        if (owner !== service() || latest.generation !== start.generation) throw new Error('Environment changed.');
        return state.value;
      },
      async useCredential({ namespace, key, purpose, destination, environmentId, expectedGeneration }) {
        check();
        const store = access?.store();
        const broker = access?.broker();
        const workspaceId = access?.workspaceId;
        // No raw secret or arbitrary URL reaches a plugin. Only a declared HTTPS bearer probe is supported.
        if (
          !store ||
          !broker ||
          !workspaceId ||
          !(access?.engine?.supportsProbe ?? supportsProbe)(namespace, key, purpose, destination)
        )
          throw new Error('Credential request not supported.');
        const view = await store.resolveView(sessionId);
        const selected = view.effective;
        const targetId = environmentId ?? selected.profile.id;
        if (selected.generation !== expectedGeneration || !view.snapshot.profiles.some((p) => p.id === targetId))
          throw new Error('Environment changed.');
        const inherited =
          targetId === 'default' && selected.profile.id !== targetId
            ? await broker.credential({ targetId: selected.profile.id, namespace, key })
            : undefined;
        const credential =
          inherited?.sourceId === 'default' ? inherited : await broker.credential({ targetId, namespace, key });
        if (!credential) throw new Error('Credential unavailable.');
        const { holderId, sourceId } = credential;
        const grants = createEnvironmentGrants(store);
        const binding = {
          hostId: view.hostIdentity,
          workspaceId,
          sessionId,
          caller: packageName,
          generation: expectedGeneration,
          targetId,
          sourceId,
          holderId,
          namespace,
          key,
          purpose,
          destination,
        };
        // An explicit request for Default must not bypass an existing selected override.
        const normal = targetId === selected.profile.id || inherited?.sourceId === 'default';
        async function explicitGrant() {
          const existing = await grants.find(binding);
          const approval = access?.approval();
          if (!approval) throw new Error('Approval unavailable.');
          const grant = await grants.approve(
            { ...binding, expiresAt: existing?.expiresAt ?? (Math.floor(Date.now() / 60000) + 15) * 60000 },
            approval,
            check,
          );
          if (grant.state !== 'active')
            throw new Error(grant.state === 'pending' ? 'Credential approval pending.' : 'Credential access denied.');
          return grant;
        }
        const grant = normal ? undefined : await explicitGrant();
        await credential.use(
          async () => {
            check();
            if (grant) await grants.assertActive(grant);
            else if ((await store.resolve(sessionId)).generation !== expectedGeneration)
              throw new Error('Environment changed.');
            check();
          },
          async (value) => {
            if (
              !value ||
              typeof value !== 'object' ||
              Array.isArray(value) ||
              typeof value.value !== 'string' ||
              !Array.isArray(value.purposes) ||
              !value.purposes.includes('verify') ||
              !Array.isArray(value.allowedOrigins) ||
              !value.allowedOrigins.includes(destination)
            )
              throw new Error('Credential destination denied.');
            if (!Array.isArray(value.allowedPlugins) || !value.allowedPlugins.includes(packageName))
              throw new Error('Credential caller denied.');
            // Storage revalidation is asynchronous. A revocation or switch may have happened meanwhile.
            if (grant) await grants.assertActive(grant);
            else if ((await store.resolve(sessionId)).generation !== expectedGeneration)
              throw new Error('Environment changed.');
            check();
            const send = access?.request;
            if (!send) throw new Error('Credential verification unavailable.');
            const signal = AbortSignal.timeout(10000);
            let response: Response;
            try {
              response = await send(destination, {
                method: 'HEAD',
                redirect: 'error',
                credentials: 'omit',
                headers: { Authorization: 'Bearer ' + value.value },
                signal,
              });
            } catch {
              // Transport errors can include the Authorization header. Keep only a safe diagnostic category.
              throw new Error('Credential verification failed.', { cause: signal.aborted ? 'timeout' : 'transport' });
            }
            if (!response.ok) throw new Error('Credential verification failed.', { cause: 'rejected' });
          },
        );
        return { sourceId, dispatched: true };
      },
    };
  }
  const root = forCaller('@agimon-ai/po-environment', () => true);
  function shellBinding(): Effect.Effect<PoShellEnvironmentBinding, EnvironmentError> {
    return Effect.tryPromise({
      async try(signal) {
        const owner = service();
        const effective = await owner.resolve(sessionId, signal);
        assertActive();
        if (owner !== service()) throw new EnvironmentError('unavailable', 'Environment catalog changed.');
        return { profileId: effective.profile.id, generation: effective.generation };
      },
      catch: () =>
        new EnvironmentError(
          'unavailable',
          'Environment binding unavailable. Check the active environment and try again.',
        ),
    });
  }
  function shellSnapshot(): Effect.Effect<PoShellVariablesSnapshot, EnvironmentError> {
    return Effect.tryPromise({
      async try(signal) {
        const owner = service();
        const store = access?.store();
        if (!store) throw new EnvironmentError('unavailable', 'Variable store unavailable.');
        const snapshot = await store.resolveVariablesSnapshot(sessionId, signal);
        assertActive();
        if (owner !== service()) throw new EnvironmentError('unavailable', 'Environment catalog changed.');
        return snapshot;
      },
      catch: () =>
        new EnvironmentError(
          'unavailable',
          'Environment variables unavailable. Check the active environment and try again.',
        ),
    });
  }
  return { ...root, binding: shellBinding, snapshot: shellSnapshot, forCaller };
}

/** Serialize provider changes. A late registration is withdrawn before the next one starts. */
export function bindCapabilities<T>(
  follow: (attach: (broker: T) => () => void) => () => void,
  bind: (broker: T, signal: AbortSignal, own: (release: () => Promise<void>) => void) => Promise<void>,
  unavailable: () => void,
) {
  let pending = Promise.resolve();
  const stop = follow((broker) => {
    const lifetime = new AbortController();
    const releases: Array<() => Promise<void>> = [];
    async function withdraw() {
      const results = await Promise.allSettled(
        releases
          .splice(0)
          .reverse()
          .map(async (release) => release()),
      );
      if (results.some((result) => result.status === 'rejected')) throw new Error('Credential withdrawal failed.');
    }
    pending = pending.then(async () => {
      if (lifetime.signal.aborted) return;
      try {
        await bind(broker, lifetime.signal, (release) => releases.push(release));
      } catch (error) {
        const closed = lifetime.signal.aborted;
        lifetime.abort();
        await withdraw();
        // Whoever wanted the credentials is gone, so nothing failed and there is nobody to tell.
        if (closed) return;
        // The broker's error may contain credential material. Do not forward its message, stack or cause.
        const cause = error instanceof VaultError ? error.code : 'registration';
        throw new Error('Credential registration failed.', { cause });
      }
    });
    void pending.catch(unavailable);
    return () => {
      lifetime.abort();
      pending = pending.then(withdraw, withdraw);
      void pending.catch(unavailable);
    };
  });
  return async () => {
    stop();
    await pending;
  };
}
