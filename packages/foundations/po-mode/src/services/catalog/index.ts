import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import type { PoExtensionContext, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PoProtocolError } from '@agimon-ai/po-core/protocol';
import {
  createTransactionRegistry,
  type DiCellFactory,
  type getSessionModeLifecycle,
} from '@agimon-ai/po-core/serverTransaction';
import { Cause, type Context, Effect, Exit } from 'effect';

import { ModeOperationError } from '../../dataTypes/ModeOperationError';
import {
  MODE_ACTION_TIMEOUT_MS,
  MODE_CATALOG_SOURCE,
  MODE_ERROR_CODE,
  MODE_MAX_RECORDS,
  type ModeActionDescriptor,
  type ModeDescriptor,
  type ModeActionRequest,
  type ModeActionResponse,
  type ModeCatalogService,
  type ModeCatalogSnapshot,
  type ModeOwnerDefinition,
  type ModeOwnerHandle,
  type ModeRecord,
  type ModeRegistrationRef,
  type ModeSessionKind,
} from '../../schemas/mode';
import { modeKey, validateModeActionArguments, validateModeDefinition } from '../validation';

export interface ModeCatalogHostOptions<ExtensionContext extends PoExtensionContext = PoExtensionContext> {
  sessionKind: ModeSessionKind;
  context: ExtensionContext;
  cellFactory?: DiCellFactory;
  runExit?: Context.Service.Shape<typeof PoInvocation>['runExit'];
  lifecycle?: Pick<ReturnType<typeof getSessionModeLifecycle>, 'active' | 'runAction' | 'actionAborted'>;
  actionTimeoutMs?: number;
  flushProjection?(): Promise<void>;
  restoreSnapshot?: ModeCatalogSnapshot;
  onRestorationError?(error: unknown): void;
  routeInvocation?(
    request: ModeActionRequest,
    requesterSource: string,
    invoke: () => Promise<ModeActionResponse>,
  ): Promise<ModeActionResponse>;
}

interface CatalogState {
  readonly owners: Map<string, ActiveOwner>;
  readonly stagedListeners?: Set<() => void>;
}

interface ActiveOwner {
  restore(): void;
  readonly token: symbol;
  readonly definition: ModeOwnerDefinition<PoExtensionContext>;
  record: ModeRecord;
  readonly operations: Map<AbortController, string>;
}

interface PendingOperation {
  readonly requesterSource: string;
  readonly request: ModeActionRequest;
  readonly promise: Promise<ModeActionResponse>;
}

function protocolError(code: string, message: string, retryable = false): PoProtocolError {
  return new PoProtocolError({ code, message, retryable });
}

function registrationRef(record: ModeRecord): ModeRegistrationRef {
  return {
    source: record.descriptor.source,
    id: record.descriptor.id,
    ownerGeneration: record.ownerGeneration,
    registrationId: record.registrationId,
  };
}

function sameRegistration(record: ModeRecord, ref: ModeRegistrationRef): boolean {
  return (
    record.descriptor.source === ref.source &&
    record.descriptor.id === ref.id &&
    record.ownerGeneration === ref.ownerGeneration &&
    record.registrationId === ref.registrationId
  );
}

function signature(action: ModeActionDescriptor): string {
  const parameters = action.parameters
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((parameter) => {
      const base = [parameter.name, parameter.kind, parameter.required];
      switch (parameter.kind) {
        case 'boolean':
          return base;
        case 'string':
          return [...base, parameter.minLength ?? 0, parameter.maxLength];
        case 'number':
          return [...base, parameter.integer ?? false, parameter.minimum, parameter.maximum];
        case 'enum':
          return [...base, parameter.choices.map(({ value }) => value).sort()];
      }
    });
  return JSON.stringify([action.id, action.transition ?? action.id, action.contexts.toSorted(), parameters]);
}

function signatures(descriptor: ModeDescriptor): Map<string, string> {
  return new Map(descriptor.actions.map((action) => [action.id, signature(action)]));
}

function sameRequest(left: ModeActionRequest, right: ModeActionRequest): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function abortError(signal: AbortSignal): PoProtocolError {
  const timeout = signal.reason === 'mode-timeout';
  return protocolError(
    timeout ? MODE_ERROR_CODE.actionTimeout : MODE_ERROR_CODE.actionAborted,
    timeout ? 'Mode action timed out.' : 'Mode action was aborted.',
    timeout,
  );
}

async function runAbortable<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  runExit: Context.Service.Shape<typeof PoInvocation>['runExit'],
): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  const exit = await runExit(
    Effect.tryPromise({
      try: () => operation,
      catch: (cause) => new ModeOperationError({ cause }),
    }),
    { signal },
  );
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) throw abortError(signal);
  const error = Cause.squash(exit.cause);
  throw error instanceof ModeOperationError ? error.cause : error;
}

export function createModeCatalogHost<ExtensionContext extends PoExtensionContext>(
  options: ModeCatalogHostOptions<ExtensionContext>,
): ModeCatalogService {
  const generation = `${MODE_CATALOG_SOURCE}:${crypto.randomUUID()}`;
  const actionTimeoutMs = options.actionTimeoutMs ?? MODE_ACTION_TIMEOUT_MS;
  const activeByMode = new Map<string, string>();
  const pending = new Map<string, PendingOperation>();
  const listeners = new Set<() => void>();
  const restoreTimers = new Set<ReturnType<typeof setTimeout>>();
  const restoreRecords = new Map<string, ModeRecord>(
    (options.restoreSnapshot?.modes ?? [])
      .filter(({ state }) => state.activation === 'active' || state.activation === 'activating')
      .map((record) => [modeKey(record.descriptor), structuredClone(record)]),
  );
  let revision = 0;
  let disposed = false;

  const notify = (): void => {
    revision += 1;
    for (const listener of listeners) listener();
  };

  return createTransactionRegistry<CatalogState, ModeCatalogService>(
    options.cellFactory,
    { owners: new Map() },
    (registry) => {
      const owners = () => registry.read().owners;
      const stagedListeners = new Set<() => void>();
      const snapshot = (): ModeCatalogSnapshot => ({
        hostGeneration: generation,
        revision,
        modes: [...owners().values()]
          .map(({ record }) => structuredClone(record))
          .toSorted(
            (left, right) =>
              left.descriptor.order - right.descriptor.order ||
              left.descriptor.source.localeCompare(right.descriptor.source) ||
              left.descriptor.id.localeCompare(right.descriptor.id),
          ),
      });

      const invokeOwner = async (
        owner: ActiveOwner,
        request: ModeActionRequest,
        controller: AbortController,
        clientMetadata?: PoClientMetadata,
        mediaRegistration?: PoHubMediaRegistration,
      ): Promise<ModeActionResponse> => {
        const { signal } = controller;
        if (signal.aborted) throw abortError(signal);
        if (
          disposed ||
          options.lifecycle?.active() === false ||
          owners().get(modeKey(request.mode)) !== owner ||
          !sameRegistration(owner.record, request.mode)
        ) {
          throw protocolError(MODE_ERROR_CODE.staleRegistration, 'Mode registration is stale.');
        }
        const action = owner.record.descriptor.actions.find(({ id }) => id === request.actionId);
        const availability = owner.record.state.actions.find(({ id }) => id === request.actionId);
        if (!action) {
          throw protocolError(MODE_ERROR_CODE.actionNotFound, `Mode action '${request.actionId}' was not found.`);
        }
        if (!availability?.enabled) {
          throw protocolError(
            MODE_ERROR_CODE.actionDisabled,
            availability?.disabledReason ?? `Mode action '${request.actionId}' is disabled.`,
          );
        }
        if (!action.contexts.includes(options.sessionKind)) {
          throw protocolError(
            MODE_ERROR_CODE.unsupportedContext,
            `Action '${action.id}' is unavailable in ${options.sessionKind} sessions.`,
          );
        }
        validateModeActionArguments(action, request.arguments);
        try {
          const execute = async () => {
            owner.operations.set(controller, request.actionId);
            try {
              return await owner.definition.handleAction(request.actionId, structuredClone(request.arguments), {
                context: options.context,
                operationId: request.operationId,
                sessionKind: options.sessionKind,
                signal,
                ...(mediaRegistration === undefined ? {} : { mediaRegistration }),
                ...(clientMetadata === undefined ? {} : { clientMetadata }),
              });
            } finally {
              // Keep the publication fence until the handler settles, even after timeout.
              owner.operations.delete(controller);
            }
          };
          const operation = options.lifecycle ? options.lifecycle.runAction(signal, execute) : execute();
          if (!options.runExit) throw new Error('Mode runtime is unavailable.');
          const result = await runAbortable(operation, signal, options.runExit);
          const current = owners().get(modeKey(owner.record.descriptor));
          if (disposed || current !== owner) {
            throw protocolError(MODE_ERROR_CODE.staleRegistration, 'Mode owner was replaced.');
          }
          return {
            operationId: request.operationId,
            catalogRevision: revision,
            mode: structuredClone(owner.record),
            ...(result?.switchId ? { switchId: result.switchId } : {}),
            ...(result?.message ? { message: result.message } : {}),
          };
        } catch (error) {
          if (signal.aborted) throw abortError(signal);
          if (error instanceof PoProtocolError) throw error;
          owner.definition.onError?.(error);
          throw protocolError(MODE_ERROR_CODE.ownerFailed, error instanceof Error ? error.message : String(error));
        }
      };

      const invoke = (
        request: ModeActionRequest,
        requesterSource: string,
        signal?: AbortSignal,
        clientMetadata?: PoClientMetadata,
        mediaRegistration?: PoHubMediaRegistration,
      ): Promise<ModeActionResponse> => {
        if (disposed || registry.staged || options.lifecycle?.active() === false) {
          return Promise.reject(protocolError(MODE_ERROR_CODE.sessionReplaced, 'Mode catalog is disposed.'));
        }
        const key = modeKey(request.mode);
        const owner = owners().get(key);
        if (!owner) return Promise.reject(protocolError(MODE_ERROR_CODE.modeNotFound, 'Mode is unavailable.'));
        if (!sameRegistration(owner.record, request.mode)) {
          return Promise.reject(protocolError(MODE_ERROR_CODE.staleRegistration, 'Mode registration is stale.'));
        }
        if (signal?.aborted) return Promise.reject(abortError(signal));
        const terminal = pending.get(request.operationId);
        if (terminal) {
          if (terminal.requesterSource !== requesterSource || !sameRequest(terminal.request, request)) {
            return Promise.reject(protocolError(MODE_ERROR_CODE.registrationConflict, 'Mode operation id was reused.'));
          }
          return terminal.promise;
        }
        if (activeByMode.has(key)) {
          return Promise.reject(protocolError(MODE_ERROR_CODE.modeBusy, 'Mode already has an active action.'));
        }

        const controller = new AbortController();
        const onAbort = (): void => controller.abort(signal?.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => controller.abort('mode-timeout'), actionTimeoutMs);
        activeByMode.set(key, request.operationId);
        const direct = () => invokeOwner(owner, request, controller, clientMetadata, mediaRegistration);
        const promise = Promise.resolve(
          options.routeInvocation ? options.routeInvocation(request, requesterSource, direct) : direct(),
        ).finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (activeByMode.get(key) === request.operationId) activeByMode.delete(key);
          pending.delete(request.operationId);
        });
        pending.set(request.operationId, { requesterSource, request: structuredClone(request), promise });
        return promise;
      };

      const scheduleRestoration = (owner: ActiveOwner): void => {
        const key = modeKey(owner.record.descriptor);
        const previous = restoreRecords.get(key);
        restoreRecords.delete(key);
        if (!previous) return;
        const timer = setTimeout(() => {
          restoreTimers.delete(timer);
          if (disposed || owners().get(key) !== owner || owner.record.state.activation === 'active') return;
          const action = owner.record.descriptor.actions.find(({ id }) => id === 'activate');
          const availability = owner.record.state.actions.find(({ id }) => id === 'activate');
          if (!action || action.parameters.some(({ required }) => required) || !availability?.enabled) return;
          void invoke(
            {
              operationId: `mode-restore:${crypto.randomUUID()}`,
              mode: registrationRef(owner.record),
              actionId: 'activate',
              arguments: {},
            },
            MODE_CATALOG_SOURCE,
          ).catch((error: unknown) => {
            if (options.onRestorationError) options.onRestorationError(error);
            else
              queueMicrotask(() => {
                throw error instanceof Error ? error : new Error(String(error));
              });
          });
        }, 0);
        restoreTimers.add(timer);
      };

      return {
        generation,
        getSnapshot: snapshot,
        list: () => snapshot().modes,
        subscribe(listener) {
          if (registry.staged) {
            if (!registry.aborted) {
              registry.update((current) => ({ ...current, stagedListeners }));
              stagedListeners.add(listener);
            }
          } else listeners.add(listener);
          return () => {
            stagedListeners.delete(listener);
            if (!registry.staged) listeners.delete(listener);
          };
        },
        registerOwner(definition) {
          if (disposed) throw protocolError(MODE_ERROR_CODE.sessionReplaced, 'Mode catalog is disposed.');
          if (owners().size >= MODE_MAX_RECORDS) {
            throw protocolError(MODE_ERROR_CODE.registrationConflict, 'Mode catalog capacity reached.');
          }
          const initialState = structuredClone(definition.initialState);
          const invalid = validateModeDefinition(definition.descriptor, initialState);
          if (invalid) throw protocolError(MODE_ERROR_CODE.registrationConflict, invalid);
          const key = modeKey(definition.descriptor);
          if (owners().has(key)) {
            throw protocolError(
              MODE_ERROR_CODE.registrationConflict,
              `Mode '${definition.descriptor.source}/${definition.descriptor.id}' already has a live owner.`,
            );
          }
          const owner: ActiveOwner = {
            restore: () => scheduleRestoration(owner),
            token: Symbol(key),
            definition: definition as unknown as ModeOwnerDefinition<PoExtensionContext>,
            operations: new Map(),
            record: {
              descriptor: structuredClone(definition.descriptor),
              state: initialState,
              ownerGeneration: `${key}:${crypto.randomUUID()}`,
              registrationId: `mode-registration:${crypto.randomUUID()}`,
              stateRevision: 0,
            },
          };
          registry.update((current) => ({ ...current, owners: new Map(current.owners).set(key, owner) }));
          if (!registry.staged) {
            notify();
            scheduleRestoration(owner);
          }
          let ownerDisposed = false;
          const handle: Required<ModeOwnerHandle> = {
            getState: () => structuredClone(owner.record.state),
            async flushProjection() {
              if (disposed || ownerDisposed || registry.staged || owners().get(key) !== owner)
                throw new Error('Mode registration is not current.');
              await options.flushProjection?.();
            },
            publish(state) {
              handle.publishDefinition(owner.record.descriptor, state);
            },
            publishDefinition(descriptor, state) {
              if (disposed || ownerDisposed || registry.aborted || owners().get(key) !== owner) return false;
              if (
                options.lifecycle?.actionAborted() ??
                [...owner.operations.keys()].some(({ signal }) => signal.aborted)
              )
                return false;
              if (modeKey(descriptor) !== key) throw new Error('Cannot change mode identity.');
              const validation = validateModeDefinition(descriptor, state);
              if (validation) throw new Error(validation);
              // Owners republish on every internal change; an unchanged state must not wake every client.
              const sameDescriptor = JSON.stringify(descriptor) === JSON.stringify(owner.record.descriptor);
              if (sameDescriptor && JSON.stringify(state) === JSON.stringify(owner.record.state)) return true;
              const before = signatures(owner.record.descriptor);
              const after = signatures(descriptor);
              const changed = (id: string) => before.get(id) !== after.get(id);
              const rotate = before.size !== after.size || [...before.keys()].some(changed);
              owner.record = {
                ...owner.record,
                descriptor: structuredClone(descriptor),
                ...(rotate ? { registrationId: 'mode-registration:' + crypto.randomUUID() } : {}),
                state: structuredClone(state),
                stateRevision: owner.record.stateRevision + 1,
              };
              for (const [controller, id] of owner.operations) if (changed(id)) controller.abort('mode-action-changed');
              if (!registry.staged) notify();
              return true;
            },
            dispose() {
              if (ownerDisposed || registry.aborted) return;
              ownerDisposed = true;
              if (owners().get(key) !== owner) return;
              for (const controller of owner.operations.keys()) controller.abort('mode-owner-disposed');
              owner.operations.clear();
              registry.update((current) => {
                const next = new Map(current.owners);
                next.delete(key);
                return { ...current, owners: next };
              });
              if (!registry.staged) notify();
            },
          };
          return handle;
        },
        invoke,
        dispose() {
          if (disposed || registry.staged) return;
          disposed = true;
          for (const timer of restoreTimers) clearTimeout(timer);
          restoreTimers.clear();
          for (const owner of owners().values()) {
            for (const controller of owner.operations.keys()) controller.abort('mode-catalog-disposed');
            owner.operations.clear();
          }
          registry.update(() => ({ owners: new Map() }));
          pending.clear();
          activeByMode.clear();
          restoreRecords.clear();
          notify();
          listeners.clear();
        },
      };
    },
    (current, previous) => {
      current.stagedListeners?.forEach((listener) => listeners.add(listener));
      current.stagedListeners?.clear();
      if (current.owners === previous.owners) return;
      for (const [key, owner] of current.owners) {
        if (previous.owners.get(key) !== owner) owner.restore();
      }
      notify();
    },
  );
}
