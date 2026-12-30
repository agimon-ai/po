import { Compile, Meta } from 'typebox/schema';

import { MAX_CALENDAR_SUMMARY_LENGTH } from '../../constants/calendar';
import { isCalendarJson } from '../../schemas/calendar';
import type {
  PoLoopLaunchersService,
  LoopInstanceSnapshot,
  LoopLauncherDefinition,
  LoopLauncherRegistration,
  StoppableLoop,
} from '../../schemas/loopLaunchers';
import type { CalendarJson } from '../../types/calendar';

const ACTION_SCHEMA_VALIDATOR = Compile(Meta['https://json-schema.org/draft/2020-12/schema']);

const MAX_ID_LENGTH = 256;
const MAX_GENERATION_LENGTH = 256;
const LAUNCHER_ID_LABEL = 'loop launcher id';
const INSTANCE_ID_LABEL = 'loop instance id';
/** Last C0 control code point and DEL, both rejected in ids. */
const LAST_C0_CONTROL = 0x1f;
const DELETE_CONTROL = 0x7f;
const STATE_STARTING = 'starting' satisfies LoopInstanceSnapshot['state'];
const STATE_RUNNING = 'running' satisfies LoopInstanceSnapshot['state'];
const STATE_STOPPING = 'stopping' satisfies LoopInstanceSnapshot['state'];
const ABORT_EVENT = 'abort';
const LAUNCH_CANCELLED_REASON = 'Loop launch was cancelled.';
const STOP_FAILED_MESSAGE = 'One or more loop instances failed to stop.';
const ACTION_CANCELLED_MESSAGE = 'Loop action was cancelled.';

interface LauncherEntry {
  readonly token: symbol;
  readonly definition: LoopLauncherDefinition;
}

interface InstanceEntry {
  readonly instanceId: string;
  readonly launcher: LauncherEntry;
  readonly abortController: AbortController;
  state: LoopInstanceSnapshot['state'];
  handle?: StoppableLoop;
  unsubscribe?: () => void;
  startedAt?: string;
}

export interface LoopLaunchersDependencies {
  readonly generation: string;
  readonly createInstanceId: () => string;
  readonly timestamp: () => string;
}

function validId(value: string, label: string): string {
  if (typeof value !== 'string') throw new TypeError(`Invalid ${label}.`);
  const normalized = value.trim();
  let hasControl = false;
  for (const character of normalized) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code <= LAST_C0_CONTROL || code === DELETE_CONTROL)) {
      hasControl = true;
      break;
    }
  }
  if (!normalized || normalized.length > MAX_ID_LENGTH || hasControl) throw new Error(`Invalid ${label}.`);
  return normalized;
}

function snapshot(entry: InstanceEntry): LoopInstanceSnapshot {
  return {
    instanceId: entry.instanceId,
    launcherId: entry.launcher.definition.id,
    launcherLabel: entry.launcher.definition.label,
    ...(entry.handle?.label ? { label: entry.handle.label } : {}),
    ...(entry.handle?.detail ? { detail: entry.handle.detail } : {}),
    state: entry.state,
    ...(entry.startedAt ? { startedAt: entry.startedAt } : {}),
  };
}

/** True when a schema points outside itself, which Calendar never fetches. */
function hasRemoteRef(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRemoteRef);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, entry]) =>
      ((key === '$ref' || key === '$dynamicRef') && (typeof entry !== 'string' || !entry.startsWith('#'))) ||
      hasRemoteRef(entry),
  );
}

/** Creates the provider-owned launcher registry for one active Po session. */
export function createPoLoopLaunchersService({
  generation,
  createInstanceId,
  timestamp,
}: LoopLaunchersDependencies): PoLoopLaunchersService {
  if (!generation || generation.length > MAX_GENERATION_LENGTH) {
    throw new TypeError('Po loop launchers require a valid generation.');
  }

  const launchers = new Map<string, LauncherEntry>();
  const instances = new Map<string, InstanceEntry>();
  const actions = new Map<AbortController, symbol>();
  const listeners = new Set<() => void>();
  let registrationSequence = 0;
  let disposed = false;

  const ensureActive = (): void => {
    if (disposed) throw new Error('The Po loop-launchers service is disposed.');
  };
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const stopEntry = async (entry: InstanceEntry, reason?: string): Promise<void> => {
    if (instances.get(entry.instanceId) !== entry || entry.state === STATE_STOPPING) return;
    entry.state = STATE_STOPPING;
    const unsubscribe = entry.unsubscribe;
    entry.unsubscribe = undefined;
    try {
      unsubscribe?.();
    } finally {
      entry.abortController.abort(reason);
      notify();
      try {
        await entry.handle?.stop(reason);
      } finally {
        if (instances.get(entry.instanceId) === entry) instances.delete(entry.instanceId);
        notify();
      }
    }
  };
  /** Attempts every stop before reporting all failures together. */
  const stopEntries = async (entries: readonly InstanceEntry[], reason?: string): Promise<void> => {
    const results = await Promise.allSettled(entries.map((entry) => stopEntry(entry, reason)));
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
    if (errors.length > 0) throw new AggregateError(errors, STOP_FAILED_MESSAGE);
  };
  const abortActions = (token: symbol | undefined, reason: string): void => {
    for (const [controller, owner] of actions) if (token === undefined || owner === token) controller.abort(reason);
  };
  const actionLauncher = (launcherId: string) => {
    const id = validId(launcherId, LAUNCHER_ID_LABEL);
    const launcher = launchers.get(id);
    if (!launcher) throw new Error(`Loop launcher '${id}' is unavailable.`);
    const schema = launcher.definition.actionInputSchema ?? launcher.definition.inputSchema;
    if (!launcher.definition.runOnce || !schema) throw new Error(`Loop launcher '${id}' has no Calendar action.`);
    return { id, launcher, schema };
  };
  const checkAction = async (launcherId: string, input: Readonly<Record<string, CalendarJson>>) => {
    const action = actionLauncher(launcherId);
    let valid: boolean;
    try {
      valid =
        isCalendarJson(input) &&
        ACTION_SCHEMA_VALIDATOR.Check(action.schema) &&
        !hasRemoteRef(action.schema) &&
        Compile(action.schema as Record<string, unknown>).Check(input);
    } catch {
      valid = false;
    }
    if (!valid) throw new Error(`Input does not match loop launcher '${action.id}'.`);
    await action.launcher.definition.validate?.(structuredClone(input));
    return action;
  };
  const service: PoLoopLaunchersService = {
    generation,
    register(definition): LoopLauncherRegistration {
      ensureActive();
      const id = validId(definition.id, LAUNCHER_ID_LABEL);
      if (launchers.has(id)) throw new Error(`Loop launcher '${id}' is already registered.`);
      const token = Symbol(id);
      const entry: LauncherEntry = { token, definition: { ...definition, id } };
      launchers.set(id, entry);
      registrationSequence += 1;
      notify();
      let registrationDisposed = false;
      return Object.freeze({
        id,
        generation: `${generation}:launcher:${registrationSequence}`,
        async dispose(reason = 'Loop launcher disposed.'): Promise<void> {
          if (registrationDisposed) return;
          registrationDisposed = true;
          if (launchers.get(id)?.token !== token) return;
          launchers.delete(id);
          const owned = [...instances.values()].filter((instance) => instance.launcher.token === token);
          try {
            await stopEntries(owned, reason);
          } finally {
            notify();
            abortActions(token, reason);
          }
        },
      });
    },
    listLaunchers() {
      ensureActive();
      return [...launchers.values()]
        .map(({ definition }) => ({
          id: definition.id,
          source: definition.source,
          label: definition.label,
          ...(definition.description ? { description: definition.description } : {}),
          ...(definition.inputSchema ? { inputSchema: definition.inputSchema } : {}),
          ...(definition.actionInputSchema ? { actionInputSchema: definition.actionInputSchema } : {}),
          supportsActions: Boolean(definition.runOnce && (definition.actionInputSchema ?? definition.inputSchema)),
        }))
        .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
    },
    listInstances() {
      ensureActive();
      return [...instances.values()]
        .map(snapshot)
        .sort((left, right) => left.instanceId.localeCompare(right.instanceId));
    },
    async validateAction(launcherId, input) {
      ensureActive();
      await checkAction(launcherId, input);
    },
    async runOnce(launcherId, input, execution) {
      ensureActive();
      execution.signal.throwIfAborted();
      // Checked again at fire time: the launcher or its rules may have changed since the event was saved.
      const { id, launcher } = await checkAction(launcherId, input);
      const controller = new AbortController();
      const forward = () => controller.abort(execution.signal.reason);
      execution.signal.addEventListener(ABORT_EVENT, forward, { once: true });
      actions.set(controller, launcher.token);
      try {
        const result = await launcher.definition.runOnce!(structuredClone(input), {
          eventId: execution.eventId,
          occurrenceId: execution.occurrenceId,
          sessionId: execution.sessionId,
          signal: controller.signal,
        });
        // A replaced or disposed registration never reports a late result.
        if (controller.signal.aborted || disposed || launchers.get(id)?.token !== launcher.token)
          throw new Error(ACTION_CANCELLED_MESSAGE);
        const summary = result && typeof result.summary === 'string' ? result.summary : undefined;
        return summary ? { summary: summary.slice(0, MAX_CALENDAR_SUMMARY_LENGTH) } : {};
      } catch (error) {
        if (controller.signal.aborted) throw new Error(ACTION_CANCELLED_MESSAGE);
        throw error;
      } finally {
        actions.delete(controller);
        execution.signal.removeEventListener(ABORT_EVENT, forward);
      }
    },
    subscribe(listener) {
      ensureActive();
      listeners.add(listener);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        listeners.delete(listener);
      };
    },
    async launch(launcherId, options) {
      ensureActive();
      options?.signal?.throwIfAborted();
      const normalizedLauncherId = validId(launcherId, LAUNCHER_ID_LABEL);
      const launcher = launchers.get(normalizedLauncherId);
      if (!launcher) throw new Error(`Loop launcher '${normalizedLauncherId}' is unavailable.`);
      const instanceId = validId(options?.instanceId ?? createInstanceId(), INSTANCE_ID_LABEL);
      if (instances.has(instanceId)) throw new Error(`Loop instance '${instanceId}' already exists.`);
      const entry: InstanceEntry = {
        instanceId,
        launcher,
        abortController: new AbortController(),
        state: STATE_STARTING,
      };
      const abortSetup = (): void => entry.abortController.abort(options?.signal?.reason);
      options?.signal?.addEventListener(ABORT_EVENT, abortSetup, { once: true });
      instances.set(instanceId, entry);
      notify();
      try {
        if (options?.interactive === false && !launcher.definition.inputSchema) {
          throw new Error(`Loop launcher '${normalizedLauncherId}' requires manual setup in Activity.`);
        }
        const handle = await launcher.definition.launch({
          instanceId,
          signal: entry.abortController.signal,
          ...(options?.input === undefined ? {} : { input: options.input }),
          ...(options?.interactive === undefined ? {} : { interactive: options.interactive }),
        });
        const active = !disposed && instances.get(instanceId) === entry && !entry.abortController.signal.aborted;
        if (!handle) {
          if (instances.get(instanceId) === entry) instances.delete(instanceId);
          notify();
          return undefined;
        }
        if (!active || handle.instanceId !== instanceId) {
          await handle.stop(active ? 'Loop launcher returned a mismatched instance id.' : LAUNCH_CANCELLED_REASON);
          if (instances.get(instanceId) === entry) instances.delete(instanceId);
          notify();
          if (active) throw new Error(`Loop launcher '${normalizedLauncherId}' returned a mismatched instance id.`);
          return undefined;
        }
        entry.handle = handle;
        entry.state = STATE_RUNNING;
        entry.startedAt = timestamp();
        const unsubscribe = handle.subscribe?.(() => {
          if (!disposed && instances.get(instanceId) === entry && entry.state === STATE_RUNNING) notify();
        });
        // A synchronous subscription may stop or dispose its own instance before returning cleanup.
        if (disposed || instances.get(instanceId) !== entry || entry.abortController.signal.aborted) {
          unsubscribe?.();
          await stopEntry(entry, LAUNCH_CANCELLED_REASON);
          return undefined;
        }
        entry.unsubscribe = unsubscribe;
        notify();
        return snapshot(entry);
      } catch (error) {
        const cancelled = entry.abortController.signal.aborted || disposed;
        try {
          if (entry.handle) await stopEntry(entry, 'Loop launch failed.');
        } finally {
          if (instances.get(instanceId) === entry) instances.delete(instanceId);
          notify();
        }
        if (cancelled) return undefined;
        throw error;
      } finally {
        options?.signal?.removeEventListener(ABORT_EVENT, abortSetup);
      }
    },
    async stop(instanceId, reason) {
      ensureActive();
      const entry = instances.get(validId(instanceId, INSTANCE_ID_LABEL));
      if (!entry) return false;
      await stopEntry(entry, reason);
      return true;
    },
    async stopAll(reason) {
      if (disposed && instances.size === 0) return;
      await stopEntries([...instances.values()], reason);
    },
    async dispose(reason = 'Po loop-launchers service disposed.') {
      if (disposed) return;
      disposed = true;
      launchers.clear();
      abortActions(undefined, reason);
      try {
        await stopEntries([...instances.values()], reason);
      } finally {
        listeners.clear();
      }
    },
  };

  return Object.freeze(service);
}
