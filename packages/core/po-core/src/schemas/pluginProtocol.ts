import type { Context } from '@agimon-ai/po-contract/context';
import { type Static, type TSchema, Type } from 'typebox';
import { Check } from 'typebox/value';

import { PoPluginCallError } from '../dataTypes/pluginProtocolErrors';
import { requireCurrentScope, requireCurrentRevisionKey } from '../services/scopeInput';
import type { PoClientMetadata } from './clientMetadata';
import type { PoApiMount, PoApiScope } from './packageApi';
import type { JsonValue } from './sessionProtocol';

const PoPluginHostMountSchema = Type.Union([
  Type.Object({ scope: Type.Literal('host') }, { additionalProperties: false }),
  Type.Object(
    { scope: Type.Literal('workspace'), workspaceId: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { scope: Type.Literal('session'), sessionId: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
]);

export const PoPluginMountSchema = PoPluginHostMountSchema;

/** Validates the mount scope at the boundary. */
export function normalizePoPluginMount<T extends PoApiMount>(mount: T): T {
  requireCurrentScope(mount.scope);
  return mount;
}

export const PoPluginCallSchema = Type.Object(
  {
    mount: PoPluginMountSchema,
    service: Type.String({ minLength: 1 }),
    method: Type.String({ minLength: 1 }),
    input: Type.Unknown(),
  },
  { additionalProperties: false },
);

export type PoPluginCall = Static<typeof PoPluginCallSchema>;

/** The host scope as the po.hub@1 wire spells it. */
export const PO_WIRE_HOST_SCOPE = 'host';
export type PoWireScope = typeof PO_WIRE_HOST_SCOPE | 'workspace' | 'session';

/** The mount as the po.hub@1 wire carries it.  */
export const PoPluginWireMountSchema = Type.Union([
  Type.Object({ scope: Type.Literal(PO_WIRE_HOST_SCOPE) }, { additionalProperties: false }),
  Type.Object(
    { scope: Type.Literal('workspace'), workspaceId: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { scope: Type.Literal('session'), sessionId: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
]);

/** A plugin call as the po.hub@1 wire carries it.  */
export const PoPluginWireCallSchema = Type.Object(
  {
    mount: PoPluginWireMountSchema,
    service: Type.String({ minLength: 1 }),
    method: Type.String({ minLength: 1 }),
    input: Type.Unknown(),
  },
  { additionalProperties: false },
);
export type PoPluginWireMount = Static<typeof PoPluginWireMountSchema>;
export type PoPluginWireCall = Static<typeof PoPluginWireCallSchema>;

/** The wire spelling of a scope. */
export function poScopeToWire(scope: PoApiScope): PoWireScope {
  return requireCurrentScope(scope);
}

/** The scope a wire spelling names. */
export function poScopeFromWire(scope: PoWireScope): PoApiScope {
  return requireCurrentScope(scope);
}

/** A value carrying a `scope` (a composition, a federation operation) with that scope in its wire spelling. */
export function poScopedToWire<T extends { readonly scope: PoApiScope }>(
  value: T,
): Omit<T, 'scope'> & { scope: PoWireScope } {
  return { ...value, scope: poScopeToWire(value.scope) };
}

export function poPluginMountToWire(mount: PoApiMount): PoPluginWireMount {
  return normalizePoPluginMount(mount);
}

export function poPluginMountFromWire(mount: PoPluginWireMount): PoApiMount {
  requireCurrentScope(mount.scope);
  return mount;
}

export function poPluginCallToWire(call: PoPluginCall): PoPluginWireCall {
  return { ...call, mount: poPluginMountToWire(normalizePoPluginMount(call.mount)) };
}

export function poPluginCallFromWire(call: PoPluginWireCall): PoPluginCall {
  return { ...call, mount: poPluginMountFromWire(call.mount) };
}

/** A revision topic or composition key as the wire spells it: host keys are unchanged. */
export function poRevisionKeyToWire(key: string): string {
  return requireCurrentRevisionKey(key);
}

/** A wire revision topic or composition key, `<hostId>/` prefix allowed, with retired keys refused. */
export function poRevisionKeyFromWire(key: string): string {
  return requireCurrentRevisionKey(key);
}

/** Each key of a revision record in its wire spelling. */
export function poRevisionsToWire(revisions: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(revisions).map(([key, value]) => [poRevisionKeyToWire(key), value]));
}

/** Each key of a wire revision record read with `host`. */
export function poRevisionsFromWire(revisions: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(Object.entries(revisions).map(([key, value]) => [poRevisionKeyFromWire(key), value]));
}
export type PoPluginDirection = 'client-to-server' | 'server-to-client';
export interface PoPluginCaller {
  /** Original session registration, only for direct Voice control on this connection. */
  readonly mediaRegistration?: import('./hubChannel').PoHubMediaRegistration;
  /** Host-admitted UI, never derived from client metadata. */
  interactiveChannel?: 'web' | 'phone';
  /** Self-reported connection metadata, not a trusted pairing identity. */
  client?: PoClientMetadata;
  /** Authenticated connection that owns client capabilities and leases. */
  connectionId?: string;
  /** Aborted when the authenticated browser connection closes. Never supplied over the wire. */
  signal?: AbortSignal;
  /** Set by the host protocol from the authenticated connection: the caller owns this host. Never supplied over the wire. */
  hostOwner?: boolean;
  /** Live check for a host owner acting through this interactive connection. */
  canInteract?(sessionId: string): boolean;
  /** Live host-side eligibility for scoped approval calls. Never supplied over the wire. */
  accountRelayApproval?(sessionId: string): boolean;
  /** Transport-verified human caller supplied by the host protocol. Never supplied over the wire. */
  actor?: import('./humanIdentity').HumanActor;
}

/** Transport method shared by all authenticated Po clients. */
export interface PoPluginService {
  invoke(
    call: {
      mount: PoApiMount;
      service: string;
      method: string;
      input: JsonValue;
    },
    context: Context,
  ): Promise<JsonValue>;
}

export interface PoPluginMethod<TInput extends TSchema, TOutput extends TSchema> {
  readonly service: string;
  readonly method: string;
  readonly scope: PoApiScope;
  readonly direction: PoPluginDirection;
  readonly input: TInput;
  readonly output: TOutput;
}

export function definePoPluginMethod<TInput extends TSchema, TOutput extends TSchema>(
  definition: PoPluginMethod<TInput, TOutput>,
): PoPluginMethod<TInput, TOutput> {
  if (!definition.service || !definition.method) throw new Error('Plugin service and method must be named.');
  return definition;
}

export function poPluginMountKey(mount: PoApiMount): string {
  if (!Check(PoPluginMountSchema, mount)) throw new Error('Invalid plugin mount.');
  const exact = normalizePoPluginMount(mount);
  switch (exact.scope) {
    case 'host':
      return 'host';
    case 'workspace':
      return `workspace:${exact.workspaceId}`;
    case 'session':
      return `session:${exact.sessionId}`;
  }
}

export interface PoPluginRegistry {
  register<TInput extends TSchema, TOutput extends TSchema>(
    mount: PoApiMount,
    definition: PoPluginMethod<TInput, TOutput>,
    handler: (input: Static<TInput>, caller: PoPluginCaller) => Static<TOutput> | Promise<Static<TOutput>>,
    /** The registering package; the same package's next generation stacks over its previous one. */
    owner?: string,
  ): () => void;
  invoke(call: unknown, direction: PoPluginDirection, caller?: PoPluginCaller): Promise<unknown>;
  dispose(): void;
}

/** Transport-neutral dispatch, shared by po-transport server services and client capability hosts. */
export function createPoPluginRegistry(): PoPluginRegistry {
  type Entry = {
    definition: PoPluginMethod<TSchema, TSchema>;
    handler: (input: never, caller: PoPluginCaller) => unknown;
    owner: string | undefined;
  };
  // Per key, registrations in arrival order; the newest serves. Only one owner's generations ever stack.
  const handlers = new Map<string, Entry[]>();
  let disposed = false;
  const keyOf = (mount: PoApiMount, service: string, method: string, direction: PoPluginDirection): string =>
    `${poPluginMountKey(mount)}\0${direction}\0${service}\0${method}`;
  return {
    register(mount, definition, handler, owner) {
      if (disposed) throw new Error('Plugin registry is disposed.');
      const exact = normalizePoPluginMount(mount);
      if (exact.scope !== definition.scope)
        throw new Error(`Method '${definition.service}.${definition.method}' requires ${definition.scope} scope.`);
      const key = keyOf(exact, definition.service, definition.method, definition.direction);
      const stack = handlers.get(key) ?? [];
      const holder = stack.at(-1);
      if (holder !== undefined && (owner === undefined || holder.owner !== owner))
        throw new Error(`Plugin method '${definition.service}.${definition.method}' is already mounted.`);
      const entry = { definition, handler, owner } as Entry;
      stack.push(entry);
      handlers.set(key, stack);
      return () => {
        const current = handlers.get(key);
        if (current === undefined) return;
        const rest = current.filter((candidate) => candidate !== entry);
        if (rest.length === 0) handlers.delete(key);
        else handlers.set(key, rest);
      };
    },
    async invoke(value, direction, caller = {}) {
      if (disposed) throw new Error('Plugin registry is disposed.');
      if (typeof value === 'object' && value !== null && 'mount' in value) {
        const mount = value.mount;
        if (typeof mount === 'object' && mount !== null && 'scope' in mount && mount.scope === 'global')
          throw new PoPluginCallError({
            code: 'INVALID_CALL',
            message: "The 'global' scope was renamed to 'host'. Update this client.",
          });
      }
      if (!Check(PoPluginCallSchema, value))
        throw new PoPluginCallError({ code: 'INVALID_CALL', message: 'Invalid plugin call.' });
      const received = value as PoPluginCall;
      const call = { ...received, mount: normalizePoPluginMount(received.mount) };
      const entry = handlers.get(keyOf(call.mount, call.service, call.method, direction))?.at(-1);
      if (!entry)
        throw new PoPluginCallError({
          code: 'METHOD_NOT_FOUND',
          message: `Plugin method '${call.service}.${call.method}' is not mounted at this scope.`,
        });
      if (!Check(entry.definition.input, call.input))
        throw new PoPluginCallError({
          code: 'INVALID_INPUT',
          message: `Invalid input for '${call.service}.${call.method}'.`,
        });
      const output = await entry.handler(call.input as never, caller);
      if (!Check(entry.definition.output, output))
        throw new PoPluginCallError({
          code: 'INVALID_OUTPUT',
          message: `Invalid output from '${call.service}.${call.method}'.`,
        });
      return output;
    },
    dispose() {
      disposed = true;
      handlers.clear();
    },
  };
}

export async function invokePoPluginMethod<TInput extends TSchema, TOutput extends TSchema>(
  transport: (call: PoPluginCall) => Promise<unknown>,
  mount: PoApiMount,
  definition: PoPluginMethod<TInput, TOutput>,
  input: Static<TInput>,
): Promise<Static<TOutput>> {
  if (mount.scope !== definition.scope)
    throw new Error(`Method '${definition.service}.${definition.method}' requires ${definition.scope} scope.`);
  if (!Check(definition.input, input))
    throw new PoPluginCallError({
      code: 'INVALID_INPUT',
      message: `Invalid input for '${definition.service}.${definition.method}'.`,
    });
  const output = await transport({ mount, service: definition.service, method: definition.method, input });
  if (!Check(definition.output, output))
    throw new PoPluginCallError({
      code: 'INVALID_OUTPUT',
      message: `Invalid output from '${definition.service}.${definition.method}'.`,
    });
  return output;
}
