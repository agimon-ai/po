import type {
  PoCodemodeNamespace,
  PoCodemodeRegistration,
  PoCodemodeScriptSource,
  PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import type { PoHeadlessCondition } from '@agimon-ai/po-core/headless';
import { createTransactionRegistry, type DiCellFactory } from '@agimon-ai/po-core/serverTransaction';

import { readCodemodeMembers } from '../codemodeDeclarations';
import { assertCodemodeNamespaceName, codemodeGuide } from '../codemodePolicy';

/** Dot-separated segments without whitespace, so names such as `my-server.create-issue` can be gated. */
const MEMBER_PATH = /^[^.\s]+(?:\.[^.\s]+)*$/u;

/** A gated member that cannot be gated must fail at registration, not run ungated. */
function assertApproval(source: string, namespace: PoCodemodeNamespace): void {
  for (const [path, policy] of Object.entries(namespace.approval ?? {})) {
    const valid =
      MEMBER_PATH.test(path) &&
      (policy?.requirement === 'ask' || policy?.requirement === 'human') &&
      typeof policy.describe === 'function' &&
      (policy.applies === undefined || typeof policy.applies === 'function');
    if (!valid) {
      throw new Error(
        `Code-mode namespace "${namespace.name}" from ${source} declares an invalid approval for "${path}": ` +
          'use a dotted member path with requirement "ask" or "human" and a describe function.',
      );
    }
  }
  for (const path of namespace.sync ?? []) {
    if (typeof path !== 'string' || !MEMBER_PATH.test(path) || Object.hasOwn(namespace.approval ?? {}, path))
      throw new Error(
        `Code-mode namespace "${namespace.name}" from ${source} declares an invalid synchronous member path "${String(path)}".`,
      );
  }
}
/** Access paths must be gateable member paths, and a guest facade cannot hide members it may still expose. */
function assertAccess(source: string, namespace: PoCodemodeNamespace): void {
  const members = namespace.access?.members ?? {};
  for (const [path, access] of Object.entries(members)) {
    if (!MEMBER_PATH.test(path))
      throw new Error(
        `Code-mode namespace "${namespace.name}" from ${source} declares an invalid access member path "${path}".`,
      );
    if (
      namespace.guestSource !== undefined &&
      (access?.when !== undefined || access?.caller === 'main' || access?.caller === 'fork-readonly')
    )
      throw new Error(
        `Code-mode namespace "${namespace.name}" from ${source} cannot combine guestSource with member stripping for "${path}".`,
      );
  }
}

/** The member's own condition: the longest declared dotted prefix of `memberPath`. */
function memberWhen(namespace: PoCodemodeNamespace, memberPath: string): PoHeadlessCondition | undefined {
  const members = namespace.access?.members;
  if (!members) return undefined;
  const segments = memberPath.split('.');
  for (let length = segments.length; length > 0; length -= 1) {
    const access = members[segments.slice(0, length).join('.')];
    if (access) return access.when;
  }
  return undefined;
}

/**
 * The session's namespaces and script folders, in registration order. One name per session; one source's
 * registrations of a name stack, because an atomic reload registers the replacement before the retiring
 * generation withdraws, so the newest is visible and withdrawing it restores the one beneath.
 */
export function createCodemodeRegistry(options?: {
  cellFactory?: DiCellFactory;
  isActive?: (source: string) => boolean;
  /** Whether a condition matches the committed selection. Absent: any `when` fails closed. */
  matches?: (when: PoHeadlessCondition) => boolean;
  boundedAvailable?: () => boolean;
  operations?: PoCodemodeService['operations'];
}) {
  type Entry = { source: string; namespace: PoCodemodeNamespace };
  type Registry = PoCodemodeService & { refresh(): void };
  const initial = {
    stacks: new Map<string, Entry[]>(),
    scripts: new Set<PoCodemodeScriptSource>(),
    listeners: new Set<() => void>(),
    activation: new Map<string, { matched: boolean; generation: number }>(),
  };
  const notifyListeners = (snapshot: typeof initial): void => {
    for (const listener of snapshot.listeners) listener();
  };
  const matches = (when: PoHeadlessCondition | undefined): boolean =>
    when === undefined || (options?.matches?.(when) ?? false);
  return createTransactionRegistry<typeof initial, Registry>(
    options?.cellFactory,
    initial,
    (state) => {
      const notify = (): void => {
        if (!state.staged) notifyListeners(state.read());
      };
      const topOf = (name: string) => state.read().stacks.get(name)?.at(-1);
      const live = (entry: { source: string; namespace: PoCodemodeNamespace } | undefined): boolean =>
        entry !== undefined && (options?.isActive?.(entry.source) ?? true) && matches(entry.namespace.when);
      const observe = (name: string): { matched: boolean; generation: number } => {
        const now = live(topOf(name));
        const prior = state.read().activation.get(name);
        if (prior?.matched === now) return prior;
        // Same-source reloads keep bound members. Only reactivation after a gap bumps generation.
        const next = { matched: now, generation: prior ? prior.generation + Number(now) : 0 };
        state.update((current) => ({ ...current, activation: new Map(current.activation).set(name, next) }));
        return next;
      };
      const active = () =>
        [...state.read().stacks.values()]
          .map((stack) => stack.at(-1)!)
          .filter((entry) => observe(entry.namespace.name).matched);
      const refresh = (): boolean => {
        const { activation, stacks } = state.read();
        let changed = false;
        for (const [name, prior] of activation) {
          const before = prior.matched;
          if (observe(name).matched !== before) changed = true;
        }
        for (const name of stacks.keys()) {
          if (activation.has(name)) continue;
          observe(name);
          changed = true;
        }
        return changed;
      };
      return {
        register(source: string, namespace: PoCodemodeNamespace): PoCodemodeRegistration {
          assertCodemodeNamespaceName(namespace.name);
          assertApproval(source, namespace);
          assertAccess(source, namespace);
          const taken = topOf(namespace.name);
          if (taken && taken.source !== source) {
            throw new Error(
              `Code-mode namespace "${namespace.name}" from ${source} is already registered by ${taken.source}.`,
            );
          }
          const entry = { source, namespace };
          const name = namespace.name;
          state.update((current) => ({
            ...current,
            stacks: new Map(current.stacks).set(name, [...(current.stacks.get(name) ?? []), entry]),
          }));
          observe(name);
          notify();
          return {
            dispose: () => {
              if (state.aborted) return;
              const stack = state.read().stacks.get(name);
              if (!stack?.includes(entry)) return;
              const remaining = stack.filter((item) => item !== entry);
              state.update((current) => {
                const stacks = new Map(current.stacks);
                if (remaining.length) stacks.set(name, remaining);
                else stacks.delete(name);
                return { ...current, stacks };
              });
              if (stack.at(-1) !== entry) return;
              observe(namespace.name);
              notify();
            },
          };
        },
        list: () => active().map((entry) => entry.namespace),
        sourceOf(namespace) {
          return state
            .read()
            .stacks.get(namespace.name)
            ?.find((entry) => entry.namespace === namespace)?.source;
        },
        isActive(namespace, memberPath, boundGeneration) {
          const stack = state.read().stacks.get(namespace.name);
          // Disposed, or the name now belongs to a different registration lineage.
          if (!stack?.some((entry) => entry.namespace === namespace)) return false;
          const top = topOf(namespace.name);
          if (!top) return false;
          const activation = observe(namespace.name);
          if (!activation.matched || (boundGeneration !== undefined && activation.generation !== boundGeneration))
            return false;
          return memberPath === undefined || matches(memberWhen(top.namespace, memberPath));
        },
        generationOf(namespace) {
          if (
            !state
              .read()
              .stacks.get(namespace.name)
              ?.some((entry) => entry.namespace === namespace)
          )
            return undefined;
          return observe(namespace.name).generation;
        },
        refresh() {
          if (refresh()) notify();
        },
        entries: () =>
          active().map(({ source, namespace }) => ({
            source,
            name: namespace.name,
            summary: namespace.summary,
            declarations: namespace.declarations,
            guide: codemodeGuide(namespace),
            ...(namespace.equivalentService && { equivalentService: namespace.equivalentService }),
            portable: namespace.portable === true,
            ...(namespace.childTools ? { childTools: [...namespace.childTools] } : {}),
            ...(namespace.usesServices === undefined ? {} : { usesServices: [...namespace.usesServices] }),
            ...(namespace.when === undefined ? {} : { when: namespace.when }),
            ...(namespace.access === undefined ? {} : { access: namespace.access }),
            members: readCodemodeMembers(namespace),
          })),
        membersOf: (source) => readCodemodeMembers(source),
        registerScripts(_source: string, entry: PoCodemodeScriptSource): PoCodemodeRegistration {
          const owned: PoCodemodeScriptSource = {
            domain: entry.domain,
            directory: entry.directory,
            ...(entry.localOnly === true || entry.boundaryOnly === true ? { localOnly: true } : {}),
            ...(entry.boundaryOnly === true ? { boundaryOnly: true } : {}),
          };
          state.update((current) => ({ ...current, scripts: new Set(current.scripts).add(owned) }));
          notify();
          return {
            dispose: () => {
              if (state.aborted || !state.read().scripts.has(owned)) return;
              state.update((current) => {
                const scripts = new Set(current.scripts);
                scripts.delete(owned);
                return { ...current, scripts };
              });
              notify();
            },
          };
        },
        listScripts: () => [...state.read().scripts],
        ...(options?.boundedAvailable ? { boundedAvailable: options.boundedAvailable } : {}),
        ...(options?.operations ? { operations: options.operations } : {}),
        subscribe(listener: () => void): () => void {
          state.update((current) => ({ ...current, listeners: new Set(current.listeners).add(listener) }));
          return () => {
            if (!state.aborted)
              state.update((current) => {
                const listeners = new Set(current.listeners);
                listeners.delete(listener);
                return { ...current, listeners };
              });
          };
        },
      };
    },
    (current, previous) => {
      if (
        current.stacks !== previous.stacks ||
        current.scripts !== previous.scripts ||
        current.activation !== previous.activation
      )
        notifyListeners(current);
    },
  );
}
