import { PO_FILE_WATCH_SERVICE, PO_VAULT_KEY_FILES_SERVICE, PO_WORKSPACE_CACHE_SERVICE } from '@agimon-ai/po-contract';
import { snapshotServiceContract } from '@agimon-ai/po-contract/serverContract';
import { WEB_SECURITY_CRYPTO_SERVICE, WebSecurityCrypto } from '@agimon-ai/po-web-security/deviceProof';
import { Context } from 'effect';

import { HOST_CAPABILITY_CONTRACT_NAMES } from '../schemas/hostCapabilityNames';
import { hostContributionExclusive, PO_HOST_SERVICES_SERVICE, type PoHostServices } from '../schemas/hostServices';
import type { PoApiContext, PoApiScope } from '../schemas/packageApi';
import type { PoServerScopeService, PoServiceBindingMetadata, PoServiceContract } from '../schemas/serverScope';
import type { HostRegistries } from '../services/hostRegistries/type';
import type { PoGenerationGate } from './generationGate';
import { guardHostCapability, ownUntilWithdrawal, sessionMediaTarget } from './serverScopeAccessHost';
import { nameOfContract, scopeOfContract, type AnyContract } from './serverScopeSupport';

export const voice = '@agimon-ai/po-voice';
// Native capabilities require a declared injection, including through the package scope view.
const hostCapabilities = HOST_CAPABILITY_CONTRACT_NAMES;
const mediaServices = new Set(['po/host-media-release', 'po/desktop-revocation']);
const vault = '@agimon-ai/po-vault';
const environment = '@agimon-ai/po-environment';
const mcp = '@agimon-ai/po-mcp';
// Projected handles cannot be republished as ordinary contracts, even after withdrawal.
const grants = new WeakSet<object>();
// Kept private to core, detached from the public owner record a plugin can mutate.
export const trustedStorageOwners = new WeakSet<PoServiceBindingMetadata>();
/** Direct host roots can use their own schema, without inheriting private vault grants. */
export const staticDbOwners = new WeakSet<PoServiceBindingMetadata>();

function protectGrant(grant: object) {
  grants.add(grant);
  for (const method of Object.values(grant)) if (typeof method === 'function') grants.add(method);
  return grant;
}
const rules = new Map<string, { scope: PoApiScope; provider: string | null; consumer: string | null }>([
  ['po/db-scoped', { scope: 'host', provider: '@agimon-ai/po-db', consumer: null }],
  ['po/vault', { scope: 'host', provider: vault, consumer: vault }],
  ['po/vault-account', { scope: 'host', provider: vault, consumer: vault }],
  ['po/vault-member', { scope: 'host', provider: vault, consumer: vault }],
  ['po/vault-broker', { scope: 'host', provider: vault, consumer: environment }],
  ['po/vault-environments', { scope: 'host', provider: environment, consumer: vault }],
  ['po/environment-catalog', { scope: 'host', provider: environment, consumer: environment }],
  ['po/environment-profile', { scope: 'session', provider: environment, consumer: '@agimon-ai/po-profile' }],
  ['po/environment-mcp', { scope: 'session', provider: environment, consumer: mcp }],
  ['po/environment-mcp-admin', { scope: 'host', provider: environment, consumer: mcp }],
  ['po/plugin-vault', { scope: 'host', provider: vault, consumer: null }],
  ['po/plugin-environment-vault', { scope: 'host', provider: vault, consumer: null }],
  // Layered plugin vaults: session code reaches every layer, workspace code the workspace and host layers.
  ['po/session-plugin-vault', { scope: 'host', provider: vault, consumer: null }],
  ['po/workspace-plugin-vault', { scope: 'host', provider: vault, consumer: null }],
  ['po/environment', { scope: 'session', provider: environment, consumer: null }],
  ...Array.from(hostCapabilities, (name) => [name, { scope: 'host', provider: null, consumer: null }] as const),
  [PO_VAULT_KEY_FILES_SERVICE, { scope: 'host', provider: null, consumer: vault }],
  ...Array.from(mediaServices, (name) => [name, { scope: 'host', provider: null, consumer: voice }] as const),
  [PO_HOST_SERVICES_SERVICE, { scope: 'host', provider: null, consumer: null }],
  ['po/browser-capacity', { scope: 'host', provider: null, consumer: null }],
  [PO_FILE_WATCH_SERVICE, { scope: 'host', provider: null, consumer: null }],
  [PO_WORKSPACE_CACHE_SERVICE, { scope: 'workspace', provider: null, consumer: null }],
]);

// Coordinator grants are injected directly, never resolved or published by a package.
function coordinatorGrant(name: string): boolean {
  return name === 'po/db-sources' || name === 'po/transaction-factory' || name === WEB_SECURITY_CRYPTO_SERVICE;
}

const databaseServices = new Set(['po/db-scoped', 'po/db', 'po/db-status', 'po/db-readiness']);
const privateServices = new Set([
  'po/server-scope',
  'po/server-host',
  'po/headless-host',
  'po/provider-auth',
  'po/delegation-authority',
  'po/mcp-status',
  'po/workflow-profile-admission',
  'po/db-adapter',
]);
export function isProtectedServiceName(name: string): boolean {
  return privateServices.has(name) || rules.has(name) || coordinatorGrant(name) || databaseServices.has(name);
}

// Outer roots are leased by descendants, but grants must be obtained again at each level.
export const withoutScopeGrants = Context.omit(
  ...Array.from(rules.keys(), (name) => Context.Service<unknown>(name)),
  WebSecurityCrypto,
);

export function guardHostService<T>(raw: T, active: () => boolean): T {
  return guardHostCapability(raw, active, grants) as T;
}

// A service object already published under a protected identity cannot be re-exported as an ordinary service.
export function checkAlias(names: WeakMap<object, string>, name: string, value: unknown): void {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return;
  if (
    grants.has(value) ||
    Object.values(Object.getOwnPropertyDescriptors(value)).some((field) => grants.has(field.value))
  )
    throw new Error('Protected service alias: ' + name);
  const prior = names.get(value);
  if (prior === undefined) names.set(value, name);
  else if (prior !== name && (isProtectedServiceName(name) || isProtectedServiceName(prior)))
    throw new Error('Protected service alias: ' + name);
}

// Snapshot plugin-owned tags before either authorizing or retaining them across a callback.
export function canonical(contract: AnyContract) {
  const name = nameOfContract(contract);
  const scope = scopeOfContract(contract);
  if (
    typeof name !== 'string' ||
    ('key' in contract && contract.key !== name) ||
    (typeof contract !== 'function' && 'name' in contract && contract.name !== name) ||
    ('scope' in contract && contract.scope !== scope)
  )
    throw new Error('Inconsistent service contract alias.');
  const description =
    'description' in contract ? contract.description : 'po' in contract ? contract.po.description : undefined;
  return snapshotServiceContract({ name, scope, ...(description ? { description } : {}) });
}

export function checkProvider(contract: PoServiceContract<unknown>, metadata: PoServiceBindingMetadata): void {
  const rule = rules.get(contract.name);
  if (
    databaseServices.has(contract.name) &&
    metadata.owner.kind !== 'host' &&
    (metadata.owner.packageName !== '@agimon-ai/po-db' || contract.scope !== 'host')
  )
    throw new Error('Unauthorized database provider: ' + contract.name);
  if (coordinatorGrant(contract.name)) throw new Error('Unauthorized provider for ' + contract.name);
  if (!rule) return;
  const { owner } = metadata;
  const host =
    owner.kind === 'host' && (rule.provider === null || rule.provider === vault || contract.name === 'po/db-scoped');
  if (
    contract.scope !== rule.scope ||
    (!host && !(owner.kind === 'package' && rule.provider !== null && owner.packageName === rule.provider))
  )
    throw new Error('Unauthorized provider for ' + contract.name);
}

export function readable(
  contract: PoServiceContract<unknown>,
  caller: string | null,
  level: PoApiScope,
  trustedStorage: boolean,
  hasSessionContext: boolean,
  mediaGranted = false,
): boolean {
  const rule = rules.get(contract.name);
  if (contract.name === 'po/db' || contract.name === 'po/db-readiness') return false;
  // The mount authenticates this reserved package before injection, including static host roots.
  if (contract.name === 'po/db-adapter')
    return caller === '@agimon-ai/po-db' && level === 'host' && contract.scope === 'host';
  if (contract.name === 'po/db-scoped' && !trustedStorage) return false;
  if (coordinatorGrant(contract.name) || (rule?.scope === 'session' && level !== 'session')) return false;
  return (
    !rule ||
    (caller !== null &&
      rule.scope === contract.scope &&
      (!mediaServices.has(contract.name) || mediaGranted) &&
      (rule.consumer === null || rule.consumer === caller) &&
      (contract.name !== 'po/plugin-vault' || trustedStorage) &&
      (contract.name !== 'po/plugin-environment-vault' ||
        (trustedStorage && (level === 'host' || (level === 'session' && hasSessionContext)))) &&
      (contract.name !== 'po/session-plugin-vault' || (trustedStorage && level === 'session' && hasSessionContext)) &&
      (contract.name !== 'po/workspace-plugin-vault' ||
        (trustedStorage && (level === 'workspace' || (level === 'session' && hasSessionContext)))) &&
      !(contract.name === 'po/environment-mcp-admin' && level === 'session') &&
      !(contract.name === PO_WORKSPACE_CACHE_SERVICE && level === 'host'))
  );
}

// These contracts are records of methods. Check on invocation (including detached methods)
// and before returning asynchronous results. Records of secret data are not capabilities.
function guardCapability(service: unknown, active: () => boolean, mediaSession?: string | null): unknown {
  if (!service || typeof service !== 'object') return service;
  const check = () => {
    if (!active()) throw new Error('Service access expired.');
  };
  return Object.fromEntries(
    Object.entries(service).map(([key, field]) => {
      if (typeof field !== 'function') {
        const nested = ['profile', 'mcp', 'secrets', 'privateConnections', 'staging', 'settings'].includes(key);
        return [key, nested ? guardCapability(field, active) : field];
      }
      return [
        key,
        (...args: unknown[]) => {
          // Giving access back must still work once it has ended, or a closing session leaves its registration behind.
          if (key === 'dispose' && args.length === 0 && mediaSession === undefined)
            return Reflect.apply(field, service, []) as unknown;
          check();
          if (mediaSession !== undefined) {
            args[0] = sessionMediaTarget(args[0], mediaSession);
            check();
          }
          if (key === 'pluginStorage' && typeof args[1] === 'function') {
            const bind = args[1];
            args[1] = async () => {
              check();
              const binding: unknown = await bind();
              check();
              return guardCapability(binding, active);
            };
          }
          if ((key === 'withLock' || key === 'withSharedLock') && typeof args[1] === 'function') {
            const operation = args[1];
            args[1] = (signal: AbortSignal, locked?: object) => {
              check();
              return locked
                ? operation(signal, protectGrant(guardCapability(locked, active) as object))
                : operation(signal);
            };
          }
          if (key === 'withLease' && typeof args[0] === 'function') {
            const operation = args[0];
            args[0] = (lease: unknown) => {
              check();
              return operation(guardCapability(lease, active));
            };
          }
          const authIndex = key === 'stageCredential' ? 1 : 0;
          const authorize = args[authIndex];
          if ((key === 'stageCredential' || key === 'use' || key === 'refresh') && typeof authorize === 'function') {
            args[authIndex] = async () => {
              check();
              await authorize();
              check();
            };
          }
          if ((key === 'use' || key === 'refresh') && typeof args[1] === 'function') {
            const dispatch = args[1];
            args[1] = (...values: unknown[]) => {
              check();
              return dispatch(...values);
            };
          }
          const deliver = (result: unknown) => {
            check();
            if (key === 'pluginStorage') return protectGrant(guardCapability(result, active) as object);
            return [
              'session',
              'stageLogin',
              'stageCredential',
              'resolve',
              'credential',
              'ownerStore',
              'forTarget',
            ].includes(key)
              ? guardCapability(result, active)
              : result;
          };
          const result: unknown = Reflect.apply(field, service, args);
          return result instanceof Promise ? result.then(deliver) : deliver(result);
        },
      ];
    }),
  );
}

export interface SessionContext {
  readonly sessionId: string;
  readonly workspaceId: string;
}

export function storageSession(level: PoApiScope, context?: PoApiContext): SessionContext | undefined {
  if (level !== 'session' || !context) return undefined;
  const { sessionId, workspaceId } = context;
  return typeof sessionId === 'string' && sessionId.trim() && typeof workspaceId === 'string' && workspaceId.trim()
    ? { sessionId, workspaceId }
    : undefined;
}

/** The workspace a workspace-level package runs for, so workspace plugin vaults can bind it. */
export function storageWorkspace(level: PoApiScope, context?: PoApiContext): { workspaceId: string } | undefined {
  if (level !== 'workspace' || !context) return undefined;
  const { workspaceId } = context;
  return typeof workspaceId === 'string' && workspaceId.trim() ? { workspaceId } : undefined;
}

const PLUGIN_VAULTS = new Set([
  'po/plugin-vault',
  'po/plugin-environment-vault',
  'po/session-plugin-vault',
  'po/workspace-plugin-vault',
]);

interface CallerFactory {
  forCaller(
    packageName: string,
    isActive: () => boolean,
    own: PoServerScopeService['own'],
    context?: Partial<SessionContext> & { readonly level: PoApiScope },
  ): unknown;
}

interface OfferingRegistry {
  register(...args: [...Parameters<PoHostServices['register']>, gate?: PoGenerationGate]): () => void;
}

/** Apply the same grants to a mounted generation and an elected host activation. */
export function packageScope(
  scope: PoServerScopeService,
  metadata: PoServiceBindingMetadata,
  open: () => boolean,
  version: ((name: string) => unknown) | undefined,
  own: PoServerScopeService['own'],
  sessionContext?: SessionContext,
  site: 'package' | 'activation' = 'package',
  gate?: PoGenerationGate,
  media?: { readonly injected: ReadonlyMap<string, number>; readonly sessionId?: string },
  workspaceContext?: { readonly workspaceId: string },
  injected?: ReadonlyMap<string, number>,
): PoServerScopeService {
  const caller = metadata.owner.kind === 'package' ? metadata.owner.packageName : null;
  const canRead = (tag: PoServiceContract<unknown>) =>
    (!hostCapabilities.has(tag.name) || injected?.has(tag.name) === true) &&
    !(site === 'activation' && tag.name === PO_HOST_SERVICES_SERVICE) &&
    readable(
      tag,
      caller,
      scope.level,
      trustedStorageOwners.has(metadata) || (tag.name === 'po/db-scoped' && staticDbOwners.has(metadata)),
      sessionContext !== undefined,
      site === 'package' && media?.injected.has(tag.name) === true,
    );
  let cache: Map<string, { version: unknown; value: unknown }> | undefined;
  // Activation sites supply only a service view. Watch each protected binding once so even
  // a rebind of the same object expires the previous grant.
  let revisions: Map<string, number> | undefined;
  function activationVersion(name: string, level: PoApiScope): number {
    const versions = (revisions ??= new Map());
    if (!versions.has(name)) {
      versions.set(name, 0);
      own(
        scope.follow({ name, scope: level }, () => () => {
          versions.set(name, (versions.get(name) ?? 0) + 1);
        }),
      );
    }
    return versions.get(name) ?? 0;
  }
  function project<T>(name: string, raw: T): T {
    const rule = rules.get(name);
    if (!rule) return raw;
    const revisionOf = () => (version ? version(name) : activationVersion(name, rule.scope));
    const revision = revisionOf();
    const prior = cache?.get(name);
    if (prior && prior.version === revision) return prior.value as T;
    const active = () => open() && canRead({ name, scope: rule.scope }) && revisionOf() === revision;
    let value: unknown;
    if (name === 'po/db-scoped') {
      if (!caller || typeof raw !== 'function' || !active()) throw new Error('Invalid scoped database grant');
      const factory = raw as (ownerPackage: string) => Promise<object>;
      const pending = factory(caller).then((namespace) => {
        if (!active()) throw new Error('Database grant expired');
        return protectGrant(guardCapability(namespace, active) as object);
      });
      // A follower may be disposed before awaiting its handle. Keep the original rejection for consumers.
      void pending.catch(() => undefined);
      value = pending;
    } else if (hostCapabilities.has(name) && name !== 'po/host-registries') {
      const registries = { name: 'po/host-registries', scope: 'host' } as const;
      const observeSpawn =
        name === 'po/host-runtime' && caller && canRead(registries)
          ? (handle: unknown) => {
              if (!canRead(registries)) return;
              scope
                .resolve<HostRegistries>(registries)
                ?.observeSpawn?.(caller, { level: scope.level, ...workspaceContext, ...sessionContext }, handle);
            }
          : undefined;
      value = guardHostCapability(raw, active, grants, observeSpawn);
    } else if (mediaServices.has(name)) {
      const session =
        scope.level === 'host' ? undefined : scope.level === 'session' ? (media?.sessionId ?? null) : null;
      value = protectGrant(guardCapability(raw, active, session) as object);
    } else if (name === PO_HOST_SERVICES_SERVICE) {
      const registry: PoHostServices = {
        register(owner, contribution) {
          if (
            !active() ||
            scope.level === 'session' ||
            owner.scope !== scope.level ||
            contribution.packageName !== caller
          )
            throw new Error('Unauthorized host contribution.');
          const withdraw = (raw as OfferingRegistry).register(
            owner,
            {
              packageName: caller,
              exclusive: hostContributionExclusive(contribution),
              activate: contribution.activate.bind(contribution),
            },
            metadata,
            gate,
          );
          own(withdraw);
          return withdraw;
        },
      };
      value = registry;
    } else if (PLUGIN_VAULTS.has(name)) {
      const factory = raw as CallerFactory;
      if (!caller || !trustedStorageOwners.has(metadata) || typeof factory?.forCaller !== 'function')
        throw new Error('Invalid plugin vault factory.');
      const projected = factory.forCaller(caller, active, own, {
        level: scope.level,
        ...workspaceContext,
        ...sessionContext,
      });
      if (!projected || typeof projected !== 'object' || 'forCaller' in projected)
        throw new Error('Invalid plugin vault projection.');
      value = protectGrant(guardCapability(projected, active) as object);
    } else if (name === PO_FILE_WATCH_SERVICE || name === 'po/host-registries') {
      const factory = raw as CallerFactory;
      if (!caller || typeof factory?.forCaller !== 'function') throw new Error('Invalid scoped service factory.');
      const projected = factory.forCaller(caller, active, ownUntilWithdrawal(scope, name, active, own), {
        level: scope.level,
        ...workspaceContext,
        ...sessionContext,
      });
      if (!projected || typeof projected !== 'object' || 'forCaller' in projected)
        throw new Error('Invalid scoped service projection.');
      value = protectGrant(projected);
    } else if (name === PO_WORKSPACE_CACHE_SERVICE) {
      const factory = raw as CallerFactory;
      if (!caller || typeof factory?.forCaller !== 'function') throw new Error('Invalid workspace cache factory.');
      const projected = factory.forCaller(caller, active, own, { level: scope.level, ...sessionContext });
      if (!projected || typeof projected !== 'object' || 'forCaller' in projected || 'close' in projected)
        throw new Error('Invalid workspace cache projection.');
      value = protectGrant(guardCapability(projected, active) as object);
    } else if (name === 'po/environment') {
      const factory = raw as CallerFactory;
      if (!caller || typeof factory?.forCaller !== 'function') throw new Error('Invalid environment factory.');
      value = factory.forCaller(caller, active, own);
      if (!value || 'forCaller' in Object(value)) throw new Error('Invalid environment projection.');
    } else {
      value = guardCapability(raw, active);
      if (
        name === 'po/vault-broker' &&
        value &&
        typeof value === 'object' &&
        'pluginStorage' in value &&
        typeof value.pluginStorage === 'function'
      )
        grants.add(value.pluginStorage);
    }
    if (value && typeof value === 'object') grants.add(value);
    (cache ??= new Map()).set(name, { version: revision, value });
    return value as T;
  }
  function followProjected<T>(
    mode: 'follow' | 'followLeased' | 'followDeferredDestructive',
    contract: PoServiceContract<T>,
    attach: (value: T) => (() => void) | void,
  ): () => void {
    const tag = canonical(contract) as PoServiceContract<T>;
    if (!open() || !canRead(tag)) return () => undefined;
    // Install the expiry watcher first so a rebind cannot deliver the previous projection.
    if (!version && rules.has(tag.name)) activationVersion(tag.name, tag.scope);
    const deliver = (raw: T) => (open() && canRead(tag) ? attach(project(tag.name, raw)) : undefined);
    let stop: () => void;
    if (mode === 'followDeferredDestructive') {
      if (scope.followDeferredDestructive === undefined)
        throw new Error(`Scope at '${scope.level}' does not support followDeferredDestructive for '${tag.name}'.`);
      stop = scope.followDeferredDestructive(tag, deliver);
    } else if (mode === 'followLeased') {
      stop = scope.followLeased === undefined ? scope.follow(tag, deliver) : scope.followLeased(tag, deliver);
    } else {
      stop = scope.follow(tag, deliver);
    }
    own(stop);
    return stop;
  }
  return {
    ...scope,
    owner: { ...metadata.owner },
    own,
    async provide(contract, value) {
      const tag = canonical(contract);
      if (!open()) throw new Error('The package scope has ended.');
      checkProvider(tag, metadata);
      return scope.provide(tag, value);
    },
    resolve<T>(contract: PoServiceContract<T>) {
      const tag = canonical(contract);
      if (!open() || !canRead(tag)) return undefined;
      const raw = scope.resolve<T>(tag as PoServiceContract<T>);
      return raw === undefined ? undefined : project(tag.name, raw);
    },
    follow: (contract, attach) => followProjected('follow', contract, attach),
    followLeased: (contract, attach) => followProjected('followLeased', contract, attach),
    followDeferredDestructive: (contract, attach) => followProjected('followDeferredDestructive', contract, attach),
  };
}
