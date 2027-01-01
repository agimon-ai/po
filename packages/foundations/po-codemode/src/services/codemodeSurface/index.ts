import type { PoCodemodeAccess, PoCodemodeNamespace, PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoIsolateService } from '@agimon-ai/po-core/platform';

import { readCodemodeMembers, stripCodemodeMembers } from '../codemodeDeclarations';
import { filesDeclarations } from '../filesNamespace';
import { foregroundShell } from '../shellNamespace';

const OWNER = '@agimon-ai/po-codemode';

/** One namespace as a run sees it: the registered identity, its projected view, and what to bind. */
export interface CodemodeSurfaceEntry {
  readonly namespace: PoCodemodeNamespace;
  readonly view: PoCodemodeNamespace;
  /** Exact top-level members to bind (legacy native child projections). */
  readonly names: readonly string[] | undefined;
  /** Dotted member paths to strip from the binding. */
  readonly hidden?: readonly string[];
}

/**
 * The effective access for one member: namespace defaults, overlaid by the longest declared dotted prefix, then by
 * the host-only resolver. Never read from guest-supplied data.
 */
export function resolveMemberAccess(
  namespace: PoCodemodeNamespace,
  memberPath: string,
  args: readonly unknown[] = [],
): PoCodemodeAccess {
  const { members, resolve, ...base } = namespace.access ?? {};
  const segments = memberPath.split('.');
  let member: PoCodemodeAccess | undefined;
  for (let length = segments.length; length > 0 && member === undefined; length -= 1)
    member = members?.[segments.slice(0, length).join('.')];
  let resolved: PoCodemodeAccess | undefined;
  try {
    resolved = resolve?.(memberPath, args);
  } catch {
    // A failed dynamic check must never inherit an optimistic read grant.
    return { caller: 'main' };
  }
  if (resolved?.caller === 'main' || member?.caller === 'main')
    return { ...base, ...member, ...resolved, forkReadonly: undefined };
  return { ...base, ...member, ...resolved };
}

/** The native tool a po-codemode `childTools` member stands for, such as `files.read -> read`. */
export function nativeOperationOf(
  registry: PoCodemodeService,
  namespace: PoCodemodeNamespace,
  memberPath: string,
): string | undefined {
  if (registry.sourceOf?.(namespace) !== OWNER || !namespace.childTools) return undefined;
  if (namespace.name === 'shell') return memberPath === 'bash' ? 'bash' : undefined;
  return namespace.name === 'files' ? memberPath : undefined;
}

/** Read-only `files` members permitted for host-stamped `fork-readonly` callers. */
export const FORK_READONLY_FILES_MEMBERS: readonly string[] = Object.freeze(['read', 'grep', 'find', 'ls']);

type ForkReadonlyExecution = PoHeadlessExecutionContext & {
  readonly forkReadonly?: boolean;
  readonly allowedMembers?: Readonly<Record<string, readonly string[]>>;
};

/** Host-stamped read-only ephemeral fork caller flag translated at the po-codemode boundary. */
export function isForkReadonly(execution: PoHeadlessExecutionContext): boolean {
  return (execution as ForkReadonlyExecution).forkReadonly === true;
}

/** Optional host-stamped namespace-to-member allowlist for `fork-readonly` callers. */
export function forkAllowedMembersOf(
  execution: PoHeadlessExecutionContext,
): Readonly<Record<string, readonly string[]>> | undefined {
  return (execution as ForkReadonlyExecution).allowedMembers;
}

/** Returns true only when `allowedMembers` explicitly lists `memberPath` under `namespaceName`. */
export function forkAllowsMember(
  execution: PoHeadlessExecutionContext,
  namespaceName: string,
  memberPath: string,
): boolean {
  const allowlist = forkAllowedMembersOf(execution);
  if (!allowlist || !Object.hasOwn(allowlist, namespaceName)) return false;
  const members = allowlist[namespaceName];
  return Array.isArray(members) && members.includes(memberPath);
}

/** The host allowlist separately enforces the selected discovery tier. */
export function forkCallerAllowed(access: PoCodemodeAccess): boolean {
  return (
    access.caller === 'any' ||
    access.caller === 'fork-readonly' ||
    access.forkReadonly === true ||
    access.forkReadonly === 'steering'
  );
}

/** Whether the caller may use one member right now. Bounded callers need a native grant or a declarative opt in. */
export function memberAllowed(
  registry: PoCodemodeService,
  namespace: PoCodemodeNamespace,
  memberPath: string,
  execution: PoHeadlessExecutionContext,
): boolean {
  if (registry.isActive?.(namespace, memberPath) === false) return false;
  const fork = isForkReadonly(execution);
  const tools = execution.restrictedTools;
  if (fork) {
    if (execution.caller !== 'child' || !tools || Object.hasOwn(namespace.approval ?? {}, memberPath)) return false;
    const native = nativeOperationOf(registry, namespace, memberPath);
    if (native !== undefined) {
      if (namespace.name !== 'files' || !FORK_READONLY_FILES_MEMBERS.includes(native)) return false;
      const access = resolveMemberAccess(namespace, memberPath);
      if (access.effect !== 'read') return false;
      const allowlist = forkAllowedMembersOf(execution);
      if (allowlist !== undefined && !forkAllowsMember(execution, 'files', native)) return false;
      return (
        namespace.childTools?.includes(native) === true &&
        tools.includes(native) &&
        execution.callerToolNames?.includes(native) !== false &&
        execution.childAllows?.(native) !== false &&
        (execution.childAllowsEffect ? execution.childAllowsEffect('read') : true)
      );
    }
    if (namespace.portable !== true || namespace.access?.childScope === undefined) return false;
    const access = resolveMemberAccess(namespace, memberPath);
    if (!forkCallerAllowed(access)) return false;
    if (access.effect !== 'read') return false;
    if (execution.childAllowsEffect && !execution.childAllowsEffect('read')) return false;
    if (!forkAllowsMember(execution, namespace.name, memberPath)) return false;
    return execution.childAllowsMember?.(`${namespace.name}.${memberPath}`) !== false;
  }
  // Children without a tool allowlist still do not bind main-only or fork-readonly-only members.
  if (!tools) {
    const caller = resolveMemberAccess(namespace, memberPath).caller;
    if (caller === 'fork-readonly') return false;
    return execution.caller !== 'child' || caller !== 'main';
  }
  const native = nativeOperationOf(registry, namespace, memberPath);
  if (native !== undefined)
    return (
      namespace.childTools?.includes(native) === true &&
      tools.includes(native) &&
      execution.callerToolNames?.includes(native) !== false &&
      execution.childAllows?.(native) !== false
    );
  if (namespace.portable !== true || namespace.access?.childScope === undefined) return false;
  if (Object.hasOwn(namespace.approval ?? {}, memberPath)) return false;
  const access = resolveMemberAccess(namespace, memberPath);
  if (access.caller !== 'any') return false;
  // Without an effect ceiling during rollout, only reads reach bounded children.
  const effectAllowed = execution.childAllowsEffect
    ? access.effect !== undefined && execution.childAllowsEffect(access.effect)
    : access.effect === 'read';
  return effectAllowed && execution.childAllowsMember?.(`${namespace.name}.${memberPath}`) !== false;
}

/** Declared member paths the caller may not use, top-most first. */
function hiddenMembers(
  registry: PoCodemodeService,
  namespace: PoCodemodeNamespace,
  execution: PoHeadlessExecutionContext,
  candidates: readonly string[],
): string[] {
  const hidden: string[] = [];
  for (const path of candidates) {
    if (hidden.some((root) => path.startsWith(`${root}.`))) continue;
    if (!memberAllowed(registry, namespace, path, execution)) hidden.push(path);
  }
  return hidden;
}

/**
 * A view of `value` without the dotted `paths`, recursing into nested objects and dropping parents left empty.
 * Uses an empty shadow target, so frozen or proxied bindings keep their invariants and receivers.
 */
export function pruneMembers(value: unknown, paths: readonly string[]): unknown {
  if (paths.length === 0 || value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  const source = value as object;
  const here = new Set(paths.filter((path) => !path.includes('.')));
  const nested = new Map<string, string[]>();
  for (const path of paths) {
    const dot = path.indexOf('.');
    if (dot < 0 || here.has(path.slice(0, dot))) continue;
    const key = path.slice(0, dot);
    nested.set(key, [...(nested.get(key) ?? []), path.slice(dot + 1)]);
  }
  const cache = new Map<string, unknown>();
  const read = (key: string | symbol): unknown => {
    if (typeof key !== 'string') return Reflect.get(source, key);
    if (here.has(key)) return undefined;
    if (!cache.has(key)) {
      const child = Reflect.get(source, key);
      const rest = nested.get(key);
      cache.set(key, rest ? pruneMembers(child, rest) : child);
    }
    return cache.get(key);
  };
  const empty = (key: string | symbol): boolean => {
    if (typeof key !== 'string' || !nested.has(key)) return false;
    const child = read(key);
    return child !== null && typeof child === 'object' && Reflect.ownKeys(child).length === 0;
  };
  const present = (key: string | symbol) =>
    !(typeof key === 'string' && here.has(key)) && !empty(key) && Reflect.has(source, key);
  return new Proxy(typeof value === 'function' ? () => undefined : {}, {
    get: (_target, key) => (present(key) ? read(key) : undefined),
    has: (_target, key) => present(key),
    ownKeys: () => Reflect.ownKeys(source).filter(present),
    getOwnPropertyDescriptor: (_target, key) =>
      present(key) && Object.prototype.propertyIsEnumerable.call(source, key)
        ? { value: read(key), writable: false, enumerable: true, configurable: true }
        : undefined,
    apply: (_target, thisArg, args) => Reflect.apply(source as (...args: unknown[]) => unknown, thisArg, args),
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
}

/** Discovery and binding surfaces for one session's registry. */
export function createCodemodeSurface({
  registry,
  isolate,
  restrictedIsolate,
}: {
  registry: PoCodemodeService;
  isolate: () => PoIsolateService | undefined;
  restrictedIsolate?: () => PoIsolateService | undefined;
}) {
  const visible = (service: Pick<PoIsolateService, 'liveObjects'>, tools?: readonly string[]): PoCodemodeNamespace[] =>
    registry
      .list()
      .filter(
        (namespace) => (service.liveObjects || namespace.portable === true) && namespace.eligible?.(tools) !== false,
      );

  const runner = (execution: PoHeadlessExecutionContext) => {
    if (!execution.restrictedTools && !isForkReadonly(execution)) return isolate();
    const service = restrictedIsolate?.() ?? isolate();
    return service?.liveObjects === false ? service : undefined;
  };

  const projection = (namespace: PoCodemodeNamespace, fields: Partial<PoCodemodeNamespace>): PoCodemodeNamespace =>
    Object.create(Object.getPrototypeOf(namespace), {
      ...Object.getOwnPropertyDescriptors(namespace),
      ...Object.getOwnPropertyDescriptors(fields),
    }) as PoCodemodeNamespace;
  const project = (namespace: PoCodemodeNamespace, hidden: readonly string[]): CodemodeSurfaceEntry =>
    hidden.length === 0
      ? { namespace, view: namespace, names: undefined }
      : {
          namespace,
          view: projection(namespace, { declarations: stripCodemodeMembers(namespace, hidden) }),
          names: undefined,
          hidden,
        };

  // Keep the registered identity for approval rechecks. Only the projected view reaches discovery and the guest.
  const surface = (
    service: Pick<PoIsolateService, 'liveObjects'>,
    execution: PoHeadlessExecutionContext,
  ): CodemodeSurfaceEntry[] => {
    const fork = isForkReadonly(execution);
    const tools = execution.restrictedTools;
    if (fork && (execution.caller !== 'child' || !tools || service.liveObjects)) return [];
    if (!tools)
      return visible(service, execution.callerToolNames).map((namespace) =>
        project(namespace, hiddenMembers(registry, namespace, execution, Object.keys(namespace.access?.members ?? {}))),
      );
    const allows = (name: string) =>
      tools.includes(name) &&
      execution.callerToolNames?.includes(name) !== false &&
      execution.childAllows?.(name) !== false;
    return registry.list().flatMap((namespace): CodemodeSurfaceEntry[] => {
      if (!namespace.portable || service.liveObjects) return [];
      if (registry.sourceOf?.(namespace) === OWNER && (namespace.name === 'shell' || namespace.name === 'files')) {
        if (fork && namespace.name === 'shell') return [];
        const names = (namespace.childTools?.filter(allows) ?? []).filter(
          (name) => !fork || memberAllowed(registry, namespace, name, execution),
        );
        if (namespace.name === 'shell')
          return names.includes('bash') && namespace.eligible?.(tools) === true
            ? [{ namespace, view: projection(namespace, foregroundShell), names: ['bash'] }]
            : [];
        return names.length
          ? [{ namespace, names, view: projection(namespace, { declarations: filesDeclarations(names) }) }]
          : [];
      }
      // Declarative child projection: an explicit child scope and at least one child-allowed member.
      if (namespace.access?.childScope === undefined || namespace.eligible?.(execution.callerToolNames) === false)
        return [];
      // Access metadata can name gated members absent from a child's declarations.
      const paths = new Set(readCodemodeMembers(namespace).map((member) => member.path));
      for (const path of Object.keys(namespace.access.members ?? {})) paths.add(path);
      const hidden = hiddenMembers(registry, namespace, execution, [...paths]);
      const callable = readCodemodeMembers(namespace).filter(
        (member) =>
          member.callable && !hidden.some((root) => member.path === root || member.path.startsWith(`${root}.`)),
      );
      return callable.length > 0 ? [project(namespace, hidden)] : [];
    });
  };

  return { visible, runner, surface };
}
