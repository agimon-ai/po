import {
  globalPoConfigPath,
  parsePoConfig,
  PO_PLANNING_MODE_LIMITS,
  repositoryPoConfigPath,
  writePoConfigValuesAsync,
  type PlanningModeDefinition,
  type PoConfigEdit,
} from '@agimon-ai/po-config';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Deferred, Effect, Result, Semaphore } from 'effect';

import { PlanModesError } from '../../dataTypes/planModesErrors';
import type { PlanModeEntry, PlanModeLayer, PlanModeScope, PlanModesView } from '../../types/planModes';
import { planIo, planTry, runPlan, type PlanInvocation, planRefusal } from '../planEffects';
import type {
  PlanModeFiles,
  PlanModePrograms,
  PlanModeRemoval,
  PlanModes,
  PlanModesChange,
  PlanModeSave,
  PlanModesRuntime,
} from './type';

/**
 * The host-wide copy of every loaded plan mode list, bound by the host root and resolved by session roots
 * through `po/server-scope`, so a write from Settings or `planAdmin` reaches every session's picker.
 */
export const PLAN_MODES_CONTRACT = defineServiceContract<PlanModes>()('po/plan-modes', {
  scope: 'host',
  description: 'The host-wide plan mode lists, shared so Settings and planAdmin writes reach every session picker.',
});

/** Session hosts with a separate settings authority observe but never edit its host layer. */
export const PLAN_OWNER_SETTINGS = defineServiceContract<{
  onChange(listener: () => Promise<void>): () => void;
}>()('po/plan-owner-settings', { scope: 'host', description: 'Notifications from the host plan settings owner.' });

const MODES_KEY_PATH = ['modes', 'planning', 'modes'] as const;

interface Sources {
  readonly host: ReturnType<PlanModesRuntime['hostConfig']>;
  readonly workspace: ReturnType<PlanModesRuntime['workspaceConfig']>;
}
function sources(runtime: PlanModesRuntime, files: PlanModeFiles): Sources {
  return {
    host: runtime.hostConfig(),
    workspace: files.workspace === undefined ? undefined : runtime.workspaceConfig(),
  };
}
interface Entry {
  readonly files: PlanModeFiles;
  // The host must not pin a session through its workspace config resolver.
  source: Sources;
  globalLayer?: string;
  value?: PlanModesView;
  pending?: Deferred.Deferred<PlanModesView>;
  sequence: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const readLayer = Effect.fnUntraced(function* (runtime: Sources, files: PlanModeFiles, file: string) {
  const source = file === files.host ? runtime.host : runtime.workspace;
  if (!source) return yield* Effect.fail(planRefusal('Plan mode settings are unavailable.'));
  const { path, text, settings } = yield* planIo(() => source.read());
  if (path !== file) return yield* Effect.fail(planRefusal('Plan mode settings belong to another scope.'));
  return { file, hash: text === undefined ? '' : sha256(text), modes: settings.modes?.planning?.modes ?? {} };
});

const readGlobal = (runtime: Sources) =>
  planIo(() => {
    const host = runtime.host;
    if (!host) throw planRefusal('Host settings are unavailable.');
    return host.global();
  });

function merged(
  globalModes: PlanModeLayer['modes'],
  host: PlanModeLayer,
  workspace: PlanModeLayer | undefined,
): PlanModesView {
  // A later layer replaces a mode in place, so an override keeps the position of what it replaces.
  const byId = new Map<string, PlanModeEntry>();
  for (const [id, definition] of Object.entries(globalModes))
    byId.set(id, { ...definition, id, scope: 'global', overridesHost: false });
  for (const [id, definition] of Object.entries(host.modes))
    byId.set(id, { ...definition, id, scope: 'host', overridesHost: false });
  for (const [id, definition] of Object.entries(workspace?.modes ?? {}))
    byId.set(id, { ...definition, id, scope: 'workspace', overridesHost: byId.has(id) });
  const all = [...byId.values()];
  return {
    modes: all.slice(0, PO_PLANNING_MODE_LIMITS.count),
    host,
    ...(workspace ? { workspace } : {}),
    hidden: all.slice(PO_PLANNING_MODE_LIMITS.count).map((mode) => mode.id),
  };
}

const readView = Effect.fnUntraced(function* (runtime: Sources, files: PlanModeFiles, globalLayer: string) {
  const globalModes = yield* planTry(
    () => parsePoConfig(globalLayer, 'Global settings', { lenient: true }).config.modes?.planning?.modes ?? {},
  );
  const host = yield* readLayer(runtime, files, files.host);
  return merged(
    globalModes,
    host,
    files.workspace === undefined ? undefined : yield* readLayer(runtime, files, files.workspace),
  );
});

export function planModeFiles(runtime: PlanModesRuntime): PlanModeFiles {
  const host = globalPoConfigPath(runtime.homeDirectory, runtime.environment, runtime.path);
  if (runtime.workspaceRoot === undefined) return { host };
  const workspace = repositoryPoConfigPath(runtime.workspaceRoot, runtime.environment, runtime.path);
  // A session rooted at Po's home reads its config file as the host layer only.
  return workspace === host ? { host } : { host, workspace };
}

/** Runs the config parser over one definition, so the rules live in po-config alone. */
export function validatePlanModeDefinition(
  id: string,
  definition: PlanningModeDefinition,
  file: string,
): PlanningModeDefinition {
  const document = { modes: { planning: { modes: { [id]: definition } } } };
  // JSON is YAML, and the strict parser refuses unknown entry keys, bad ids and reserved ids.
  const parsed = (() => {
    try {
      return parsePoConfig(JSON.stringify(document), file).modes?.planning?.modes?.[id];
    } catch (error) {
      throw new PlanModesError({ message: errorText(error), status: 400 });
    }
  })();
  if (!parsed) throw new PlanModesError({ message: `Plan mode '${id}' is not valid.`, status: 400 });
  return parsed;
}

function fileFor(files: PlanModeFiles, scope: PlanModeScope): string {
  if (scope === 'host') return files.host;
  if (files.workspace === undefined)
    throw new PlanModesError({ message: 'This place has no workspace config.', status: 400 });
  return files.workspace;
}

/** `shared` is false for the copy a session builds when its host provides none. */
export function createPlanModes(
  shared: boolean,
  invocation?: PlanInvocation,
  ownerManaged = false,
): PlanModes & { refreshHost(): Promise<void> } {
  const entries = new Map<string, Entry>();
  const listeners = new Set<(change: PlanModesChange) => void>();
  const permits = Semaphore.makeUnsafe(4);
  const keyOf = (files: PlanModeFiles, runtime: PlanModesRuntime) =>
    JSON.stringify([files.host, files.workspace, runtime.environment.PO_SESSION_MEMBER]);

  const load = Effect.fnUntraced(function* (runtime: Sources, entry: Entry, force: boolean) {
    const sequence = ++entry.sequence;
    const globalLayer = yield* Effect.result(readGlobal(runtime));
    const previous = entry.value;
    if (!force && previous && (Result.isFailure(globalLayer) || globalLayer.success === entry.globalLayer))
      return previous;
    const result = Result.isFailure(globalLayer)
      ? Result.fail(globalLayer.failure)
      : yield* Effect.result(readView(runtime, entry.files, globalLayer.success));
    const next: PlanModesView = Result.isSuccess(result)
      ? result.success
      : {
          ...(previous ?? { modes: [], host: { file: entry.files.host, hash: '', modes: {} }, hidden: [] }),
          error: errorText(result.failure),
        };
    if (entry.sequence !== sequence) return entry.value ?? next;
    entry.value = next;
    if (Result.isSuccess(globalLayer)) entry.globalLayer = globalLayer.success;
    return next;
  });
  const beginLoad = Effect.fnUntraced(function* (entry: Entry, force: boolean) {
    const source = entry.source;
    const pending = Deferred.makeUnsafe<PlanModesView>();
    entry.pending = pending;
    return yield* load(source, entry, force).pipe(
      Effect.onExit((exit) => {
        if (entry.pending === pending) delete entry.pending;
        return Deferred.done(pending, exit);
      }),
    );
  });
  const view = Effect.fnUntraced(function* (runtime: PlanModesRuntime) {
    const files = planModeFiles(runtime);
    const key = keyOf(files, runtime);
    const existing = entries.get(key);
    if (existing?.pending) return yield* Deferred.await(existing.pending);
    const source = sources(runtime, files);
    const entry: Entry = existing ?? { files, source, sequence: 0 };
    entry.source = source;
    entries.set(key, entry);

    return yield* beginLoad(entry, false);
  });
  const refresh = Effect.fnUntraced(function* (change: PlanModesChange) {
    const affected = [...entries.values()].filter((entry) =>
      change.scope === 'host' ? entry.files.host === change.file : entry.files.workspace === change.file,
    );
    yield* Effect.forEach(
      affected,
      (entry) => {
        return permits.withPermits(1)(beginLoad(entry, true)).pipe(Effect.asVoid);
      },
      { concurrency: 4, discard: true },
    );
    for (const listener of listeners) listener(change);
  });
  const written = Effect.fnUntraced(function* (runtime: PlanModesRuntime, change: PlanModesChange) {
    yield* refresh(change);
    const current = yield* view(runtime);
    return { view: current, active: current.error === undefined };
  });
  const unavailable = (error: Error) =>
    new PlanModesError({ message: 'Po could not read the plan modes: ' + error.message, status: 503 });
  const checkWrite = (scope: PlanModeScope) =>
    ownerManaged && scope === 'host'
      ? Effect.fail(
          new PlanModesError({
            message: 'Ask an owner or admin to edit host modes in Settings > Plan modes.',
            status: 403,
          }),
        )
      : Effect.void;
  const save = Effect.fnUntraced(function* (runtime: PlanModesRuntime, change: PlanModeSave) {
    yield* checkWrite(change.scope);
    const files = planModeFiles(runtime);
    const file = yield* planTry(() => fileFor(files, change.scope));
    const definition = yield* planTry(() => validatePlanModeDefinition(change.id, change.definition, file));
    // Counted on a fresh read: the cached list may predate a hand edit.
    const source = sources(runtime, files);
    const fresh = yield* readGlobal(source).pipe(
      Effect.flatMap((globalLayer) => readView(source, files, globalLayer)),
      Effect.mapError(unavailable),
    );
    const known = fresh.modes.some((mode) => mode.id === change.id) || fresh.hidden.includes(change.id);
    if (!known && fresh.modes.length + fresh.hidden.length >= PO_PLANNING_MODE_LIMITS.count)
      return yield* Effect.fail(
        new PlanModesError({
          message: `Po keeps at most ${PO_PLANNING_MODE_LIMITS.count} custom plan modes.`,
          status: 400,
        }),
      );
    const base = [...MODES_KEY_PATH, change.id];
    const edits: PoConfigEdit[] = [
      { keyPath: [...base, 'label'], value: definition.label },
      { keyPath: [...base, 'description'], value: definition.description },
      { keyPath: [...base, 'brief'], value: definition.brief },
    ];
    yield* planIo(() =>
      writePoConfigValuesAsync(runtime.fs, file, edits, BACKGROUND_CONTEXT, {
        path: runtime.path,
        expectedHash: change.expectedHash,
        scope: change.scope === 'workspace' ? 'repository' : 'host',
      }),
    );
    return yield* written(runtime, { scope: change.scope, file });
  });
  const remove = Effect.fnUntraced(function* (runtime: PlanModesRuntime, change: PlanModeRemoval) {
    yield* checkWrite(change.scope);
    const file = yield* planTry(() => fileFor(planModeFiles(runtime), change.scope));
    const files = planModeFiles(runtime);
    const layer = yield* readLayer(sources(runtime, files), files, file).pipe(Effect.mapError(unavailable));
    if (!(change.id in layer.modes))
      return yield* Effect.fail(
        new PlanModesError({ message: `There is no ${change.scope} plan mode named '${change.id}'.`, status: 404 }),
      );
    yield* planIo(() =>
      writePoConfigValuesAsync(runtime.fs, file, [{ keyPath: [...MODES_KEY_PATH, change.id] }], BACKGROUND_CONTEXT, {
        path: runtime.path,
        expectedHash: change.expectedHash,
        scope: change.scope === 'workspace' ? 'repository' : 'host',
      }),
    );
    return yield* written(runtime, { scope: change.scope, file });
  });
  const reload = Effect.fnUntraced(function* (runtime: PlanModesRuntime, scope?: PlanModeScope) {
    const files = planModeFiles(runtime);
    const entry = entries.get(keyOf(files, runtime));
    if (entry) entry.source = sources(runtime, files);
    else yield* view(runtime);
    if (scope !== 'workspace') yield* refresh({ scope: 'host', file: files.host });
    if (scope !== 'host' && files.workspace !== undefined)
      yield* refresh({ scope: 'workspace', file: files.workspace });
    return yield* view(runtime);
  });
  return {
    shared,
    programs: { view, save, remove, reload },
    refreshHost() {
      const files = new Set([...entries.values()].map((entry) => entry.files.host));
      return runPlan(
        Effect.forEach(files, (file) => refresh({ scope: 'host', file }), { discard: true }),
        invocation,
      );
    },
    files: planModeFiles,
    view: (runtime) => runPlan(view(runtime), invocation),
    save: (runtime, change) => runPlan(save(runtime, change), invocation),
    remove: (runtime, change) => runPlan(remove(runtime, change), invocation),
    reload: (runtime, scope) => runPlan(reload(runtime, scope), invocation),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Older host bindings and standalone test ports expose only the Promise ABI. */
export function modePrograms(service: PlanModes): PlanModePrograms {
  return (
    service.programs ?? {
      view: (runtime) => planIo(() => service.view(runtime)),
      save: (runtime, change) => planIo(() => service.save(runtime, change)),
      remove: (runtime, change) => planIo(() => service.remove(runtime, change)),
      reload: (runtime, scope) => planIo(() => service.reload(runtime, scope)),
    }
  );
}
