import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_CRYPTO_CONTRACT,
  PO_VAULT_KEY_FILES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';
import { type ScopedPoDbNamespace, usePoDb } from '@agimon-ai/po-db';
import { Effect, Option, Path } from 'effect';

import { VAULT_DIRECTORY } from '../../../constants/vault';
import { VaultError } from '../../../dataTypes/VaultError';
import {
  PO_VAULT_ENVIRONMENTS_CONTRACT,
  PO_VAULT_BROKER_CONTRACT,
  PO_VAULT_ACCOUNT_CONTRACT,
  PO_VAULT_MEMBER_CONTRACT,
  PO_VAULT_CONTRACT,
} from '../../../schemas/contracts';
import { bindAccountVault } from '../../../services/accountVault';
import { createLayeredVault } from '../../../services/layeredVault';
import { createUserVaults } from '../../../services/userVault';
import type { VaultMemberTransport } from '../../../services/userVault/type';
import { createVault } from '../../../services/vault';
import { storage } from '../../../services/vault/storage';
import type { Vault, VaultHandle, VaultKeyFiles } from '../../../services/vault/type';
import { createVaultBroker } from '../../../services/vaultBroker';
import { providePluginVaults } from '../../../services/vaultBroker/pluginVault';
import { vaultChain } from '../../../services/vaultChain';
import { createVaultKeyFiles } from '../../../services/vaultDirectory';
import { loadKeyring } from '../../../services/vaultKeyring';
import type { VaultSettingsRoot } from '../../../services/vaultSettings/type';

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
const unavailableKeyFiles: VaultKeyFiles = {
  async readKeyFile() {
    throw new VaultError({ code: 'unavailable' });
  },
  async createKeyFile() {
    throw new VaultError({ code: 'unavailable' });
  },
  async removeKeyFile() {
    throw new VaultError({ code: 'unavailable' });
  },
};

/**
 * The vault, bound as `po/vault` at the host level on top of the shared `po/db`.
 *
 * Only a host with a home directory builds it. The vault loads its key lazily on first
 * use, so mounting never touches the keyring or `<po home>/vault`. Consumers get this device's
 * vault with the signed-in account's shared entries behind it; the root value hands the settings
 * routes the device vault and the account vault apart. Each `po/db` binding builds its own vault and
 * binds `po/vault` and the broker over it; withdrawal closes that vault, aborting its live leases.
 * An unavailable `po/db` is reported as a notice instead of waited on.
 */
export const createPoVaultGlobalRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const homeDirectory = host.context.homeDirectory;
  if (host.scope !== 'host' || homeDirectory === undefined) return undefined;
  const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
  const hostKeyFiles = Option.getOrUndefined(yield* Effect.serviceOption(PO_VAULT_KEY_FILES_CONTRACT));
  const invocation = yield* PoInvocation;
  const runExit = invocation.runExit.bind(invocation);
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const directory = path.join(poHomeDirectory(homeDirectory, host.context.environment ?? {}, path), VAULT_DIRECTORY);
  // Once the host stops accepting notices there is nobody left to tell; stop trying instead of failing callers.
  let noticesClosed = false;
  const notice = (message: string) => {
    if (noticesClosed) return;
    try {
      host.context.onNotice(`Vault: ${message}`);
    } catch {
      noticesClosed = true;
      void runExit(Effect.logWarning('Vault notice delivery failed; disabling further notices.'));
    }
  };
  // The po/db generation and device vault bound right now.
  let db: ScopedPoDbNamespace | undefined;
  let device: VaultHandle | undefined;
  // Signing in or out binds and unbinds the account vault while Po runs; hold whichever is bound now.
  let account: Vault | undefined;
  // A signed-out host cannot prove the absence of remote overrides. Persist the
  // fact of shared storage (never its identity) across disconnect and restart.
  let sharedHistory: Promise<boolean> | undefined;
  async function persistSharedHistory() {
    const current = db;
    if (current === undefined) throw new Error('po/db unavailable');
    await storage(current).insertMeta('shared', Uint8Array.of(1));
    return true;
  }
  function configured() {
    return account !== undefined && account.status().accountConfigured !== false;
  }
  function currentAccount() {
    if (configured()) {
      sharedHistory ??= persistSharedHistory().catch(() => {
        // Keep retirement blocked even after disconnect. Retry the idempotent write on shutdown.
        notice('Could not verify shared storage history. Retirement remains blocked.');
        return false;
      });
    }
    return account;
  }
  const stopFollow = scope.follow(PO_VAULT_ACCOUNT_CONTRACT, (bound) => {
    const adapter = bindAccountVault(bound, runExit);
    account = adapter;
    currentAccount();
    return () => {
      if (account === adapter) account = undefined;
    };
  });
  // The per-person transport while signed in. Without it no user layers are read.
  let member: { transport: VaultMemberTransport; resolve: ReturnType<typeof createUserVaults> } | undefined;
  const stopMember = scope.follow(PO_VAULT_MEMBER_CONTRACT, (transport) => {
    const bound = {
      transport,
      // Only the signed-in person's copy lives on this device, in the device vault.
      resolve: createUserVaults({
        ...transport,
        mirror: () => device,
        onMirrorError: (error) => notice(`Could not refresh the local copy of your vault: ${describe(error)}`),
      }),
    };
    member = bound;
    return () => {
      if (member === bound) member = undefined;
    };
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      stopFollow();
      stopMember();
      if (sharedHistory && !(await sharedHistory) && db !== undefined)
        await persistSharedHistory().catch(() =>
          notice('Could not record shared storage history at shutdown. Retirement remains blocked.'),
        );
    }),
  );
  const stopDb = usePoDb(scope, {
    // Vault rows are keyed by namespace and key, not by session: nothing to purge per session.
    onUnavailable: (message, error) => notice(`${message}${error === undefined ? '' : `: ${describe(error)}`}`),
    onBind: async (bound) => {
      db = bound;
      const vault = createVault({
        database: bound,
        runExit,
        directory,
        keyring: loadKeyring,
        keyFiles: hostKeyFiles === undefined ? unavailableKeyFiles : createVaultKeyFiles(hostKeyFiles),
        onNotice: notice,
      });
      device = vault;
      const layered = createLayeredVault(vault, currentAccount);
      const releases: Array<() => Promise<void>> = [];
      const teardown = async () => {
        if (device === vault) device = undefined;
        if (db === bound) db = undefined;
        for (const release of releases.splice(0).reverse()) await release();
        vault.close();
      };
      try {
        releases.push(await scope.provide(PO_VAULT_CONTRACT, layered));
        const broker = createVaultBroker(
          layered,
          async (executor, id) => {
            // Never query a remote account under the catalog transaction. Without a shared
            // retirement fence we cannot prove absence, even after that binding disconnects.
            if (sharedHistory || configured()) return false;
            if (!(await bound.verifyVaultRetirement?.(executor, id))) return false;
            return !sharedHistory && !configured();
          },
          { userVault: () => member?.resolve },
        );
        releases.push(await scope.provide(PO_VAULT_BROKER_CONTRACT, broker));
        releases.push(
          await providePluginVaults(
            scope,
            broker,
            (message, error) => notice(`${message}: ${describe(error)}`),
            hostCrypto,
          ),
        );
      } catch (error) {
        await teardown();
        throw error;
      }
      return teardown;
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopDb));
  const value: VaultSettingsRoot = {
    device: () => device,
    account: currentAccount,
    async layerOptions() {
      const catalog = scope.resolve(PO_VAULT_ENVIRONMENTS_CONTRACT);
      const environments = (await catalog?.listEnvironments()) ?? [];
      const registry = scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT);
      const workspaces = (await registry?.list()) ?? [];
      return {
        environments: environments.map((entry) => ({ id: entry.id, label: entry.label })),
        workspaces: workspaces.map((entry) => ({ id: entry.id, label: entry.alias ?? entry.name ?? entry.id })),
        // No host catalog of agent profiles reaches the vault yet; the picker explains this instead of guessing.
        profiles: [],
        user: member?.transport.self() !== undefined,
      };
    },
    async layers(request) {
      const vault = device;
      if (!vault) throw new Error('Vault unavailable.');
      let key = 'default';
      if (request.environmentId !== 'default') {
        const catalog = scope.resolve(PO_VAULT_ENVIRONMENTS_CONTRACT);
        const found = (await catalog?.listEnvironments())?.find((entry) => entry.id === request.environmentId);
        if (!found) throw new Error('Environment unavailable.');
        key = found.key;
      }
      // The user layer here is only ever the signed-in host owner's own.
      const bound = member;
      const self = bound?.transport.self();
      const chain = await vaultChain({
        environment: { id: request.environmentId, key },
        ...(request.profileKey ? { profile: request.profileKey } : {}),
        ...(request.workspaceId ? { workspace: request.workspaceId } : {}),
        ...(self ? { user: self } : {}),
      });
      const host = createLayeredVault(vault, currentAccount);
      return chain.map((layer) => ({
        layer,
        vault: layer.owner === 'user' ? bound!.resolve(self!) : layer.owner === 'host' ? host : vault,
      }));
    },
    async validate(id) {
      const catalog = scope.resolve(PO_VAULT_ENVIRONMENTS_CONTRACT);
      if (!catalog) throw new Error('Environment catalog unavailable.');
      await catalog.validate(id);
    },
  };
  return value;
});
