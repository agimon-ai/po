import { PoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoHeadlessHostService, SessionSwitchAdmission, SessionSwitchRequest } from '@agimon-ai/po-core/headless';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';

import type {
  ModeArguments,
  ModeDescriptor,
  ModeOwnerActionResult,
  ModeOwnerHandle,
  ModeState,
} from '../../schemas/mode';

export interface ModeExecution {
  readonly signal: AbortSignal;
  /** The device that sent the command, when it came from a connected client. Never authorization. */
  readonly clientMetadata?: PoClientMetadata;
  readonly mediaRegistration?: PoHubMediaRegistration;
}

export interface ModeDefinition<TRuntime, TExecution extends ModeExecution = ModeExecution> {
  readonly descriptor: ModeDescriptor;
  state(runtime: TRuntime): ModeState;
  handleAction(
    runtime: TRuntime,
    actionId: string,
    argumentsValue: ModeArguments,
    execution: TExecution,
  ): ModeOwnerActionResult | void | Promise<ModeOwnerActionResult | void>;
}

export interface ModeOwner<TExecution extends ModeExecution = ModeExecution> {
  readonly definition: {
    readonly descriptor: ModeDescriptor;
    readonly initialState: ModeState;
    handleAction(
      actionId: string,
      argumentsValue: ModeArguments,
      execution: TExecution,
    ): Promise<ModeOwnerActionResult | void>;
  };
  state(): ModeState;
  currentDescriptor?(): ModeDescriptor;
  publishDefinition?(descriptor: ModeDescriptor): void;
  publish(): void;
  flushProjection?(): Promise<void>;
  attach(handle: ModeOwnerHandle): void;
  detach(): void;
  subscribe(listener: () => void): () => void;
}

export interface DefinedMode<TRuntime, TExecution extends ModeExecution = ModeExecution> {
  readonly descriptor: ModeDescriptor;
  createOwner(runtime: TRuntime): ModeOwner<TExecution>;
}

/** Shares one typed mode definition across Pi and session-server owners. */
export function defineMode<TRuntime, TExecution extends ModeExecution = ModeExecution>(
  mode: ModeDefinition<TRuntime, TExecution>,
): DefinedMode<TRuntime, TExecution> {
  return {
    descriptor: mode.descriptor,
    createOwner(runtime: TRuntime): ModeOwner<TExecution> {
      let descriptor = mode.descriptor;
      let handle: ModeOwnerHandle | undefined;
      const listeners = new Set<() => void>();
      const state = (): ModeState => mode.state(runtime);
      const publish = (): void => {
        handle?.publish(state());
        listeners.forEach((listener) => listener());
      };
      return {
        definition: {
          descriptor: mode.descriptor,
          initialState: state(),
          async handleAction(actionId: string, args: ModeArguments, execution: TExecution) {
            execution.signal.throwIfAborted();
            const attachedHandle = handle;
            const result = await mode.handleAction(runtime, actionId, args, execution);
            if (execution.signal.aborted || handle !== attachedHandle) return result;
            publish();
            return result;
          },
        },
        state,
        currentDescriptor: () => descriptor,
        publishDefinition(next) {
          const copy = structuredClone(next);
          if (handle?.publishDefinition) {
            // Legacy handles return void. Only an explicit rejection fences retention.
            const accepted: unknown = handle.publishDefinition(copy, state());
            if (accepted === false) return;
          } else handle?.publish(state());
          descriptor = copy;
          listeners.forEach((listener) => listener());
        },
        publish,
        async flushProjection() {
          const attached = handle;
          await attached?.flushProjection?.();
          if (attached !== handle) throw new Error('Mode registration changed during projection.');
        },
        attach: (owner: ModeOwnerHandle) => {
          handle = owner;
        },
        detach: () => {
          handle = undefined;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };
    },
  };
}

/** Admit before the owner publishes state, persists intent, or requests device access. */
export function requestModeSwitch(
  host: PoHeadlessHostService,
  id: string,
  enabled: boolean,
  apply: (signal?: AbortSignal) => Promise<unknown>,
  validate?: () => void | Promise<void>,
  authority = 'mode:' + id,
  requestId?: string,
  runtimeIntent?: SessionSwitchRequest['runtimeIntent'],
): Promise<SessionSwitchAdmission> | undefined {
  const coordinator = host.context.session?.settingsSwitch;
  if (!coordinator || coordinator.isApplying()) return;
  const before = [...(host.context.selection.state?.['mode'] ?? [])];
  if (before.includes(id) === enabled && !runtimeIntent && !requestId && !coordinator.hasActive?.()) return;
  const after = enabled ? [...new Set([...before, id])] : before.filter((value) => value !== id);
  return coordinator.request({
    from: { mode: before },
    to: { mode: after },
    authority,
    requestId,
    runtimeIntent,
    irreversible: true,
    ops: { mode: enabled ? { kind: 'patch', add: [id] } : { kind: 'patch', remove: [id] } },
    async validate(target) {
      host.assertActive();
      host.validateSelectionChange?.({ axis: 'state', key: 'mode', values: target?.mode ?? after });
      await validate?.();
    },
    async apply(signal, _target, fence) {
      if (fence && !fence.current()) throw new Error('Mode switch expired.');
      signal?.throwIfAborted();
      const previous = [...(host.context.selection.state?.['mode'] ?? [])];
      try {
        await apply(signal);
      } catch (error) {
        const current = host.context.selection.state?.['mode'] ?? [];
        if (previous.includes(id) !== enabled && current.includes(id) === enabled && (!fence || fence.current())) {
          // A committed toggle can retire its own invocation. Never replay it or undo the new selection.
          const failure = error instanceof Error && error.cause instanceof PoProtocolError ? error.cause : error;
          if (
            !signal?.aborted &&
            failure instanceof PoProtocolError &&
            failure.code === RELOADING &&
            failure.reason === 'plugin-retired'
          )
            return;
          const values = enabled ? current.filter((value) => value !== id) : [...current, id];
          await host.changeSelection({ axis: 'state', key: 'mode', values });
        }
        throw error instanceof Error ? error : new Error('Mode switch failed.', { cause: error });
      }
    },
  });
}
