import { Context, Effect, Function as EffectFunction, Semaphore } from 'effect';

import { VoiceDeliveryError } from '../../dataTypes/voiceServiceErrors';
import {
  DAILY_TRANSFER_MS,
  VOICE_OWNERSHIP_MAX_TARGETS,
  VOICE_TARGET_READY_MS,
  VOICE_COMMIT_GRACE_MS,
  VOICE_OWNERSHIP_HEARTBEAT_MS,
  type VoiceTransferEnvelope,
  type VoiceOwnershipSessionSnapshot,
  VOICE_OWNERSHIP_LEASE_MS,
  VOICE_OWNERSHIP_PROTOCOL_VERSION,
  resolveVoiceDevice,
  type VoiceDeviceSelection,
  type VoiceOwnershipDevice,
  type BrowserVoiceOwnershipPayload,
  type VoiceOwnershipAcknowledgement,
  type VoiceOwnershipAction,
  type VoiceOwnershipCommand,
  type VoiceOwnershipRegistration,
  type VoiceOwnershipTarget,
} from '../../types/voiceOwnership';
import { recordVoiceStage, type AutonomousVoiceTelemetrySink } from '../autonomousVoiceTelemetry';

const MAX_LIVE_TARGETS = 256;
const deliveryError = (cause: unknown) =>
  new VoiceDeliveryError({ message: cause instanceof Error ? cause.message : 'Voice command delivery failed.', cause });

interface Participant {
  sessionId: string;
  deviceId?: string;
  label: string;
  leaseId: string;
  revision: number;
  eligible: boolean;
  active: boolean;
  lastSeen: number;
}

export interface VoiceOwnershipCommandDelivery {
  send(sessionId: string, command: VoiceOwnershipCommand): Promise<VoiceOwnershipAcknowledgement>;
}

export type VoiceOwnershipSelectionPublisher = (payload: BrowserVoiceOwnershipPayload) => void;

export interface VoiceOwnershipCoordinatorOptions {
  deviceId?: string;
  /** All callbacks are scoped to the authenticated source registration by the host. */
  devices?: () => readonly VoiceOwnershipDevice[];
  coordinatorForDevice?: (endpoint: VoiceOwnershipDevice) => VoiceOwnershipCoordinator | undefined;
  current?: () => boolean;
  localTargetCurrent?: (sessionId: string) => boolean;
  openDailyTarget?: (sessionId: string, workspaceId: string | undefined, signal: AbortSignal) => Promise<boolean>;
  /** A local idle runtime can reserve, but only its own authenticated media route may activate it. */
  idleTarget?: (sessionId: string) => boolean;
  reboundTarget?: (sessionId: string) => VoiceOwnershipCoordinator | undefined;
  releaseBlocked?: (sessionId: string) => boolean;
  leaseMs?: number;
  now(): number;
  monotonicNow?(): number;
  checkColdTarget?(reference: string): Promise<boolean>;
  warmTarget?(reference: string): VoiceOwnershipRegistration | undefined;
  createId(): string;
  controllerId?: string;
  /** The session Live is talking in, or null. Daily work refuses to start in any other session. */
  liveSessionId?: () => string | null;
}

export class VoiceOwnershipCoordinator {
  private readonly coldTargets = new Map<string, string>();
  // Directory entries are not ownership registrations. Only Daily may request startup.
  private directory = new Map<string, { label: string; workspaceId?: string; handle: string }>();

  public setDailyDirectory(rows: readonly { sessionId: string; label: string; workspaceId?: string }[]): void {
    const next = new Map<string, { label: string; workspaceId?: string; handle: string }>();
    let changed = false;
    for (const { sessionId, label, workspaceId } of rows) {
      if (this.participants.has(sessionId)) continue;
      const old = this.directory.get(sessionId);
      if (old && old.label === label && old.workspaceId === workspaceId) next.set(sessionId, old);
      else {
        next.set(sessionId, { label, workspaceId, handle: this.createId() });
        changed = true;
      }
    }
    if (changed || next.size !== this.directory.size) {
      this.directory = next;
      this.invalidateCatalog();
    }
  }
  private readonly participants = new Map<string, Participant>();
  public readonly deviceId: string | undefined;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly controllerId: string;
  readonly #liveSessionId: () => string | null;
  private selectedSessionId: string | null = null;
  private readonly operation = Semaphore.makeUnsafe(1);
  private catalogGeneration = { revision: 0 } as Readonly<{ revision: number }>;
  // Weak keys keep only the current generation alive. Never expose the cached rows.
  private readonly eligibleTargets = EffectFunction.memoize((_generation: Readonly<{ revision: number }>) =>
    [...this.participants.values()]
      .filter((participant) => participant.eligible && !participant.active)
      .map((participant) => ({
        sessionId: participant.sessionId,
        handle: this.handleFor(participant),
        label: participant.label,
      }))
      .concat(
        [...this.coldTargets].map(([sessionId, handle]) => ({ sessionId, handle, label: sessionId.slice(5, 85) })),
      )
      .sort((left, right) => left.label.localeCompare(right.label) || left.sessionId.localeCompare(right.sessionId)),
  );
  private transfer?: VoiceTransferEnvelope;
  private handoffState: BrowserVoiceOwnershipPayload['handoff'];
  private deviceRevision?: string;
  #handoffGeneration = 0;
  private readonly mono = () => this.options.monotonicNow?.() ?? performance.now();
  private renewable?: { target: Participant; identity: Partial<VoiceOwnershipCommand> };
  private pendingActivation: Participant | undefined;

  public constructor(
    private readonly delivery: VoiceOwnershipCommandDelivery,
    private readonly publishSelection: VoiceOwnershipSelectionPublisher,
    private readonly options: VoiceOwnershipCoordinatorOptions,
  ) {
    this.deviceId = options.deviceId;
    this.leaseMs = options.leaseMs ?? VOICE_OWNERSHIP_LEASE_MS;
    this.now = () => options.now();
    this.createId = () => options.createId();
    this.controllerId = options.controllerId ?? this.createId();
    this.#liveSessionId = options.liveSessionId ?? (() => null);
  }

  private telemetry?: AutonomousVoiceTelemetrySink;
  public setTelemetry(sink: AutonomousVoiceTelemetrySink | undefined): void {
    this.telemetry = sink;
  }

  public updateColdTarget(reference: string, promoted?: VoiceOwnershipRegistration): void {
    if (promoted) {
      // Rebinding consumes promotion itself. Discovery must not race its one-time cold handle.
      if (this.handoffState?.phase === 'rebinding' && this.handoffState.targetSessionId === reference) return;
      this.update(reference, promoted);
      return;
    }
    if (!this.current() || !reference.startsWith('peer/') || this.coldTargets.has(reference)) return;
    this.remove(reference);
    this.coldTargets.set(reference, this.createId());
    this.invalidateCatalog();
  }

  public update(sessionId: string, registration: VoiceOwnershipRegistration): void {
    this.prune();
    if (!this.current()) return;
    const previous = this.participants.get(sessionId);
    if (
      previous !== undefined &&
      previous.leaseId === registration.leaseId &&
      registration.revision < previous.revision
    )
      return;
    if (
      this.deviceId !== undefined &&
      (registration.deviceId !== undefined ? registration.deviceId !== this.deviceId : registration.active)
    ) {
      this.remove(sessionId);
      return;
    }
    if (!registration.active && this.renewable?.target.sessionId === sessionId) this.renewable = undefined;
    this.coldTargets.delete(sessionId);
    const changed =
      previous === undefined ||
      previous.leaseId !== registration.leaseId ||
      previous.deviceId !== registration.deviceId ||
      previous.revision !== registration.revision ||
      previous.label !== registration.label ||
      previous.eligible !== registration.eligible ||
      previous.active !== registration.active;
    if (!changed) {
      previous.lastSeen = this.now();
      return;
    }
    this.participants.set(sessionId, {
      sessionId,
      ...(registration.deviceId === undefined ? {} : { deviceId: registration.deviceId }),
      label: registration.label,
      leaseId: registration.leaseId,
      revision: registration.revision,
      eligible: registration.eligible,
      active: registration.active,
      lastSeen: this.now(),
    });
    this.invalidateCatalog();
    this.reconcileSelection();
  }

  public async renewActivation(): Promise<void> {
    const lease = this.renewable;
    if (!lease) return;
    const id = lease.target.sessionId;
    if (!this.matches(id, lease.target)) {
      this.renewable = undefined;
      return;
    }
    await Effect.runPromiseWith(Context.empty())(
      this.#sendAction(
        id,
        'renew-activation',
        {
          ...lease.identity,
          transactionDeadlineMono: this.mono() + VOICE_OWNERSHIP_HEARTBEAT_MS,
        },
        () => this.renewable === lease,
      ),
    );
  }

  public remove(sessionId: string): void {
    if (this.renewable?.target.sessionId === sessionId) this.renewable = undefined;
    if (this.coldTargets.delete(sessionId) || this.participants.delete(sessionId)) this.invalidateCatalog();
    this.reconcileSelection();
  }

  public registration(sessionId: string): VoiceOwnershipRegistration | undefined {
    this.prune();
    const participant = this.participants.get(sessionId);
    return participant === undefined
      ? undefined
      : {
          version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
          ...(participant.deviceId === undefined ? {} : { deviceId: participant.deviceId }),
          leaseId: participant.leaseId,
          revision: participant.revision,
          label: participant.label,
          eligible: participant.eligible,
          active: participant.active,
        };
  }

  public payload(): BrowserVoiceOwnershipPayload {
    this.prune();
    this.reconcileSelection();
    if (this.transfer?.phase === 'waiting' && this.now() >= this.transfer.deadlineMs)
      this.rejectWaiting(this.transfer.transferId);
    return this.selectionPayload();
  }

  public ownsLiveTransfer(id: string): boolean {
    return this.current() && this.transfer?.mode === 'live' && this.transfer.transferId === id;
  }

  public publishLiveTransfer(transfer: VoiceTransferEnvelope): void {
    if (transfer.mode === 'live' && this.current()) this.publishProgress(transfer);
  }

  private publishProgress(transfer: VoiceTransferEnvelope): void {
    this.transfer = transfer;
    this.publishSelection(this.selectionPayload());
    if (transfer.terminalOutcome) this.transfer = undefined;
  }

  public pendingTransfer(
    sourceSessionId: string,
    pending: NonNullable<VoiceOwnershipSessionSnapshot['pendingTransfer']>,
  ): void {
    const { request, phase, heldCount } = pending;
    if (!this.current() || !this.participants.get(sourceSessionId)?.active || !request.deadlineMs) return;
    if (phase !== 'waiting' && this.transfer?.transferId === request.requestId) {
      this.publishProgress({ ...this.transfer, phase: 'cancelled', heldCount: 0, terminalOutcome: phase });
      return;
    }
    const targetSessionId = this.resolveTarget(
      sourceSessionId,
      request.handle,
      request.catalogRevision,
      request.requestId,
    )?.sessionId;
    if (!targetSessionId) {
      this.rejectWaiting(request.requestId);
      return;
    }
    if (phase === 'waiting' && this.transfer?.transferId === request.requestId && this.transfer.heldCount === heldCount)
      return;
    const expired = this.now() >= request.deadlineMs;
    this.publishProgress({
      transferId: request.requestId,
      sourceSessionId,
      targetSessionId,
      targetDeviceId: request.targetDeviceId ?? this.deviceId ?? 'unit-test',
      mode: 'dailyWork',
      heldCount,
      deadlineMs: request.deadlineMs,
      phase: phase === 'waiting' && !expired ? 'waiting' : 'cancelled',
      terminalOutcome: expired ? 'expired' : phase === 'waiting' ? null : phase,
    });
  }

  public rejectWaiting(requestId: string): void {
    if (this.current() && this.transfer?.phase === 'waiting' && this.transfer.transferId === requestId)
      this.publishProgress({
        ...this.transfer,
        phase: 'failed',
        heldCount: 0,
        terminalOutcome: this.now() >= this.transfer.deadlineMs ? 'expired' : 'failed',
      });
  }

  /** Explicit stop invalidates a transfer before any asynchronous commands settle. */
  public cancelHandoff(): void {
    this.#handoffGeneration += 1;
    if (this.transfer?.mode === 'dailyWork')
      this.publishProgress({ ...this.transfer, phase: 'cancelled', terminalOutcome: 'cancelled' });
    this.handoffState = undefined;
    this.reconcileSelection();
    if (this.current()) this.publishSelection(this.selectionPayload());
  }

  public activate(sessionId: string, activationRequestId?: string): Promise<boolean> {
    return this.enqueue(this.activateNow(sessionId, activationRequestId));
  }

  /** The label of a local session running daily work, other than `exceptSessionId`. */
  public activeSession(exceptSessionId: string): string | undefined {
    this.prune();
    return [...this.participants.values()].find(
      (participant) =>
        participant.active && participant.sessionId !== exceptSessionId && !participant.sessionId.startsWith('peer/'),
    )?.label;
  }

  /** An actually running local participant, never a staged activation or transfer. */
  public activeSessionId(): string | undefined {
    this.prune();
    return [...this.participants.values()].find(
      (participant) => participant.active && !participant.sessionId.startsWith('peer/'),
    )?.sessionId;
  }
  /** Current eligible catalog, including discovered paired targets. */
  public liveCatalog(sourceSessionId: string): {
    devices?: readonly VoiceOwnershipDevice[];
    revision: string;
    targets: { sessionId: string; order: number; label: string }[];
  } {
    this.prune();
    return {
      revision: this.catalogRevision(),
      ...this.deviceCatalog(),
      targets: this.targetsFor(sourceSessionId, false)
        .slice(0, MAX_LIVE_TARGETS)
        .map(({ sessionId, order, label }) => ({ sessionId, order, label })),
    };
  }

  /** Resolve an eligible ordinal only from the current source catalog. */
  public resolveLiveTarget(sourceSessionId: string, ordinal: number, catalogRevision: string): string | undefined {
    this.prune();
    if (
      catalogRevision !== this.catalogRevision() ||
      !this.participants.has(sourceSessionId) ||
      !Number.isSafeInteger(ordinal) ||
      ordinal < 1 ||
      ordinal > MAX_LIVE_TARGETS
    )
      return undefined;
    const target = this.targetsFor(sourceSessionId, false).find((candidate) => candidate.order === ordinal);
    if (
      target &&
      !target.sessionId.startsWith('peer/') &&
      this.options.localTargetCurrent?.(target.sessionId) === false
    )
      return undefined;
    return target?.sessionId;
  }

  /**
   * Resolve a target currently advertised to this source. A new request must name the current catalog.
   * A waiting one was already accepted, so only its own target can end it: a handle names one session
   * incarnation, while the catalog revision also moves when an unrelated session changes.
   */
  private resolveTarget(sourceSessionId: string, targetHandle: string, catalogRevision: string, requestId?: string) {
    this.prune();
    if (!this.participants.get(sourceSessionId)?.active) return undefined;
    const accepted =
      this.transfer?.phase === 'waiting' &&
      this.transfer.transferId === requestId &&
      this.transfer.sourceSessionId === sourceSessionId
        ? this.transfer.targetSessionId
        : undefined;
    if (accepted === undefined && catalogRevision !== this.catalogRevision()) return undefined;
    return this.targetsFor(sourceSessionId).find(
      (target) => target.handle === targetHandle && (accepted === undefined || target.sessionId === accepted),
    );
  }

  public handoff(
    sourceSessionId: string,
    targetHandle: string,
    catalogRevision = this.catalogRevision(),
    sourceRequestId?: string,
    selection: VoiceDeviceSelection & { deadlineMs?: number } = {},
  ): Promise<boolean> {
    // Queueing behind a catalog delivery consumes the same transaction budget.
    const now = this.now();
    const deadlineMs = Math.min(selection.deadlineMs ?? Infinity, now + DAILY_TRANSFER_MS);
    const transactionDeadlineMono = this.mono() + (deadlineMs - now);
    return this.enqueue(
      Effect.gen({ self: this }, function* () {
        const target = this.resolveTarget(sourceSessionId, targetHandle, catalogRevision, sourceRequestId);
        const source = this.participants.get(sourceSessionId);
        if (source === undefined || target === undefined) return false;
        const endpoint = yield* Effect.try({
          try: () => resolveVoiceDevice(this.options.devices?.() ?? [], selection, catalogRevision),
          catch: deliveryError,
        }).pipe(Effect.orElseSucceed(() => false as const));
        if (endpoint === false) return false;
        const destination = endpoint ? this.options.coordinatorForDevice?.(endpoint) : this;
        if (!destination || !destination.current() || !this.current()) return false;
        // Never wait on a second coordinator: simultaneous opposite transfers must not deadlock.
        if (destination !== this) {
          const acquired = yield* Effect.acquireRelease(destination.operation.takeIfAvailable(1), (held) =>
            held ? destination.operation.release(1) : Effect.void,
          );
          if (!acquired) return false;
        }
        destination.prune();
        if (endpoint && destination.deviceId !== endpoint.logicalDeviceId) return false;
        const entry = this.directory.get(target.sessionId);
        const opening = entry?.handle === targetHandle && !this.participants.has(target.sessionId);
        if (opening && (destination !== this || !this.options.openDailyTarget)) return false;
        const cold = this.coldTargets.get(target.sessionId) === targetHandle;
        const coldHandle = destination.coldTargets.get(target.sessionId);
        let participant = destination.participants.get(target.sessionId);
        if (
          cold &&
          (!destination.options.checkColdTarget || !destination.options.warmTarget || coldHandle === undefined)
        )
          return false;
        // Unbound rows from another endpoint remain discovery-only. A genuinely idle
        // local session must prepare its advertised lease before releasing the source.
        const localIdle =
          opening ||
          (!opening &&
            !cold &&
            !target.sessionId.startsWith('peer/') &&
            participant?.deviceId === undefined &&
            destination === this &&
            !!this.options.idleTarget?.(target.sessionId));
        if (
          !opening &&
          this.options.devices &&
          !target.sessionId.startsWith('peer/') &&
          participant?.deviceId !== destination.deviceId &&
          !localIdle
        )
          return false;
        if (
          !opening &&
          !cold &&
          (!participant?.eligible || participant.active || destination.handleFor(participant) !== targetHandle)
        )
          return false;
        if (
          destination !== this &&
          (destination.pendingActivation || destination.activeSessionId() || destination.#liveSessionId())
        )
          return false;
        const endpointCurrent = () =>
          !endpoint ||
          (this.options.coordinatorForDevice?.(endpoint) === destination &&
            this.options
              .devices?.()
              .some(
                (row) =>
                  row.registrationId === endpoint.registrationId &&
                  row.logicalDeviceId === endpoint.logicalDeviceId &&
                  row.registrationGeneration === endpoint.registrationGeneration &&
                  row.deviceCatalogRevision === endpoint.deviceCatalogRevision,
              ));
        if (!endpointCurrent()) return false;
        const handoffId = sourceRequestId ?? this.createId();
        if (this.mono() >= transactionDeadlineMono) return false;
        const envelope: VoiceTransferEnvelope = {
          transferId: handoffId,
          sourceSessionId,
          targetSessionId: target.sessionId,
          targetDeviceId: destination.deviceId ?? 'unit-test',
          mode: 'dailyWork',
          phase: 'preparing',
          heldCount: 0,
          deadlineMs,
          terminalOutcome: null,
        };
        this.transfer = envelope;
        const generation = ++this.#handoffGeneration;
        this.#setHandoff({
          id: handoffId,
          phase: 'preparing',
          sourceSessionId,
          targetSessionId: target.sessionId,
        });
        const paired = target.sessionId.startsWith('peer/');
        const staged = {
          transactionDeadlineMono,
          ...(paired && {
            commitMode: 'origin_commit' as const,
            commitToken: this.createId(),
            activationRequestId: this.createId(),
          }),
          handoffId,
          controllerId: this.controllerId,
          leaseId: participant?.leaseId,
          revision: participant?.revision,
        };
        const current = () =>
          this.mono() < transactionDeadlineMono &&
          this.#handoffGeneration === generation &&
          this.current() &&
          destination.current() &&
          endpointCurrent() === true;
        const sourceStaged =
          sourceRequestId === undefined
            ? undefined
            : {
                transactionDeadlineMono,
                handoffId: sourceRequestId,
                controllerId: this.controllerId,
                leaseId: source.leaseId,
                revision: source.revision,
              };
        let activationOwner = destination;
        const fail = (restoreSource = false) =>
          Effect.gen({ self: this }, function* () {
            // The target may be activated when readiness fails. Fence it before
            // returning to source, and keep the staged browser lease throughout.
            const fenced =
              staged.leaseId !== undefined &&
              (yield* activationOwner.#sendAction(target.sessionId, 'fence', {
                ...staged,
                transactionDeadlineMono: this.mono() + VOICE_TARGET_READY_MS,
              }));
            if (destination !== this && destination.handoffState?.id === handoffId) {
              destination.handoffState = undefined;
              destination.reconcileSelection();
            }
            if (!this.current() || this.#handoffGeneration !== generation) return false;
            const failed: VoiceTransferEnvelope = {
              ...envelope,
              phase: 'failed',
              terminalOutcome: this.mono() >= transactionDeadlineMono ? 'expired' : 'failed',
            };
            this.transfer = failed;
            this.#setHandoff({ ...this.handoffState!, phase: 'failed' });
            this.transfer = undefined;
            if (destination !== this && destination.current()) destination.publishProgress(failed);
            const canRestore =
              restoreSource &&
              current() &&
              fenced &&
              !destination.options.releaseBlocked?.(target.sessionId) &&
              !this.options.releaseBlocked?.(sourceSessionId);
            if (
              this.matches(sourceSessionId, source) &&
              (this.participants.get(sourceSessionId)?.active || canRestore)
            ) {
              if (this.participants.get(sourceSessionId)?.active) this.setSelected(sourceSessionId);
              else {
                const rollback = {
                  handoffId,
                  controllerId: this.controllerId,
                  leaseId: source.leaseId,
                  revision: source.revision,
                  transactionDeadlineMono: Math.min(transactionDeadlineMono, this.mono() + VOICE_TARGET_READY_MS),
                };
                this.setSelected(null);
                if (!(yield* this.#sendAction(sourceSessionId, 'prepare', rollback, current))) return false;
                this.setSelected(sourceSessionId);
                if (
                  !(yield* this.#sendAction(sourceSessionId, 'activate', rollback, current)) ||
                  !(yield* this.#sendAction(sourceSessionId, 'readiness', rollback, current))
                ) {
                  yield* this.#sendAction(sourceSessionId, 'fence', {
                    ...rollback,
                    transactionDeadlineMono: this.mono() + VOICE_TARGET_READY_MS,
                  });
                  this.reconcileSelection();
                }
              }
            } else this.setSelected(null);
            return false;
          });
        if (opening) {
          const opened = yield* Effect.tryPromise({
            try: (signal) => this.options.openDailyTarget!(target.sessionId, entry.workspaceId, signal),
            catch: deliveryError,
          }).pipe(
            Effect.timeout(Math.max(0, transactionDeadlineMono - this.mono())),
            Effect.orElseSucceed(() => false),
          );
          participant = this.participants.get(target.sessionId);
          if (
            !opened ||
            !current() ||
            !participant?.eligible ||
            participant.active ||
            participant.deviceId !== undefined ||
            !this.options.idleTarget?.(target.sessionId)
          )
            return yield* fail();
          staged.leaseId = participant.leaseId;
          staged.revision = participant.revision;
        }
        if (cold) {
          const checked = yield* Effect.tryPromise({
            try: () => destination.options.checkColdTarget!(target.sessionId),
            catch: deliveryError,
          }).pipe(
            Effect.timeout(Math.max(0, Math.min(VOICE_TARGET_READY_MS, transactionDeadlineMono - this.mono()))),
            Effect.orElseSucceed(() => false),
          );
          if (!checked || !current() || this.coldTargets.get(target.sessionId) !== targetHandle) return yield* fail();
        } else if (!(yield* destination.#sendAction(target.sessionId, 'prepare', staged, current)) || !current())
          return yield* fail();
        if (
          (localIdle && !this.options.idleTarget?.(target.sessionId)) ||
          (participant && !destination.matches(target.sessionId, participant)) ||
          !this.matches(sourceSessionId, source)
        )
          return yield* fail();
        // The source remains selected while its accepted reply and physical
        // narration drain. The browser never sees an unstaged null owner.
        if (!(yield* this.#sendAction(sourceSessionId, 'deactivate', sourceStaged, current))) return yield* fail();
        if (
          (cold && destination.coldTargets.get(target.sessionId) !== coldHandle) ||
          (localIdle && !this.options.idleTarget?.(target.sessionId)) ||
          (participant && !destination.matches(target.sessionId, participant)) ||
          !current()
        )
          return yield* fail(true);
        // Legacy inactive acknowledgements do not prove physical release.
        if (this.options.releaseBlocked?.(sourceSessionId) || destination.options.releaseBlocked?.(target.sessionId))
          return yield* fail();
        this.transfer = { ...envelope, phase: 'rebinding' };
        destination.transfer = this.transfer;
        this.#setHandoff({ ...this.handoffState!, phase: 'rebinding' });
        if (destination !== this) {
          this.setSelected(null);
          destination.#setHandoff({ ...this.handoffState! });
        }
        destination.setSelected(target.sessionId);
        const targetReadyDeadlineMono = Math.min(transactionDeadlineMono, this.mono() + VOICE_TARGET_READY_MS);
        const ready = () =>
          current() &&
          this.mono() < targetReadyDeadlineMono &&
          (!localIdle || this.options.reboundTarget?.(target.sessionId) === activationOwner);
        if (cold) {
          // Only the client can open the paired media session after the source has released its hardware.
          while (ready() && destination.coldTargets.get(target.sessionId) === coldHandle) {
            const registration = destination.options.warmTarget!(target.sessionId);
            if (registration) {
              if (!registration.eligible || registration.active) return yield* fail();
              destination.update(target.sessionId, registration);
              participant = destination.participants.get(target.sessionId);
              staged.leaseId = registration.leaseId;
              staged.revision = registration.revision;
              break;
            }
            yield* Effect.sleep(100);
          }
          if (!participant || !ready() || !(yield* destination.#sendAction(target.sessionId, 'prepare', staged, ready)))
            return yield* fail(true);
        }
        if (localIdle) {
          // Browser connect rotates the session registration. Never lend the source's
          // lease to the target or accept a different incarnation at the same ordinal.
          while (current() && this.mono() < targetReadyDeadlineMono && this.options.idleTarget?.(target.sessionId))
            yield* Effect.sleep(100);
          const rebound = this.options.reboundTarget?.(target.sessionId);
          if (!rebound || rebound === this) return yield* fail(true);
          rebound.prune();
          const candidate = rebound.participants.get(target.sessionId);
          if (!candidate || candidate.leaseId !== staged.leaseId || candidate.revision !== staged.revision)
            return yield* fail(true);
          activationOwner = rebound;
          // Do not race a second handoff or activation on the newly bound endpoint.
          const held = yield* Effect.acquireRelease(
            rebound.operation.take(1).pipe(Effect.timeoutOption(Math.max(0, targetReadyDeadlineMono - this.mono()))),
            (permit) => (permit._tag === 'Some' ? rebound.operation.release(1) : Effect.void),
          );
          if (
            held._tag === 'None' ||
            !ready() ||
            !rebound.matches(target.sessionId, candidate) ||
            candidate.deviceId !== this.deviceId ||
            rebound.activeSessionId() ||
            rebound.#liveSessionId() ||
            rebound.options.releaseBlocked?.(target.sessionId)
          )
            return yield* fail(true);
        }
        if (!participant) return yield* fail();
        const activation = { ...staged, transactionDeadlineMono: targetReadyDeadlineMono };
        if (!(yield* activationOwner.#sendAction(target.sessionId, 'activate', activation, ready)) || !ready())
          return yield* fail(true);
        if (!(yield* activationOwner.#sendAction(target.sessionId, 'readiness', activation, ready)) || !ready())
          return yield* fail(true);
        if (paired) {
          const commitDeadline = Math.min(transactionDeadlineMono, this.mono() + VOICE_COMMIT_GRACE_MS);
          if (Math.floor(commitDeadline - this.mono()) <= 0) return yield* fail(true);
          const commit = { ...staged, transactionDeadlineMono: commitDeadline };
          const committed = yield* destination.#sendAction(target.sessionId, 'commit-activation', commit, current);
          // commit_uncertain: replay only this identity. Destination cannot promote after its own grace expires.
          if (
            !committed &&
            (!current() || !(yield* destination.#sendAction(target.sessionId, 'commit-activation', staged, current)))
          )
            return yield* fail(true);
          if (!current()) return yield* fail();
          destination.renewable = { target: participant, identity: staged };
        }
        // Both registrations address the same client. Commit the selected target on
        // its own coordinator and retire the staged selection without publishing a stop.
        if (localIdle) activationOwner.selectedSessionId = target.sessionId;
        destination.handoffState = undefined;
        this.handoffState = undefined;
        const committed: VoiceTransferEnvelope = { ...envelope, phase: 'committed', terminalOutcome: 'committed' };
        this.publishProgress(committed);
        if (localIdle) this.selectedSessionId = null;
        if (activationOwner !== this) activationOwner.publishProgress(committed);
        return true;
      }).pipe(Effect.scoped),
    );
  }

  public targetsFor(sourceSessionId: string, daily = true): Array<VoiceOwnershipTarget & { sessionId: string }> {
    this.prune();
    const targets = this.eligibleTargets(this.catalogGeneration).filter(
      (target) => target.sessionId !== sourceSessionId,
    );
    if (daily && this.participants.get(sourceSessionId)?.active && this.directory.size) {
      for (const [sessionId, { handle, label }] of this.directory) {
        if (sessionId !== sourceSessionId && !this.participants.has(sessionId))
          targets.push({ sessionId, handle, label });
      }
      targets.sort((a, b) => a.label.localeCompare(b.label) || a.sessionId.localeCompare(b.sessionId));
    }
    return targets.map((target, index) => ({ ...target, order: index + 1 }));
  }

  private invalidateCatalog(): void {
    this.catalogGeneration = { revision: this.catalogGeneration.revision + 1 };
  }

  private current(): boolean {
    return this.options.current?.() ?? true;
  }

  private deviceCatalog() {
    return this.options.devices
      ? { devices: this.current() ? this.options.devices().map((device) => ({ ...device })) : [] }
      : {};
  }

  public catalogRevision(): string {
    this.prune();
    const deviceRevision = this.current() ? this.options.devices?.()[0]?.deviceCatalogRevision : undefined;
    if (deviceRevision !== this.deviceRevision) {
      this.deviceRevision = deviceRevision;
      this.invalidateCatalog();
    }
    return `catalog-${this.controllerId}-${String(this.catalogGeneration.revision)}`;
  }

  public catalog(sessionId: string): VoiceOwnershipTarget[] {
    return this.targetsFor(sessionId)
      .slice(0, VOICE_OWNERSHIP_MAX_TARGETS)
      .map(({ sessionId: _sessionId, ...target }) => target);
  }

  /** Delivers each catalog independently and resolves with the deliveries that failed. */
  public publishCatalogs(
    sessionIds?: readonly string[],
    current: (sessionId: string) => boolean = () => true,
    delivered?: (sessionId: string, revision: string) => void,
  ): Promise<Array<{ sessionId: string; error: unknown }>> {
    return this.enqueue(
      Effect.gen({ self: this }, function* () {
        this.prune();
        const participants =
          sessionIds === undefined
            ? [...this.participants.values()]
            : sessionIds.flatMap((sessionId) => {
                const participant = this.participants.get(sessionId);
                return participant === undefined ? [] : [participant];
              });
        const failed: Array<{ sessionId: string; error: unknown }> = [];
        for (const participant of participants) {
          const { sessionId } = participant;
          const valid = () => {
            this.prune();
            return this.current() && current(sessionId) && this.participants.get(sessionId) === participant;
          };
          if (!valid()) continue;
          const revision = this.catalogRevision();
          const command: VoiceOwnershipCommand = {
            version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
            commandId: this.createId(),
            action: 'catalog',
            targets:
              this.options.devices && !participant.sessionId.includes('/')
                ? this.targetsFor(participant.sessionId).slice(0, VOICE_OWNERSHIP_MAX_TARGETS)
                : this.catalog(participant.sessionId),
            ...this.deviceCatalog(),
            catalogRevision: revision,
          };
          yield* this.#send(sessionId, command).pipe(
            Effect.flatMap((acknowledgement) =>
              Effect.try({
                try: () => {
                  if (!valid()) return;
                  if (
                    !acknowledgement.ok ||
                    acknowledgement.commandId !== command.commandId ||
                    acknowledgement.action !== 'catalog'
                  )
                    throw new VoiceDeliveryError({ message: 'Invalid or rejected voice catalog acknowledgement.' });
                  this.#applyAcknowledgement(sessionId, acknowledgement);
                  delivered?.(sessionId, revision);
                },
                catch: deliveryError,
              }),
            ),
            // An unavailable participant must not starve the healthy ones behind it.
            Effect.catch((error) =>
              Effect.sync(() => {
                if (valid()) failed.push({ sessionId, error });
              }),
            ),
          );
        }
        this.reconcileSelection();
        return failed;
      }),
    );
  }

  private enqueue<T>(operation: Effect.Effect<T>): Promise<T> {
    return Effect.runPromiseWith(Context.empty())(this.operation.withPermit(operation));
  }

  private activateNow(sessionId: string, activationRequestId?: string) {
    return Effect.gen({ self: this }, function* () {
      this.prune();
      const target = this.participants.get(sessionId);
      if (!this.current() || target === undefined || !target.eligible) return false;
      if (this.options.devices && !sessionId.startsWith('peer/') && target.deviceId !== this.deviceId) return false;
      const live = this.#liveSessionId();
      if (live !== null && live !== sessionId) return false;
      const activeOthers = [...this.participants.values()]
        .filter(
          (participant) =>
            participant.active && participant.sessionId !== sessionId && !participant.sessionId.startsWith('peer/'),
        )
        .sort((left, right) => left.sessionId.localeCompare(right.sessionId));
      for (const participant of activeOthers) {
        if (!this.matches(participant.sessionId, participant)) return false;
        if (!(yield* this.#sendAction(participant.sessionId, 'deactivate'))) {
          if (!this.matches(sessionId, target)) return false;
          yield* this.#sendAction(sessionId, 'deactivate');
          this.reconcileSelection();
          return false;
        }
      }
      if (!this.matches(sessionId, target)) return false;
      if (target.active) {
        this.setSelected(sessionId);
        return true;
      }
      if (this.options.releaseBlocked?.(sessionId)) return false;
      // The target reports inactive until capture is live and stops syncing while it
      // starts, so hold its selection and lease until the activate reply settles.
      this.pendingActivation = target;
      this.setSelected(sessionId);
      const activated = yield* this.#sendAction(
        sessionId,
        'activate',
        activationRequestId ? { activationRequestId } : undefined,
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.pendingActivation = undefined;
          }),
        ),
      );
      if (activated) return true;
      this.reconcileSelection();
      return false;
    });
  }

  /** The session whose activation is in flight, while it is still the same incarnation. */
  private activating(): string | undefined {
    const target = this.pendingActivation;
    return target !== undefined && this.matches(target.sessionId, target) ? target.sessionId : undefined;
  }

  #send(sessionId: string, command: VoiceOwnershipCommand) {
    return Effect.tryPromise({ try: () => this.delivery.send(sessionId, command), catch: deliveryError });
  }

  #sendAction(
    sessionId: string,
    action: Exclude<VoiceOwnershipAction, 'catalog'>,
    staged?: Partial<VoiceOwnershipCommand>,
    current: () => boolean = () => true,
  ) {
    return Effect.gen({ self: this }, function* () {
      const command: VoiceOwnershipCommand = {
        version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
        commandId: this.createId(),
        action,
        ...staged,
      };
      const expected = this.participants.get(sessionId);
      const deadline = command.transactionDeadlineMono;
      if (!this.current() || !current() || (deadline !== undefined && this.mono() >= deadline)) return false;
      const send = this.#send(sessionId, command);
      const acknowledgement = yield* (
        deadline === undefined ? send : send.pipe(Effect.timeout(Math.max(0, deadline - this.mono())))
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (!this.current() || !current() || !acknowledgement || (deadline !== undefined && this.mono() >= deadline))
        return false;
      if (acknowledgement.commandId !== command.commandId || acknowledgement.action !== action) return false;
      this.prune();
      const participant = this.participants.get(sessionId);
      if (
        !participant ||
        !expected ||
        participant.leaseId !== expected.leaseId ||
        participant.deviceId !== expected.deviceId ||
        participant.revision !== expected.revision
      )
        return false;
      if (
        !acknowledgement.ok ||
        (command.leaseId !== undefined &&
          (command.leaseId !== participant.leaseId || command.revision !== participant.revision))
      )
        return false;
      const expectedActive =
        action === 'commit-activation' ||
        action === 'renew-activation' ||
        (!command.commitMode && (action === 'activate' || action === 'readiness'));
      if (acknowledgement.active !== expectedActive) return false;
      this.#applyAcknowledgement(sessionId, acknowledgement);
      return true;
    });
  }

  private matches(sessionId: string, expected: Participant): boolean {
    const current = this.participants.get(sessionId);
    return (
      this.current() &&
      current !== undefined &&
      current.deviceId === expected.deviceId &&
      current.leaseId === expected.leaseId &&
      current.revision === expected.revision &&
      current.eligible
    );
  }

  #applyAcknowledgement(sessionId: string, acknowledgement: VoiceOwnershipAcknowledgement): void {
    const participant = this.participants.get(sessionId);
    if (participant === undefined) return;
    if (!acknowledgement.active && this.renewable?.target.sessionId === sessionId) this.renewable = undefined;
    if (participant.active !== acknowledgement.active) {
      participant.active = acknowledgement.active;
      this.invalidateCatalog();
    }
    participant.lastSeen = this.now();
  }

  private handleFor(participant: Participant): string {
    return `${participant.leaseId}:${String(participant.revision)}`;
  }

  private prune(): void {
    if (!this.current()) {
      if (this.participants.size || this.coldTargets.size) this.invalidateCatalog();
      this.coldTargets.clear();
      this.participants.clear();
      this.selectedSessionId = null;
      this.handoffState = undefined;
      this.transfer = undefined;
      return;
    }
    const cutoff = this.now() - this.leaseMs;
    const activating = this.activating();
    let changed = false;
    for (const [sessionId, participant] of this.participants) {
      if (participant.lastSeen >= cutoff || sessionId === activating) continue;
      if (this.renewable?.target.sessionId === sessionId) this.renewable = undefined;
      this.participants.delete(sessionId);
      changed = true;
    }
    if (changed) {
      this.invalidateCatalog();
      this.reconcileSelection();
    }
  }

  private reconcileSelection(): void {
    if (
      this.transfer?.phase === 'waiting' &&
      !this.participants.get(this.transfer.sourceSessionId)?.active &&
      this.current()
    )
      this.publishProgress({ ...this.transfer, phase: 'cancelled', terminalOutcome: 'cancelled', heldCount: 0 });
    if (this.handoffState?.phase === 'preparing' && this.participants.has(this.handoffState.sourceSessionId)) {
      this.setSelected(this.handoffState.sourceSessionId);
      return;
    }
    if (
      this.handoffState?.phase === 'rebinding' &&
      this.handoffState.targetSessionId &&
      this.transfer?.targetDeviceId === (this.deviceId ?? 'unit-test')
    ) {
      this.setSelected(this.handoffState.targetSessionId);
      return;
    }
    const activating = this.activating();
    if (activating !== undefined) {
      this.setSelected(activating);
      return;
    }
    const selected =
      (this.selectedSessionId === null ? undefined : this.participants.get(this.selectedSessionId))?.active === true
        ? this.selectedSessionId
        : ([...this.participants.values()]
            .filter((participant) => participant.active)
            .sort((left, right) => left.sessionId.localeCompare(right.sessionId))[0]?.sessionId ?? null);
    this.setSelected(selected);
  }

  private setSelected(sessionId: string | null): void {
    if (this.selectedSessionId === sessionId) return;
    this.selectedSessionId = sessionId;
    if (this.current()) this.publishSelection(this.selectionPayload());
  }

  #setHandoff(state: NonNullable<BrowserVoiceOwnershipPayload['handoff']>): void {
    recordVoiceStage(this.telemetry, 'voiceOwnershipCoordinator', { stage: 'transfer', transfer_phase: state.phase });
    this.handoffState = state;
    if (this.current()) this.publishSelection(this.selectionPayload());
  }

  private selectionPayload(): BrowserVoiceOwnershipPayload {
    return {
      type: 'browser-media-session',
      deviceId: this.deviceId ?? 'unit-test',
      version: VOICE_OWNERSHIP_PROTOCOL_VERSION,
      activeSessionId:
        this.transfer?.mode === 'live'
          ? this.transfer.phase === 'committed'
            ? this.transfer.targetDeviceId === this.deviceId
              ? this.transfer.targetSessionId
              : null
            : this.transfer.sourceSessionId
          : this.selectedSessionId,
      ...(this.transfer && { transfer: this.transfer }),
      ...(this.handoffState ? { handoff: this.handoffState } : {}),
    };
  }
}
