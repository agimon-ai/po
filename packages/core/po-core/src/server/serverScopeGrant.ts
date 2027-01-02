/**
 * The base `Context` one package generation mounts with: exactly what it injects, plus the generation's own scope,
 * host, package resource reader, path dialect and the host's telemetry. Nothing else of the host's `Context` joins the grant.
 *
 * AVOID:
 * - Adding services here that the plugin did not declare: the grant is the plugin's whole capability set.
 */

import { PO_HOST_CRYPTO_SERVICE } from '@agimon-ai/po-contract';
import type { DiCellFactory } from '@agimon-ai/po-di/transaction';
import { WebSecurityCrypto, type WebSecurityCryptoService } from '@agimon-ai/po-web-security/deviceProof';
import { Context, Path } from 'effect';

import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { PoHeadlessHost, type PoHeadlessHostService } from '../schemas/headless';
import { HOST_CAPABILITY_CONTRACT_NAMES } from '../schemas/hostCapabilityNames';
import { PO_DB_SOURCES_CONTRACT, PO_PACKAGE_RESOURCE_CONTRACT } from '../schemas/hostServiceContracts';
import type { PoApiScope } from '../schemas/packageApi';
import { PO_SERVER_HOST_CONTRACT, type PoServerHostService } from '../schemas/serverPlugin';
import { PO_SERVER_SCOPE_CONTRACT, type PoServerScopeService } from '../schemas/serverScope';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '../schemas/serverTransaction';
import type { AnyPoServiceTag } from '../schemas/serviceTag';
import { defaultPackageResource } from '../services/packageResource';
import { registryGrant } from '../services/transactionRegistry';
import { canonical, guardHostService, readable } from './serverScopeAccess';
import { requiredInjections } from './serverScopeDependency';
import { depth, GENERATION_SERVICES, mountInjections } from './serverScopeSupport';

const scopeWebSecurityCrypto = new WeakMap<object, WebSecurityCryptoService>();

export function setScopeWebSecurityCrypto(scope: object, value: WebSecurityCryptoService | undefined): void {
  if (value === undefined) scopeWebSecurityCrypto.delete(scope);
  else scopeWebSecurityCrypto.set(scope, value);
}

export function resolveScopeWebSecurityCrypto(ancestry: Iterable<object>): WebSecurityCryptoService | undefined {
  for (const scope of ancestry) {
    const value = scopeWebSecurityCrypto.get(scope);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function generationGrant(input: {
  readonly cellFactory?: DiCellFactory;
  readonly tags: readonly ReturnType<typeof canonical>[];
  readonly injected: ReadonlyMap<string, number>;
  readonly agent: PoHeadlessHostService | undefined;
  readonly scopeView: PoServerScopeService;
  readonly host: PoServerHostService;
  /** The private database-sources grant, only for the host database provider itself. */
  readonly dbSources: unknown;
  readonly path: Path.Path | undefined;
  readonly ancestry?: Iterable<object>;
  readonly open?: () => boolean;
  readonly telemetry: Context.Context<never>;
}): Context.Context<never> {
  const { agent, scopeView } = input;
  let base = Context.empty() as Context.Context<unknown>;
  for (const tag of input.tags) {
    if (!input.injected.has(tag.name)) continue;
    const value = tag.name === PoHeadlessHost.key ? agent : scopeView.resolve(tag);
    base = Context.add(base, tag as Context.Key<unknown, unknown>, value);
  }
  // The owner's agent view stays readable through `Effect.serviceOption` without `inject`, so a package
  // that also serves agentless (API-only) sessions mounts there and still reaches the agent when present.
  if (agent !== undefined) base = Context.add(base, PoHeadlessHost, agent);
  if (input.cellFactory) base = Context.add(base, PO_TRANSACTION_FACTORY_CONTRACT, registryGrant(input.cellFactory));
  if (input.dbSources !== undefined) base = Context.add(base, PO_DB_SOURCES_CONTRACT, input.dbSources as never);
  base = Context.add(base, PO_SERVER_SCOPE_CONTRACT, scopeView);
  base = Context.add(base, PO_SERVER_HOST_CONTRACT, input.host);
  base = Context.add(
    base,
    PO_PACKAGE_RESOURCE_CONTRACT,
    scopeView.resolve(PO_PACKAGE_RESOURCE_CONTRACT) ?? defaultPackageResource,
  );
  if (input.path !== undefined) base = Context.add(base, Path.Path, input.path);
  if (input.injected.has(PO_HOST_CRYPTO_SERVICE) && input.ancestry !== undefined && input.open !== undefined) {
    const raw = resolveScopeWebSecurityCrypto(input.ancestry);
    if (raw !== undefined) base = Context.add(base, WebSecurityCrypto, guardHostService(raw, input.open));
  }
  // Only the host's tracer and logger join the grant; the generation borrows them and never closes the exporter.
  return Context.merge(base, input.telemetry) as Context.Context<never>;
}

/** Validates and filters optional host capabilities declared for a level, excluding required tags. */
export function admitOptionalHostTags(
  required: readonly ReturnType<typeof canonical>[],
  declared: readonly AnyPoServiceTag[] | undefined,
  allowed: (tag: ReturnType<typeof canonical>) => boolean,
): readonly ReturnType<typeof canonical>[] {
  const requiredIds = new Set(required.map((tag) => tag.name));
  const optional = (declared ?? [])
    .map(canonical)
    .filter((tag) => !GENERATION_SERVICES.has(tag.name) && !requiredIds.has(tag.name));
  for (const tag of optional) {
    if (!HOST_CAPABILITY_CONTRACT_NAMES.has(tag.name) || !allowed(tag))
      throw new Error('Unauthorized injection of ' + tag.name);
  }
  return optional;
}

/** Resolves required injections (failing or deferring if missing) and available optional host capabilities. */
export function resolveMountInjections(
  required: readonly ReturnType<typeof canonical>[],
  optional: readonly ReturnType<typeof canonical>[],
  restoring: boolean,
  boundVersion: (name: string, id: string) => number | undefined,
):
  | { readonly injected: Map<string, number>; readonly grantedTags: readonly ReturnType<typeof canonical>[] }
  | undefined {
  const injected = new Map<string, number>();
  for (const tag of required) {
    const version = boundVersion(tag.name, tag.po.id);
    if (version === undefined) {
      if (restoring) throw new Error('Missing dependency during restore: ' + tag.name);
      return undefined;
    }
    injected.set(tag.po.id, version);
  }
  const grantedTags = [...required];
  for (const tag of optional) {
    const version = boundVersion(tag.name, tag.po.id);
    if (version === undefined) continue;
    injected.set(tag.po.id, version);
    grantedTags.push(tag);
  }
  return { injected, grantedTags };
}

export function admitMountTags(
  name: string,
  plugin: PoEffectServerPlugin,
  level: PoApiScope,
  trusted: boolean,
  staticRoot: boolean,
  hasSession: boolean,
  media: boolean,
  edges?: ReturnType<import('./sessionMounts').SessionMounts['dependencies']>,
) {
  const tags =
    edges?.declared ??
    mountInjections(plugin, level)
      .map(canonical)
      .filter((tag) => !GENERATION_SERVICES.has(tag.name));
  const canInject = (tag: ReturnType<typeof canonical>) =>
    readable(tag, name, level, trusted || (tag.name === 'po/db-scoped' && staticRoot), hasSession, media) &&
    depth(tag.scope) <= depth(level);
  for (const tag of tags) if (!canInject(tag)) throw new Error('Unauthorized injection of ' + tag.name);
  const required = edges?.required ?? requiredInjections(plugin, level, tags);
  const optionalHostTags = admitOptionalHostTags(required, plugin.optionalHostCapabilities?.[level], canInject);
  return { tags: required, optionalHostTags };
}
