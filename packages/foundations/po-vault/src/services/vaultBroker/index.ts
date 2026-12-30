import { VAULT_SECRETS_NAMESPACE } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import type { VaultChainScope } from '../../types/vaultLayers';
import { createMemoryVault } from '../memoryVault';
import type { Vault, VaultLease, VaultValue } from '../vault/type';
import { vaultChain } from '../vaultChain';
import { vaultAddress } from '../vaultRules';
import { lookup, lookupChain, type ChainStore } from './lookup';
import { pluginStorage } from './pluginStorage';
import type {
  McpEntries,
  McpFallback,
  SessionChain,
  VaultBroker,
  VaultBrokerOptions,
  VaultSessionIdentity,
} from './type';

const OAUTH = 'mcp.oauth';
const STAGE_TTL_MS = 15 * 60 * 1000;

const unavailable = async (): Promise<never> => {
  throw new VaultError({ code: 'unavailable' });
};
/** Stands in for a layer the session names but cannot reach. Every call fails, so nothing falls through. */
const unavailableVault: Vault = {
  get: unavailable,
  put: unavailable,
  delete: unavailable,
  list: unavailable,
  withLock: unavailable,
  status: () => ({ backend: undefined }),
};

function signIn(raw: VaultValue, url: string) {
  const value = raw as {
    serverUrl?: unknown;
    tokens?: { issuer?: unknown; access_token?: unknown; token_type?: unknown };
    clientInformation?: { issuer?: unknown };
    discoveryState?: {
      authorizationServerMetadata?: { issuer?: unknown };
      authorizationServerUrl?: unknown;
    };
    verifiedIdentity?: { issuer?: unknown; subject?: unknown };
  } | null;
  const tokens = value?.tokens;
  const issuer = tokens?.issuer;
  const discovery = value?.discoveryState;
  const identity = value?.verifiedIdentity;
  if (
    !url ||
    value?.serverUrl !== url ||
    typeof issuer !== 'string' ||
    !issuer.trim() ||
    typeof tokens?.access_token !== 'string' ||
    !tokens.access_token ||
    typeof tokens.token_type !== 'string' ||
    !tokens.token_type ||
    (discovery && (discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl) !== issuer) ||
    (value.clientInformation && value.clientInformation.issuer !== issuer)
  )
    return undefined;
  if (identity && (identity.issuer !== issuer || typeof identity.subject !== 'string' || !identity.subject.trim()))
    return undefined;
  return { issuer, subject: typeof identity?.subject === 'string' ? identity.subject : undefined };
}
/** Shared by device and edge hosts. No session consumer ever receives the underlying vault. */
export function createVaultBroker(
  vault: Vault,
  verifyDevice?: VaultBroker['verifyUnused'],
  options: VaultBrokerOptions = {},
): VaultBroker {
  // Retain no secret data here. A disconnected session cannot pin retirement indefinitely.
  const stages = new Set<{ id: string; expiresAt: number }>();
  // Live session chains by session id, so plugin vault projections read as that session's identity.
  const sessionChains = new Map<string, Set<SessionChain>>();
  function expireStages() {
    for (const stage of stages) if (stage.expiresAt <= Date.now()) stages.delete(stage);
  }
  return {
    pluginStorage: (namespace, bind) => pluginStorage(vault, namespace, bind),
    pluginChain(sessionId) {
      const live = sessionChains.get(sessionId);
      const latest = live && Array.from(live).pop();
      if (!latest) throw new VaultError({ code: 'unavailable' });
      return latest;
    },
    hostVault: () => vault,
    async verifyUnused(executor, id) {
      if (!verifyDevice || id === 'default') return false;
      vaultAddress(id, OAUTH, 'check');
      if (!(await verifyDevice(executor, id))) return false;
      expireStages();
      return !Array.from(stages).some((stage) => stage.id === id);
    },
    async stageCredential({ targetId, namespace, key }, authorize) {
      await authorize();
      const target = await lookup(vault, targetId, namespace, key, false);
      await authorize();
      target.check();
      const identity = target.identity();
      if (!target.store.withLease) throw new VaultError({ code: 'unsupported' });
      expireStages();
      const token = { id: targetId, expiresAt: Date.now() + STAGE_TTL_MS };
      stages.add(token);
      let started = false;
      const cancel = () => {
        stages.delete(token);
      };
      const check = async () => {
        await authorize();
        if (!stages.has(token) || token.expiresAt <= Date.now()) throw new VaultError({ code: 'expired' });
      };
      async function finish<T>(operation: (lease: VaultLease) => Promise<T>) {
        if (started) throw new VaultError({ code: 'conflict' });
        started = true;
        try {
          return await target.leased(check, operation);
        } finally {
          cancel();
        }
      }
      return {
        ...identity,
        revision: target.revision,
        cancel,
        publish: (value) => finish(async (lease) => (await lease.commit(value, target.revision)).revision),
        remove: () =>
          finish(async (lease) => {
            if (target.revision === null) throw new VaultError({ code: 'denied' });
            await lease.remove(target.revision);
          }),
      };
    },
    async credential({ targetId, namespace, key }) {
      const target = await lookup(vault, targetId, namespace, key, true);
      if (!target.record) return undefined;
      const revision = target.record.revision;
      return {
        sourceId: target.sourceId,
        ...target.identity(),
        revision,
        async refresh(authorize, redeem, signal) {
          return target.leased(
            authorize,
            async (lease) => {
              const validate = async () => {
                const record = await target.recheck();
                await authorize();
                target.check();
                if (!record || lease.signal.aborted) throw new VaultError({ code: 'conflict' });
                return record;
              };
              // A lost response must not allow a second redemption of the same revision.
              await lease.beginRedemption(revision);
              const record = await validate();
              const next = await redeem(record.value, lease.signal);
              await validate();
              return (await lease.commit(next, revision)).revision;
            },
            signal,
          );
        },
        async use(authorize, dispatch) {
          await target.recheck();
          await authorize();
          const record = await target.recheck();
          if (!record) throw new VaultError({ code: 'conflict' });
          target.check();
          return dispatch(record.value);
        },
      };
    },
    session(current, assertActive, sessionId) {
      async function snapshot() {
        assertActive();
        const next: VaultSessionIdentity = await current();
        assertActive();
        const id = next?.profile?.id;
        const { generation } = next ?? {};
        if (typeof id !== 'string' || !Number.isSafeInteger(generation)) throw new VaultError({ code: 'invalid' });
        const agent = next.agentProfile;
        if (agent && (typeof agent.key !== 'string' || !agent.key)) throw new VaultError({ code: 'invalid' });
        const user = next.user;
        if (
          user &&
          (typeof user.issuer !== 'string' || typeof user.subject !== 'string' || !user.issuer || !user.subject)
        )
          throw new VaultError({ code: 'invalid' });
        const identity = JSON.stringify([
          id,
          next.profile.key ?? null,
          next.workspaceId ?? null,
          agent ? [agent.key, agent.verified === true] : null,
          user ? [user.issuer, user.subject] : null,
        ]);
        return { id, generation, identity, next };
      }

      async function guard(namespace: string, key: string) {
        const first = await snapshot();
        const { id, generation, identity } = first;
        vaultAddress(id, namespace, key);
        async function check() {
          const next = await snapshot();
          if (next.generation !== generation || next.id !== id || next.identity !== identity)
            throw new VaultError({ code: 'conflict' });
        }
        return { id, generation, check, identity: first.next };
      }

      // The chain is fixed for one identity; recompute only when the identity changes.
      let cached: { identity: string; layers: Promise<ChainStore[]> } | undefined;
      function chainStores(identity: VaultSessionIdentity, identityKey: string) {
        // Whether this host can reach user layers at all is part of the chain's shape.
        const users = options.userVault?.();
        const fingerprint = identityKey + (users ? '\0users' : '');
        if (cached?.identity === fingerprint) return cached.layers;
        const agent = identity.agentProfile;
        const scope: VaultChainScope = {
          environment: { id: identity.profile.id, key: identity.profile.key ?? identity.profile.id },
          profile: agent?.key,
          user: identity.user,
          workspace: identity.workspaceId,
        };
        const layers = vaultChain(scope).then((chain) =>
          // A host with no user-layer service reads no user layers; a host with one fails closed per person.
          chain
            .filter((layer) => layer.owner !== 'user' || users !== undefined)
            .map((layer): ChainStore => {
              // A selected but unverified profile, or a person with no reachable vault, fails closed.
              if (layer.owner === 'profile' && agent?.verified !== true) return { layer, vault: unavailableVault };
              if (layer.owner === 'user') return { layer, vault: users!(identity.user!) ?? unavailableVault };
              return { layer, vault };
            }),
        );
        cached = { identity: fingerprint, layers };
        layers.catch(() => {
          if (cached?.layers === layers) cached = undefined;
        });
        return layers;
      }

      async function locate(namespace: string, key: string, inherit: boolean) {
        const selection = await guard(namespace, key);
        const target = await lookup(vault, selection.id, namespace, key, inherit);
        await selection.check();
        target.check();
        return { id: selection.id, generation: selection.generation, checkSelection: selection.check, ...target };
      }

      /** Reads walk the whole chain. Writes, staging and leases stay on host + current environment. */
      async function resolveChain(namespace: string, key: string) {
        const selection = await guard(namespace, key);
        const fingerprint = (await snapshot()).identity;
        const layers = await chainStores(selection.identity, fingerprint);
        const target = await lookupChain(layers, namespace, key, true);
        await selection.check();
        target.check();
        return target.record;
      }
      const entries = (namespace: string): McpEntries => ({
        get: (key) => resolveChain(namespace, key),
        getOwn: async (key) => (await locate(namespace, key, false)).record,
        async put(key, value, options) {
          const t = await locate(namespace, key, false);
          return t.store.put(t.physical, key, value, {
            expectRevision: options?.expectRevision === undefined ? t.revision : options.expectRevision,
          });
        },
        async delete(key, options) {
          const t = await locate(namespace, key, false);
          if (!t.record && options?.expectRevision === undefined) return;
          await t.store.delete(t.physical, key, { expectRevision: options?.expectRevision ?? t.record!.revision });
        },
      });
      /** The session's current chain plus a check that the identity did not change since it was read. */
      const chain: SessionChain = async () => {
        const first = await snapshot();
        const stores = await chainStores(first.next, first.identity);
        return {
          stores,
          async check() {
            const next = await snapshot();
            if (next.generation !== first.generation || next.identity !== first.identity)
              throw new VaultError({ code: 'conflict' });
          },
        };
      };
      if (sessionId) {
        const live = sessionChains.get(sessionId) ?? new Set();
        live.add(chain);
        sessionChains.set(sessionId, live);
      }
      let servers: (() => readonly { name: string; key: string; url: string }[]) | undefined;
      return {
        chain,
        dispose() {
          if (!sessionId) return;
          const live = sessionChains.get(sessionId);
          live?.delete(chain);
          if (live?.size === 0) sessionChains.delete(sessionId);
        },
        async previewAccounts(target, generation) {
          const before = await snapshot();
          const read = servers;
          if (!read || before.generation !== generation) throw new VaultError({ code: 'unavailable' });
          const list = read();
          if (list.length > 64) throw new VaultError({ code: 'unavailable' });
          const results = [];
          for (const { name, key, url } of list) {
            const unknown = { name, change: 'unknown' as const, inherited: false };
            try {
              const a = await lookup(vault, before.id, OAUTH, key, true);
              const b = await lookup(vault, target, OAUTH, key, true);
              a.check();
              b.check();
              if (!a.record && !b.record) continue;
              const from = a.record && signIn(a.record.value, url);
              const to = b.record && signIn(b.record.value, url);
              if ((a.record && !from) || (b.record && !to)) {
                results.push(unknown);
                continue;
              }
              const change = !from
                ? 'added'
                : !to
                  ? 'removed'
                  : a.sourceId === b.sourceId && a.store === b.store && a.revision === b.revision
                    ? 'same'
                    : !from.subject || !to.subject || from.issuer !== to.issuer
                      ? 'unknown'
                      : from.subject === to.subject
                        ? 'same'
                        : 'different';
              results.push({ name, change, inherited: !!to && b.sourceId !== target } as const);
            } catch {
              // A failed comparison is not evidence of a sign-in change. Keep the other previews
              // and mark only this server unknown without logging potentially sensitive vault errors.
              results.push(unknown);
            }
          }
          if (read !== servers || (await snapshot()).generation !== generation)
            throw new VaultError({ code: 'conflict' });
          return results;
        },
        profile: {
          async get(namespace, key) {
            if (namespace !== VAULT_SECRETS_NAMESPACE) throw new VaultError({ code: 'invalid' });
            return resolveChain(namespace, key);
          },
        },
        mcp: {
          registerPreviewServers(read) {
            servers = read;
            return () => {
              if (servers === read) servers = undefined;
            };
          },
          secrets: entries('mcp.secret'),
          privateConnections: entries('mcp.private'),
          status() {
            assertActive();
            return vault.status();
          },
          async resolve(key) {
            const t = await locate(OAUTH, key, true);
            if (!t.record) return undefined;
            const revision = t.record.revision;
            const previewFallback = async (url: string): Promise<McpFallback | undefined> => {
              if (t.sourceId !== t.id) throw new VaultError({ code: 'denied' });
              const next = await t.afterRemoval();
              await t.checkSelection();
              t.check();
              const { record, holder, holderId, sourceId } = next;
              if (!record) return undefined;
              if (!holderId) throw new VaultError({ code: 'unsupported' });
              const grant = signIn(record.value, url);
              if (!grant) return undefined;
              const { issuer, subject } = grant;
              const metadata = {
                environmentId: sourceId,
                generation: t.generation,
                holder,
                holderId,
                revision: record.revision,
                issuer,
              };
              return subject ? { ...metadata, verifiedIdentity: { issuer, subject } } : metadata;
            };
            return {
              key,
              environmentId: t.sourceId,
              generation: t.generation,
              ...t.identity(),
              record: t.record,
              withLease(operation, signal) {
                return t.leased(
                  t.checkSelection,
                  async (lease) => {
                    // Before provider contact, durably mark this revision as possibly redeemed.
                    await lease.beginRedemption(revision);
                    await t.checkSelection();
                    t.check();
                    if (lease.signal.aborted) throw new VaultError({ code: 'conflict' });
                    let active = true;
                    try {
                      return await operation({
                        signal: lease.signal,
                        async commit(value, expected) {
                          if (!active || expected !== revision) throw new VaultError({ code: 'conflict' });
                          await t.recheck();
                          await t.checkSelection();
                          t.check();
                          if (!active || lease.signal.aborted) throw new VaultError({ code: 'conflict' });
                          active = false;
                          return lease.commit(value, revision);
                        },
                      });
                    } finally {
                      active = false;
                    }
                  },
                  signal,
                );
              },
              previewFallback,
              async remove(expected, review) {
                if (t.id !== t.sourceId) throw new VaultError({ code: 'denied' });
                if (expected !== revision) throw new VaultError({ code: 'conflict' });
                await t.leased(t.checkSelection, async (lease) => {
                  if (review && JSON.stringify(await previewFallback(review.url)) !== JSON.stringify(review.fallback))
                    throw new VaultError({ code: 'conflict' });
                  return lease.remove(revision);
                });
              },
            };
          },
          async stageLogin(key) {
            const t = await locate(OAUTH, key, false);
            const identity = t.identity();
            if (!t.store.withLease) throw new VaultError({ code: 'unsupported' });
            expireStages();
            const token = { id: t.id, expiresAt: Date.now() + STAGE_TTL_MS };
            stages.add(token);
            let scratch: Vault | undefined = createMemoryVault();
            let publishing = false;
            function cancel() {
              stages.delete(token);
              scratch = undefined;
            }
            function activeStage() {
              if (token.expiresAt <= Date.now() || !stages.has(token)) {
                cancel();
                throw new VaultError({ code: 'expired' });
              }
            }
            async function staging() {
              await t.checkSelection();
              t.check();
              if (!scratch || publishing) throw new VaultError({ code: 'conflict' });
              activeStage();
              return scratch;
            }
            return {
              key,
              environmentId: t.id,
              generation: t.generation,
              ...identity,
              expectRevision: t.revision,
              staging: {
                get: async (name) => (await staging()).get(OAUTH, name),
                getOwn: async (name) => (await staging()).get(OAUTH, name),
                put: async (name, value, options) => (await staging()).put(OAUTH, name, value, options),
                delete: async (name, options) => (await staging()).delete(OAUTH, name, options),
              },
              async publish(value) {
                if (!scratch || publishing) throw new VaultError({ code: 'conflict' });
                activeStage();
                publishing = true;
                try {
                  return await t.leased(t.checkSelection, (lease) => {
                    if (!scratch) throw new VaultError({ code: 'conflict' });
                    activeStage();
                    return lease.commit(value, t.revision);
                  });
                } finally {
                  cancel();
                }
              },
              cancel,
            };
          },
        },
      };
    },
  };
}
