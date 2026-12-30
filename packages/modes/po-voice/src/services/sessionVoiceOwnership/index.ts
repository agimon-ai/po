import { Context, Deferred, Effect } from 'effect';

import { VoiceOwnershipError } from '../../dataTypes/voiceServiceErrors';
import type { AutoCaptureActivationState, IClock, IVoiceMediaHostConnection } from '../../types';
import {
  DAILY_TRANSFER_MS,
  VOICE_TARGET_READY_MS,
  VOICE_COMMIT_GRACE_MS,
  VOICE_OWNERSHIP_HEARTBEAT_MS,
  VOICE_OWNERSHIP_LEASE_MS,
  VOICE_OWNERSHIP_PROTOCOL_VERSION,
  resolveVoiceDevice,
  type VoiceDeviceSelection,
  type VoiceOwnershipDevice,
  type VoiceOwnershipAcknowledgement,
  type VoiceOwnershipActivationRequest,
  type VoiceOwnershipCommand,
  type VoiceOwnershipHandoffRequest,
  type VoiceOwnershipRegistration,
  type VoiceOwnershipSessionSnapshot,
  type VoiceOwnershipTarget,
} from '../../types/voiceOwnership';

export interface SessionVoiceOwnershipController {
  state: AutoCaptureActivationState;
  readonly activationError?: string;
  prepareActivation?(targetDeadlineMono: number): Promise<void>;
  activateVoice(activationRequestId?: string, targetDeadlineMono?: number, dailyHandoff?: boolean): Promise<void>;
  deactivateVoice(reason?: 'stop' | 'handoff'): Promise<void>;
}

const ownershipError = (cause: unknown) =>
  new VoiceOwnershipError({
    message: cause instanceof Error ? cause.message : 'Voice ownership command failed.',
    cause,
  });

interface RuntimeBinding {
  leaseId: string;
  revision: number;
  active: boolean;
  label: string;
  labelSource?: () => string;
  eligible: boolean;
  controller: SessionVoiceOwnershipController;
  media?: Pick<IVoiceMediaHostConnection, 'releaseDevice'>;
}

type RuntimeBindingInput = Omit<RuntimeBinding, 'leaseId' | 'revision' | 'active' | 'label' | 'labelSource'> & {
  label: string | (() => string);
};

// Controller shutdown alone cannot prove that the client stopped its physical tracks.
function releaseDevice(binding: RuntimeBinding) {
  return Effect.tryPromise({
    try: async () => {
      if (!binding.media?.releaseDevice)
        throw new VoiceOwnershipError({ message: 'Voice device release unavailable.' });
      await binding.media.releaseDevice();
    },
    catch: ownershipError,
  });
}

function ownershipLabel(value: string | (() => string), fallback: string): string {
  try {
    const label = (typeof value === 'function' ? value() : value).trim().slice(0, 80);
    return label || fallback;
  } catch {
    return fallback;
  }
}

/** Starting only reserves capture. Ownership needs usable media, which is reported as active. */
function isOwnershipActive(state: AutoCaptureActivationState): boolean {
  return state === 'active';
}

interface Reservation {
  handoffId: string;
  controllerId: string;
  leaseId: string;
  revision: number;
  activationRequestId?: string;
  commitToken?: string;
  deadline: number;
  transactionDeadlineMono: number;
  phase: 'reserved' | 'activating' | 'provisional' | 'committed';
}

export class SessionVoiceOwnership {
  private binding: RuntimeBinding | undefined;
  private devices: readonly VoiceOwnershipDevice[] | undefined;
  private targets: VoiceOwnershipTarget[] = [];
  private catalogRevision: string | undefined;
  private prepared: Reservation | undefined;
  private activationRequest: VoiceOwnershipActivationRequest | undefined;
  private handoffRequest: VoiceOwnershipHandoffRequest | undefined;
  #lastCommand?: VoiceOwnershipCommand;
  private lastAcknowledgement: VoiceOwnershipAcknowledgement | undefined;
  private generation = 0;
  private terminal?: VoiceOwnershipSessionSnapshot['pendingTransfer'];
  private releasing = false;

  public constructor(
    private readonly heldCount: (id: string) => number = () => 0,
    private readonly now: () => number = () => Date.now(),
    private readonly mono: () => number = () => performance.now(),
  ) {}

  public reservationDelay(): number | undefined {
    const reservation = this.prepared;
    return reservation?.phase === 'provisional' || reservation?.phase === 'committed'
      ? Math.max(0, Math.ceil(reservation.deadline - this.mono()))
      : undefined;
  }

  public async expireReservation(): Promise<void> {
    const reservation = this.prepared;
    if (!reservation || this.mono() < reservation.deadline) return;
    this.prepared = undefined;
    if (reservation.phase !== 'committed' && reservation.phase !== 'provisional') return;
    const binding = this.binding;
    if (!binding) return;
    this.cancelPending();
    const generation = this.generation;
    await binding.controller.deactivateVoice('stop');
    if (generation === this.generation && reservation.phase === 'committed')
      await Effect.runPromiseWith(Context.empty())(releaseDevice(binding));
  }

  public cancelTransfer(requestId: string, phase: 'cancelled' | 'expired' = 'cancelled'): boolean {
    const request = this.handoffRequest;
    if (!request || request.requestId !== requestId || this.releasing) return false;
    this.terminal = { request, phase, heldCount: 0 };
    this.handoffRequest = undefined;
    return true;
  }

  public waiting(requestId: string): boolean {
    const request = this.snapshot().handoff;
    return !this.releasing && request?.requestId === requestId && this.heldCount(requestId) > 0;
  }

  public syncSnapshot(): VoiceOwnershipSessionSnapshot {
    const snapshot = this.snapshot();
    const request = snapshot.handoff;
    if (this.terminal) return { ...snapshot, pendingTransfer: this.terminal };
    if (!request) return snapshot;
    const heldCount = this.heldCount(request.requestId);
    return heldCount
      ? { ...snapshot, handoff: undefined, pendingTransfer: { request, phase: 'waiting', heldCount } }
      : snapshot;
  }

  public register(input: RuntimeBindingInput): () => void {
    const { label, ...runtime } = input;
    const binding: RuntimeBinding = {
      ...runtime,
      label: ownershipLabel(label, 'Voice session'),
      ...(typeof label === 'function' ? { labelSource: label } : {}),
      leaseId: globalThis.crypto.randomUUID(),
      revision: 1,
      active: isOwnershipActive(input.controller.state),
    };
    this.cancelPending();
    this.targets = [];
    this.devices = undefined;
    this.catalogRevision = undefined;
    this.lastAcknowledgement = undefined;
    this.binding = binding;
    return () => {
      if (this.binding !== binding) return;
      this.binding = undefined;
      this.targets = [];
      this.devices = undefined;
      this.catalogRevision = undefined;
      this.cancelPending();
    };
  }

  public registration(): VoiceOwnershipRegistration | undefined {
    const binding = this.binding;
    if (binding === undefined) return undefined;
    if (binding.controller.state === 'disabled') this.handoffRequest = undefined;
    const active = isOwnershipActive(binding.controller.state);
    const label =
      binding.labelSource === undefined ? binding.label : ownershipLabel(binding.labelSource, binding.label);
    if (active !== binding.active || label !== binding.label) {
      binding.active = active;
      binding.label = label;
      binding.revision += 1;
    }
    return {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      leaseId: binding.leaseId,
      revision: binding.revision,
      label: binding.label,
      eligible: binding.eligible,
      active,
    };
  }

  public leaseGeneration(): number {
    return this.generation;
  }

  /** Discovery must not expire transfers or advance the registration revision. */
  public transferCatalog() {
    if (this.binding?.controller.state !== 'active' || !this.catalogRevision) return undefined;
    return {
      revision: this.catalogRevision,
      targets: this.targets.map(({ sessionId, label, order }) => ({ sessionId, label, order })),
    };
  }

  public snapshot(includeDestinations = false): VoiceOwnershipSessionSnapshot {
    const registration = this.registration();
    const request = this.handoffRequest;
    if (request?.deadlineMs && this.now() >= request.deadlineMs) this.cancelTransfer(request.requestId, 'expired');
    return {
      ...(registration === undefined ? {} : { registration }),
      targets: includeDestinations ? this.targets : this.targets.map(({ sessionId: _sessionId, ...target }) => target),
      ...(this.devices && { devices: this.devices.map((device) => ({ ...device })) }),
      ...(this.catalogRevision === undefined ? {} : { catalogRevision: this.catalogRevision }),
      ...(this.activationRequest === undefined ? {} : { activation: this.activationRequest }),
      ...(this.handoffRequest === undefined ? {} : { handoff: this.handoffRequest }),
      ...(this.lastAcknowledgement === undefined ? {} : { acknowledgement: this.lastAcknowledgement }),
    };
  }

  public get activationPending(): boolean {
    return this.activationRequest !== undefined;
  }

  public requestActivation(): VoiceOwnershipActivationRequest | undefined {
    const binding = this.binding;
    if (binding === undefined || !binding.eligible || binding.controller.state !== 'disabled') return undefined;
    this.activationRequest = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      requestId: globalThis.crypto.randomUUID(),
    };
    return this.activationRequest;
  }

  /** Stop or session replacement withdraws authority before any asynchronous cleanup begins. */
  public cancelPending(): void {
    this.generation += 1;
    this.terminal = undefined;
    this.releasing = false;
    // Commands stamped before stop must not apply after a rapid reactivation.
    if (this.binding) this.binding.revision += 1;
    this.prepared = undefined;
    this.activationRequest = undefined;
    this.handoffRequest = undefined;
    this.lastAcknowledgement = undefined;
  }

  public clearActivationRequest(requestId: string): void {
    if (this.activationRequest?.requestId === requestId) this.activationRequest = undefined;
  }

  public handoff(
    order: number,
    catalogRevision = this.catalogRevision,
    selection: VoiceDeviceSelection = {},
  ): VoiceOwnershipHandoffRequest | undefined {
    const binding = this.binding;
    if (binding?.controller.state !== 'active' || catalogRevision !== this.catalogRevision) return undefined;
    const target = this.targets.find((candidate) => candidate.order === order);
    if (target === undefined || catalogRevision === undefined) return undefined;
    const device = resolveVoiceDevice(this.devices ?? [], selection, catalogRevision);
    if (this.releasing) return undefined;
    this.terminal = undefined;
    this.handoffRequest = {
      deadlineMs: this.now() + DAILY_TRANSFER_MS,
      ...(device && {
        targetDeviceId: device.logicalDeviceId,
        registrationId: device.registrationId,
        deviceCatalogRevision: device.deviceCatalogRevision,
      }),
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      requestId: globalThis.crypto.randomUUID(),
      handle: target.handle,
      catalogRevision,
    };
    return this.handoffRequest;
  }

  public clearHandoffRequest(requestId: string): void {
    if (this.handoffRequest?.requestId === requestId) this.handoffRequest = undefined;
  }

  public command(command: VoiceOwnershipCommand): Promise<VoiceOwnershipAcknowledgement> {
    return Effect.runPromiseWith(Context.empty())(this.commandEffect(command));
  }

  public commandEffect(command: VoiceOwnershipCommand) {
    let generation = this.generation;
    const ack = (ok: boolean, error?: string): VoiceOwnershipAcknowledgement => {
      if (generation !== this.generation)
        return {
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          commandId: command.commandId,
          action: command.action,
          ok: false,
          active: false,
          error: 'Voice ownership command expired.',
        };
      return this.ack(command, ok, error);
    };
    return Effect.gen({ self: this }, function* () {
      if (generation !== this.generation) return ack(false);
      const previous = this.lastAcknowledgement;
      if (previous?.commandId === command.commandId) {
        const last = this.#lastCommand;
        return last &&
          previous.action === command.action &&
          last.handoffId === command.handoffId &&
          last.activationRequestId === command.activationRequestId &&
          last.commitToken === command.commitToken &&
          last.controllerId === command.controllerId &&
          last.leaseId === command.leaseId &&
          last.revision === command.revision
          ? previous
          : ack(false, 'Voice ownership command id was reused.');
      }
      if (command.action === 'catalog') {
        this.devices = command.devices?.map((device) => ({ ...device }));
        this.targets = command.targets ?? [];
        this.catalogRevision = command.catalogRevision;
        return ack(true);
      }
      const binding = this.binding;
      const controller = binding?.controller;
      if (controller === undefined || binding === undefined) return ack(false, 'Voice runtime is unavailable.');
      const staged: Reservation | undefined =
        command.handoffId === undefined
          ? undefined
          : {
              handoffId: command.handoffId,
              controllerId: command.controllerId!,
              leaseId: command.leaseId!,
              revision: command.revision!,
              activationRequestId: command.activationRequestId,
              commitToken: command.commitToken,
              deadline: Math.min(command.transactionDeadlineMono ?? Infinity, this.mono() + DAILY_TRANSFER_MS),
              transactionDeadlineMono: command.transactionDeadlineMono ?? Infinity,
              phase: 'reserved',
            };
      if (staged !== undefined && (staged.leaseId !== binding.leaseId || staged.revision !== binding.revision))
        return ack(false, 'Voice target incarnation changed.');
      if (
        command.action === 'deactivate' &&
        staged !== undefined &&
        this.syncSnapshot().handoff?.requestId !== staged.handoffId
      )
        return ack(false, 'Voice handoff was cancelled.');
      if (staged && command.action !== 'fence' && this.mono() >= staged.deadline)
        return ack(false, 'Voice transaction expired.');
      if (command.action === 'prepare') {
        if (!binding.eligible || controller.state !== 'disabled')
          return ack(false, 'Voice target is not eligible for preparation.');
        if (this.prepared !== undefined && !this.#samePreparation(staged))
          return ack(false, 'Voice target is reserved by another controller.');
        if (staged && !command.commitMode && controller.prepareActivation) {
          yield* Effect.tryPromise({
            try: () => controller.prepareActivation!(staged.deadline),
            catch: ownershipError,
          });
          if (generation !== this.generation || controller.state !== 'disabled' || this.mono() >= staged.deadline)
            return ack(false);
        }
        this.prepared ??= staged;
        return ack(true);
      }
      const reservation = this.#samePreparation(staged) ? this.prepared : undefined;
      if (command.commitMode && command.action !== 'fence') {
        if (!reservation || !staged || this.mono() >= reservation.deadline)
          return ack(false, 'Voice reservation expired.');
        if (command.action === 'activate') {
          if (reservation.phase !== 'reserved' || !controller.prepareActivation) return ack(false);
          const deadline = Math.min(staged.deadline, reservation.deadline, this.mono() + VOICE_TARGET_READY_MS);
          yield* Effect.tryPromise({ try: () => controller.prepareActivation!(deadline), catch: ownershipError });
          if (generation !== this.generation || reservation !== this.prepared || this.mono() >= deadline)
            return ack(false);
          reservation.phase = 'provisional';
          reservation.deadline = Math.min(reservation.deadline, this.mono() + VOICE_COMMIT_GRACE_MS);
          return ack(true);
        }
        if (command.action === 'readiness') return ack(reservation.phase === 'provisional');
        if (command.action === 'renew-activation') {
          if (reservation.phase !== 'committed' || !isOwnershipActive(controller.state)) return ack(false);
          reservation.deadline = this.mono() + VOICE_OWNERSHIP_LEASE_MS;
          return ack(true);
        }
        if (command.action !== 'commit-activation') return ack(false);
        if (reservation.phase === 'committed') return ack(isOwnershipActive(controller.state));
        if (reservation.phase !== 'provisional') return ack(false);
        reservation.phase = 'committed';
        reservation.deadline = this.mono() + VOICE_OWNERSHIP_LEASE_MS;
        yield* Effect.tryPromise({
          try: () =>
            controller.activateVoice(
              undefined,
              Math.min(reservation.transactionDeadlineMono, this.mono() + VOICE_TARGET_READY_MS),
            ),
          catch: ownershipError,
        });
        if (generation !== this.generation || reservation !== this.prepared || this.mono() >= reservation.deadline)
          return ack(false);
        binding.active = isOwnershipActive(controller.state);
        return ack(binding.active);
      }
      if (command.action === 'commit-activation' || command.action === 'renew-activation') return ack(false);
      if (command.action === 'readiness') {
        const ready = this.#samePreparation(staged) && isOwnershipActive(controller.state);
        return ack(ready, ready ? undefined : 'Voice media is not ready.');
      }
      if (command.action === 'fence') {
        if (!reservation) return ack(false, 'Voice reservation changed.');
        this.prepared = undefined;
        if (controller.state !== 'disabled' || reservation.phase !== 'reserved') {
          yield* Effect.tryPromise({ try: () => controller.deactivateVoice(), catch: ownershipError });
          if (generation !== this.generation) return ack(false);
          if (reservation.phase !== 'provisional') yield* releaseDevice(binding);
        }
        return ack(controller.state === 'disabled');
      }
      if (command.action === 'activate') {
        if (reservation && this.mono() >= reservation.deadline) return ack(false, 'Voice reservation expired.');
        if (command.activationRequestId !== this.activationRequest?.requestId)
          return ack(false, 'Voice activation request expired.');
        if (staged !== undefined && !this.#samePreparation(staged))
          return ack(false, 'Voice target preparation is stale.');
        if (staged === undefined && this.prepared !== undefined)
          return ack(false, 'Voice target is reserved by another controller.');
        this.activationRequest = undefined;
        if (reservation) reservation.phase = 'activating';
        if (!isOwnershipActive(controller.state))
          yield* Effect.tryPromise({
            try: () => controller.activateVoice(command.activationRequestId, staged?.deadline, !!staged),
            catch: ownershipError,
          });
        if (generation !== this.generation) {
          // Stop already revoked and shut down this attempt. A late completion must
          // not cancel the replacement request while it waits for the next sync.
          if (controller.state === 'disabled' || (this.binding !== binding && this.binding?.controller === controller))
            return ack(false);
          yield* Effect.tryPromise({ try: () => controller.deactivateVoice(), catch: ownershipError });
          return ack(false, 'Voice activation was cancelled.');
        }
        if (staged && this.mono() >= staged.deadline) return ack(false, 'Voice activation expired.');
        if (!isOwnershipActive(controller.state))
          return ack(false, controller.activationError ?? 'Autonomous voice did not activate.');
      } else {
        if (staged) {
          this.activationRequest = undefined;
          this.releasing = true;
        } else {
          this.cancelPending();
          generation = this.generation;
        }
        yield* Effect.tryPromise({
          try: () => controller.deactivateVoice(staged ? 'handoff' : 'stop'),
          catch: ownershipError,
        }).pipe(
          Effect.flatMap(() => (generation === this.generation ? releaseDevice(binding) : Effect.void)),
          Effect.ensuring(
            Effect.sync(() => {
              if (generation === this.generation) this.releasing = false;
            }),
          ),
        );
        if (staged && generation !== this.generation) return ack(false, 'Voice handoff was cancelled.');
        if (staged) {
          this.handoffRequest = undefined;
          this.prepared = undefined;
        }
        if (controller.state !== 'disabled') return ack(false, 'Autonomous voice did not deactivate.');
      }
      // The heartbeat carrying this acknowledgement precedes command delivery. An expected
      // transition must not invalidate the staged revision before readiness or rollback.
      if (staged && generation === this.generation) binding.active = isOwnershipActive(controller.state);
      return ack(true);
    }).pipe(Effect.catch((error) => Effect.sync(() => ack(false, error.message.slice(0, 300)))));
  }

  #samePreparation(staged: Reservation | undefined): boolean {
    return (
      staged !== undefined &&
      this.prepared?.handoffId === staged.handoffId &&
      this.prepared.controllerId === staged.controllerId &&
      this.prepared.leaseId === staged.leaseId &&
      this.prepared.activationRequestId === staged.activationRequestId &&
      this.prepared.commitToken === staged.commitToken &&
      this.prepared.revision === staged.revision
    );
  }

  private ack(command: VoiceOwnershipCommand, ok: boolean, error?: string): VoiceOwnershipAcknowledgement {
    const acknowledgement: VoiceOwnershipAcknowledgement = {
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      commandId: command.commandId,
      action: command.action,
      ok,
      active: isOwnershipActive(this.binding?.controller.state ?? 'disabled'),
      ...(error === undefined ? {} : { error }),
    };
    this.#lastCommand = { ...command };
    this.lastAcknowledgement = acknowledgement;
    return acknowledgement;
  }
}

export interface VoiceOwnershipSessionHost {
  syncOwnership(snapshot: VoiceOwnershipSessionSnapshot): Promise<VoiceOwnershipCommand | undefined>;
}

export class SessionVoiceOwnershipBridge {
  private lifetime = new AbortController();
  private operation: Promise<void> | undefined;
  private pending?: Deferred.Deferred<void, VoiceOwnershipError>;
  private stopped = true;
  private expiry?: ReturnType<IClock['setTimeout']>;

  readonly #intervalMs: number;
  readonly #clock: Pick<IClock, 'setTimeout' | 'clear'>;
  public constructor(
    private readonly ownership: SessionVoiceOwnership,
    private readonly host: VoiceOwnershipSessionHost,
    clock: Pick<IClock, 'setTimeout' | 'clear'>,
    intervalMs = 250,
    private readonly onError: (error: unknown) => void = () => undefined,
    private readonly deferHandoff: () => boolean = () => false,
  ) {
    this.#intervalMs = intervalMs;
    this.#clock = clock;
  }

  // Renewal is a separate authority from the polling loop. Even a stalled host sync must not keep it alive.
  private watchReservation(): void {
    if (this.expiry !== undefined) this.#clock.clear(this.expiry);
    const delay = this.ownership.reservationDelay();
    const { signal } = this.lifetime;
    this.expiry =
      delay === undefined
        ? undefined
        : this.#clock.setTimeout(() => {
            if (signal.aborted) return;
            this.expiry = undefined;
            void this.ownership.expireReservation().then(() => {
              if (!signal.aborted) this.watchReservation();
            }, this.onError);
          }, delay);
  }

  public start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.watchReservation();
    const { signal } = this.lifetime;
    const polling = Effect.gen({ self: this }, function* () {
      let delay = 0;
      while (!signal.aborted) {
        yield* Effect.callback<void>((resume) => {
          const timer = this.#clock.setTimeout(() => resume(Effect.void), delay);
          return Effect.sync(() => this.#clock.clear(timer));
        });
        yield* this.synchronizeEffect().pipe(Effect.catch((error) => Effect.sync(() => this.onError(error))));
        delay = this.#intervalMs;
      }
    });
    void Effect.runPromiseWith(Context.empty())(polling, { signal }).catch((error: unknown) => {
      if (!signal.aborted) this.onError(error);
    });
  }

  public stop(): void {
    this.stopped = true;
    this.lifetime.abort();
    if (this.expiry !== undefined) this.#clock.clear(this.expiry);
    this.expiry = undefined;
    this.lifetime = new AbortController();
    this.operation = undefined;
    this.pending = undefined;
  }

  public synchronize(): Promise<void> {
    if (this.operation !== undefined) return this.operation;
    const { signal } = this.lifetime;
    const operation = Effect.runPromiseWith(Context.empty())(this.synchronizeEffect(), { signal }).finally(() => {
      if (this.operation === operation) this.operation = undefined;
    });
    this.operation = operation;
    return operation;
  }

  private syncSnapshot(): VoiceOwnershipSessionSnapshot {
    const snapshot = this.ownership.syncSnapshot();
    return this.deferHandoff() ? { ...snapshot, handoff: undefined } : snapshot;
  }

  /** A heartbeat and an explicit command may overlap. Only one caller drains host commands. */
  public synchronizeEffect() {
    return Effect.suspend(() => {
      if (this.pending) return Deferred.await(this.pending);
      const pending = Deferred.makeUnsafe<void, VoiceOwnershipError>();
      this.pending = pending;
      return this.performSync().pipe(
        Effect.onExit((exit) => {
          if (this.pending === pending) this.pending = undefined;
          return Deferred.done(pending, exit);
        }),
      );
    });
  }

  private performSync() {
    const { signal } = this.lifetime;
    const sync = Effect.tryPromise({
      try: async () => {
        await this.ownership.expireReservation();
        if (signal.aborted) return undefined;
        const generation = this.ownership.leaseGeneration();
        const command = await this.host.syncOwnership(this.syncSnapshot());
        return generation === this.ownership.leaseGeneration() ? command : undefined;
      },
      catch: ownershipError,
    });
    return Effect.gen({ self: this }, function* () {
      let command = yield* sync;
      for (let count = 0; command !== undefined && count < 8; count += 1) {
        if (signal.aborted) return;
        // Once admitted, finish the command (including any cancellation rollback).
        const snapshot = this.syncSnapshot();
        const generation = this.ownership.leaseGeneration();
        // While drain runs, keep the registration visible without claiming a new state or acknowledging a command.
        const heartbeat = Effect.gen({ self: this }, function* () {
          while (!signal.aborted && generation === this.ownership.leaseGeneration()) {
            yield* Effect.callback<void>((resume) => {
              const timer = this.#clock.setTimeout(() => resume(Effect.void), VOICE_OWNERSHIP_HEARTBEAT_MS);
              return Effect.sync(() => this.#clock.clear(timer));
            });
            if (signal.aborted || generation !== this.ownership.leaseGeneration()) return;
            yield* Effect.tryPromise({
              try: () => this.host.syncOwnership({ registration: snapshot.registration, targets: snapshot.targets }),
              catch: ownershipError,
            }).pipe(Effect.catch((error) => Effect.sync(() => this.onError(error))));
          }
        });
        yield* Effect.uninterruptible(
          this.ownership
            .commandEffect(command)
            .pipe(Effect.raceFirst(Effect.interruptible(heartbeat.pipe(Effect.andThen(Effect.never))))),
        );
        if (signal.aborted) return;
        this.watchReservation();
        command = yield* sync;
      }
      if (command !== undefined)
        return yield* Effect.fail(
          new VoiceOwnershipError({ message: 'Voice ownership command synchronization limit exceeded.' }),
        );
    });
  }
}

export const sessionVoiceOwnership = new SessionVoiceOwnership();

export function registerSessionVoiceOwnership(input: {
  label: string | (() => string);
  eligible: boolean;
  controller: SessionVoiceOwnershipController;
  media?: Pick<IVoiceMediaHostConnection, 'releaseDevice'>;
}): () => void {
  return sessionVoiceOwnership.register(input);
}

export function voiceOwnershipLabel(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/u, '');
  const leaf = normalized.split(/[\\/]/u).at(-1);
  return (leaf || 'Voice session').slice(0, 80);
}
