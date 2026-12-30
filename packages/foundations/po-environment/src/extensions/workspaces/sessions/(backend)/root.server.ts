import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_SHELL_VARIABLES_CONTRACT } from '@agimon-ai/po-core/shell';
import {
  PO_ENVIRONMENT_PROFILE_CONTRACT,
  PO_ENVIRONMENT_MCP_CONTRACT,
  PO_VAULT_BROKER_CONTRACT,
  PO_VAULT_SESSION_PROFILE_CONTRACT,
  type VaultBroker,
} from '@agimon-ai/po-vault';
import { Effect, Option } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { createEnvironmentAdminNamespace } from '../../../../services/environmentAdmin';
import { createEnvironmentNamespace } from '../../../../services/environmentNamespace';
import { bindCapabilities, sessionEnvironment } from '../../../../services/environmentService';
import type { EnvironmentStore } from '../../../../services/environmentStore';
import { createEnvironmentSwitchMethods } from '../../../../services/environmentSwitch';
import { publishEnvironmentLatentOffers } from '../../../../services/latentOffers';
import { sessionVaultIdentity } from '../../../../services/sessionVaultIdentity';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { PO_ENVIRONMENT_CATALOG_CONTRACT, PO_ENVIRONMENT_CONTRACT } from '../../../../types/environmentContract';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const SOURCE = '@agimon-ai/po-environment';

export default defineRoot(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
    const { sessionId } = host.context;
    if (host.scope !== 'session' || !sessionId) {
      return yield* Effect.die(new Error('This plugin requires a session scope.'));
    }
    const owner = new AbortController();
    const signal = owner.signal;
    yield* Effect.addFinalizer(() => Effect.sync(() => owner.abort(new Error('Po environment stopped.'))));
    const assertAvailable = () => {
      signal.throwIfAborted();
      agent?.assertActive(SOURCE);
    };
    const catalog = () => scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT);
    const store = () => (catalog() as { ownerStore?: () => EnvironmentStore } | undefined)?.ownerStore?.();
    const fetchImpl = yield* FetchHttpClient.Fetch;
    const engine = yield* WorkspaceEngine;
    const selection = sessionEnvironment(catalog, sessionId, assertAvailable, {
      engine,
      ownerSignal: signal,
      followCatalog: (attach) => scope.follow(PO_ENVIRONMENT_CATALOG_CONTRACT, attach),
      store,
      workspaceId: host.context.workspaceId,
      broker: () => scope.resolve(PO_VAULT_BROKER_CONTRACT),
      approval: () => scope.resolve(PO_APPROVAL_CONTRACT),
      request: (url, init) => fetchImpl(url, init),
    });
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(PO_ENVIRONMENT_CONTRACT, selection)),
      (release) => Effect.promise(release),
    );
    yield* Effect.acquireRelease(
      Effect.promise(() =>
        scope.provide(PO_SHELL_VARIABLES_CONTRACT, {
          variables: () => selection.variables(),
          binding: () => selection.binding(),
          snapshot: () => selection.snapshot(),
        }),
      ),
      (release) => Effect.promise(release),
    );
    // The full identity the vault reads as. Any change mid-operation makes the broker raise `conflict`.
    const vaultIdentity = sessionVaultIdentity({
      current: (lifetime) => selection.current(lifetime),
      agentProfile: () => scope.resolve(PO_VAULT_SESSION_PROFILE_CONTRACT),
      context: host.context,
    });
    let preview: ReturnType<VaultBroker['session']> | undefined;
    const disconnect = bindCapabilities<VaultBroker>(
      (attach) => scope.follow(PO_VAULT_BROKER_CONTRACT, attach),
      async (broker, lifetime, own) => {
        const bound = broker.session(
          () => vaultIdentity(lifetime),
          () => {
            lifetime.throwIfAborted();
            assertAvailable();
          },
          sessionId,
        );
        preview = bound;
        own(async () => {
          bound.dispose();
          if (preview === bound) preview = undefined;
        });
        own(await scope.provide(PO_ENVIRONMENT_PROFILE_CONTRACT, bound.profile));
        lifetime.throwIfAborted();
        own(await scope.provide(PO_ENVIRONMENT_MCP_CONTRACT, bound.mcp));
      },
      () => host.context.onNotice('Session credentials are unavailable. Check Vault.'),
    );
    yield* Effect.addFinalizer(() => Effect.promise(disconnect));
    const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const lifetime = new AbortController();
      const registration = codemode.register(
        SOURCE,
        createEnvironmentNamespace({
          invocation,
          sessionId,
          signal: AbortSignal.any([signal, lifetime.signal]),
          environment: catalog,
          assertAvailable,
        }),
      );
      const help = () => agent?.context.selection.state?.['mode']?.includes(PO_HELP_WHEN.state['mode']) === true;
      // Registered once; the registry turns it on only while Help mode matches and revokes bound members on OFF.
      // Without an agent there is no mode selection, so environmentAdmin is never offered.
      const admin =
        agent &&
        codemode.register(SOURCE, {
          ...createEnvironmentAdminNamespace({
            sessionId,
            store,
            signal: AbortSignal.any([signal, lifetime.signal]),
            assertHelp: () => {
              assertAvailable();
              lifetime.signal.throwIfAborted();
              if (!help()) throw new Error('Help mode required.');
            },
          }),
          when: PO_HELP_WHEN,
          access: {
            caller: 'main',
            effect: 'write',
            members: { list: { effect: 'read' }, inspect: { effect: 'read' } },
          },
        });
      return () => {
        admin?.dispose();
        lifetime.abort();
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    if (agent) {
      const stopLatent = publishEnvironmentLatentOffers(scope, () => agent.context.selection);
      yield* Effect.addFinalizer(() => Effect.sync(stopLatent));
    }
    return {
      switchMethods: createEnvironmentSwitchMethods(sessionId, store, assertAvailable, signal, (target, generation) =>
        preview?.previewAccounts?.(target, generation),
      ),
    };
  }),
  {
    id: '@agimon-ai/po-environment/session',
    exclusive: true,
    inject: [WorkspaceEngine],
    publishes: [
      PO_ENVIRONMENT_CONTRACT,
      PO_SHELL_VARIABLES_CONTRACT,
      PO_ENVIRONMENT_PROFILE_CONTRACT,
      PO_ENVIRONMENT_MCP_CONTRACT,
    ],
  },
);
