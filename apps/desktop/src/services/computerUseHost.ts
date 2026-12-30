import {
  desktopKeyView,
  desktopKeyRefusal,
  validKeyPress,
  type ComputerControlScreen,
} from '@agimon-ai/po-core/liveDesktop';
import { Duration, Effect } from 'effect';

import { ComputerUseBackendError } from '../dataTypes/computerUseErrors';
import { DesktopLifecycleFailure } from '../dataTypes/desktopErrors';
import type {
  ComputerUseBackend,
  DesktopComputerUsePolicySnapshot,
  ComputerUseFailureDetails,
  LiveEvent,
  PolicyChange,
  ComputerUseDesktopRequest,
  ComputerUseDesktopResponse,
  ComputerUseStopResult,
} from '../types/computerUse';
import { COMPUTER_USE_IPC_RESPONSE, computerUseAccess } from '../types/computerUse';
import type { DesktopPermissionsAccess } from '../types/permissions';
import { allowed, exactKeys, record, speed, validateLive, validFence, type LiveGrant } from './liveDesktopValidation';
import { protectedApp } from './protectedApps';
const disabled: DesktopComputerUsePolicySnapshot = {
  enabled: false,
  liveDesktop: {
    enabled: false,
    vision: false,
    control: false,
    hybridInput: false,
    defaultRetention: 'ephemeral',
    cursorSpeed: 'normal',
  },
};
const MAX_DURATION_SECONDS = 1800;
const MAX_CONFIRMATION_AGE_MS = 2 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5_000;
const MAX_USED_CONFIRMATIONS = 1024;

type BackgroundOwner = { readonly bundle: string; readonly pid: number; readonly windowId: string };

type ValidatedActivation = {
  readonly desktop?: boolean;
  readonly background?: BackgroundOwner;
  live?: LiveGrant;
  readonly requestId: string;
  readonly durationSeconds: number | undefined;
  /** Ordinary access only. */
  readonly control?: boolean;
  readonly hear?: boolean;
};

type ActiveGrant = {
  keyView?: ReturnType<typeof desktopKeyView>;
  readonly desktop?: boolean;
  readonly background?: BackgroundOwner;
  expiryTimer?: ReturnType<typeof setTimeout>;
  queue?: Promise<void>;
  readonly requestId: string;
  live?: LiveGrant;
  readonly sessionId: string;
  readonly grantId: string;
  readonly runId: string;
  /** Undefined when access lasts until it is stopped. */
  readonly expiresAt: number | undefined;
  nextSequence: number;
  captureEpoch?: number;
  /** False when the person approved seeing only. Live carries its own capabilities. */
  readonly control: boolean;
  readonly hear: boolean;
};

export interface ComputerUseHostOptions {
  readonly backend: ComputerUseBackend;
  readonly hostGeneration: string;
  readonly now: () => number;
  readonly newId: () => string;
  readonly enabled?: () => boolean;
  readonly policy?: () => DesktopComputerUsePolicySnapshot;
  /** macOS privacy permissions, independent of the computer-use setting so voice can ask for the microphone. */
  readonly permissions?: DesktopPermissionsAccess;
  /** Registers the emergency shortcut, returning cleanup only if registration succeeded. */
  readonly registerEmergencyStop?: (stop: () => void) => (() => void) | undefined;
  /** Reports failures nobody awaits, such as finalizing an expired grant. */
  readonly onNotice?: (message: string) => void;
}

function expired(grant: ActiveGrant, now: number): boolean {
  return grant.expiresAt !== undefined && grant.expiresAt <= now;
}

/** Absent means no limit. An older Po still sends the limit its approval showed, so keep to it. */
function durationOf(payload: unknown): number | undefined {
  const duration = record(payload)?.durationSeconds;
  if (duration === undefined) return undefined;
  if (!Number.isInteger(duration) || (duration as number) < 1 || (duration as number) > MAX_DURATION_SECONDS) {
    throw new Error(`durationSeconds must be between 1 and ${String(MAX_DURATION_SECONDS)}.`);
  }
  return duration as number;
}

function grantIdOf(payload: unknown): string | undefined {
  const grantId = record(payload)?.grantId;
  return typeof grantId === 'string' && grantId !== '' ? grantId : undefined;
}

function sequenceOf(payload: unknown): number {
  const sequence = record(payload)?.sequence;
  if (!Number.isSafeInteger(sequence) || (sequence as number) < 1)
    throw new Error('A positive action sequence is required.');
  return sequence as number;
}

function boundedString(value: unknown, name: string, maximum: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum)
    throw new Error(`${name} must be a non-empty string no longer than ${String(maximum)} characters.`);
  return value;
}

function actionOf(payload: unknown, live?: LiveGrant): Record<string, unknown> {
  const action = record(record(payload)?.action);
  if (action === undefined) throw new Error('A semantic action is required.');

  const kind = action.kind;
  if (kind === 'launch') {
    if (live) throw new Error('Launch is unavailable for Live Desktop.');
    exactKeys(action, ['kind', 'app']);
    boundedString(action.app, 'app', 256);
    return action;
  }
  boundedString(action.snapshotId, 'snapshotId', 1024);
  boundedString(action.elementRef, 'elementRef', 256);
  if (
    kind === 'press' ||
    kind === 'focus' ||
    kind === 'expand' ||
    kind === 'collapse' ||
    kind === 'toggle' ||
    kind === 'check' ||
    kind === 'uncheck' ||
    kind === 'scroll_to' ||
    kind === 'enter_fullscreen' ||
    kind === 'exit_fullscreen'
  ) {
    exactKeys(action, ['kind', 'snapshotId', 'elementRef']);
    return action;
  }
  if (kind === 'key_press') {
    if (!validKeyPress(action)) throw new Error('Invalid key press.');
    return action;
  }
  if (kind === 'type') {
    exactKeys(action, ['kind', 'snapshotId', 'elementRef', 'text']);
    if (typeof action.text !== 'string' || action.text.length > 16_384) throw new Error('text is too long.');
    return action;
  }
  if (kind === 'select') {
    exactKeys(action, ['kind', 'snapshotId', 'elementRef', 'value']);
    if (typeof action.value !== 'string' || action.value.length > 16_384) throw new Error('value is too long.');
    return action;
  }
  if (kind === 'set_value') {
    exactKeys(action, ['kind', 'snapshotId', 'elementRef', 'value', 'sensitiveBundleId']);
    if (typeof action.value !== 'string' || action.value.length > 16_384) throw new Error('value is too long.');
    if (action.sensitiveBundleId !== undefined) boundedString(action.sensitiveBundleId, 'sensitiveBundleId', 256);
    return action;
  }
  if (kind === 'scroll') {
    exactKeys(action, ['kind', 'snapshotId', 'elementRef', 'direction', 'amount']);
    if (!['up', 'down', 'left', 'right'].includes(action.direction as string))
      throw new Error('A supported semantic scroll direction is required.');
    const amount = action.amount;
    if (
      amount !== 'line' &&
      amount !== 'page' &&
      !(Number.isInteger(amount) && (amount as number) >= 1 && (amount as number) <= 100)
    )
      throw new Error('A supported semantic scroll amount is required.');
    return action;
  }
  if (kind === 'perform') {
    exactKeys(action, ['kind', 'snapshotId', 'elementRef', 'action']);
    if (typeof action.action !== 'string' || !/^AX[A-Za-z]{1,62}$/u.test(action.action))
      throw new Error('A native accessibility action name such as AXShowMenu is required.');
    return action;
  }
  throw new Error(
    'Only press, focus, set_value, scroll, perform, launch, expand, collapse, toggle, check, uncheck, select, scroll_to, enter_fullscreen, exit_fullscreen, key_press, and type actions are supported.',
  );
}
function activationRequest(payload: unknown, now: number): ValidatedActivation {
  const activation = record(payload);
  if (activation === undefined) throw new Error('A frozen activation confirmation is required.');
  if (activation.grantMode === 'live_desktop')
    return {
      requestId: boundedString(activation.requestId, 'requestId', 128),
      durationSeconds: durationOf(activation),
      live: validateLive(activation, now),
    };
  exactKeys(
    activation,
    [
      'requestId',
      'target',
      'durationSeconds',
      'createdAt',
      'confirmationExpiresAt',
      'confirmedAt',
      'traceConsent',
      'execution',
      'access',
      'caller',
    ],
    'activation',
  );
  const requestId = boundedString(activation.requestId, 'requestId', 128);
  durationOf(activation);
  if (!Number.isInteger(activation.createdAt) || !Number.isInteger(activation.confirmationExpiresAt))
    throw new Error('Activation confirmation timestamps are required.');
  const createdAt = activation.createdAt as number;
  const confirmationExpiresAt = activation.confirmationExpiresAt as number;
  if (
    createdAt > now + MAX_CLOCK_SKEW_MS ||
    confirmationExpiresAt <= now ||
    confirmationExpiresAt <= createdAt ||
    confirmationExpiresAt - createdAt > MAX_CONFIRMATION_AGE_MS
  )
    throw new Error('The activation confirmation is stale or invalid.');
  if (
    !Number.isInteger(activation.confirmedAt) ||
    (activation.confirmedAt as number) < createdAt ||
    (activation.confirmedAt as number) > now + MAX_CLOCK_SKEW_MS ||
    (activation.confirmedAt as number) >= confirmationExpiresAt
  )
    throw new Error('An approved in-app activation confirmation is required.');
  const target = record(activation.target);
  const desktop = target?.scope === 'desktop';
  if (activation.traceConsent !== undefined && typeof activation.traceConsent !== 'boolean')
    throw new Error('traceConsent must be a boolean.');
  if (desktop && activation.traceConsent === true)
    throw new Error('Trace consent applies to one approved window only.');
  const access = computerUseAccess(activation);
  if (activation.traceConsent === true && !access.record) throw new Error('Trace consent needs record access.');
  if (desktop) exactKeys(target, ['scope'], 'target');
  else if (target !== undefined) {
    exactKeys(target, ['bundleId', 'applicationName', 'processId', 'windowId', 'windowTitle'], 'target');
    if (protectedApp(boundedString(target.bundleId, 'bundleId', 512)))
      throw new Error('Po cannot see or control macOS security windows.');
    boundedString(target.applicationName, 'applicationName', 256);
    boundedString(target.windowId, 'windowId', 256);
    boundedString(target.windowTitle, 'windowTitle', 1024);
    if (!Number.isInteger(target.processId) || (target.processId as number) < 1)
      throw new Error('A positive target processId is required.');
  }

  const caller = record(activation.caller);
  if (caller === undefined) throw new Error('Trusted activation caller metadata is required.');
  if (caller.locality === 'fast') {
    exactKeys(caller, ['locality', 'requestId', 'channel'], 'caller');
    if (
      caller.requestId !== requestId ||
      (caller.channel !== 'web' && caller.channel !== 'phone') ||
      !desktop ||
      !access.control ||
      !access.hear ||
      access.record ||
      activation.traceConsent !== false
    )
      throw new Error('Invalid Fast activation.');
  } else {
    if (caller.locality !== 'approval') throw new Error('An approved in-app activation caller is required.');
    exactKeys(caller, ['locality', 'approvalId'], 'caller');
    boundedString(caller.approvalId, 'approvalId', 128);
  }
  if (target === undefined) throw new Error('An explicit application window or whole-desktop target is required.');
  const execution = activation.execution;
  if (execution !== undefined && (execution !== 'background' || desktop || access.hear || access.record))
    throw new Error('Background access requires one window without sound or recording.');
  const background =
    execution === 'background'
      ? {
          bundle: String(target.bundleId).toLowerCase(),
          pid: Number(target.processId),
          windowId: String(target.windowId),
        }
      : undefined;
  return {
    requestId,
    desktop,
    durationSeconds: durationOf(activation),
    control: access.control,
    hear: access.hear,
    background,
  };
}

export class ComputerUseHost {
  readonly permissions: DesktopPermissionsAccess | undefined;
  readonly #backend: ComputerUseBackend;
  readonly #hostGeneration: string;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #policy: () => DesktopComputerUsePolicySnapshot;
  #lastPolicy: DesktopComputerUsePolicySnapshot;
  #controlQueue = Promise.resolve();
  #liveGrant: ActiveGrant | undefined;
  #termination: Promise<boolean> | 'quarantined' | undefined;
  // Keep tombstones for the entire confirmation validity window, including
  // requests cancelled while still queued behind an unrelated operation.
  readonly #attempts = new Map<string, number>();
  readonly #revokedGrants = new Map<string, string>();
  readonly #policyListeners = new Set<(value: PolicyChange) => void>();
  readonly #liveListeners = new Set<(sessionId: string, value: LiveEvent) => void>();
  readonly #onNotice: ((message: string) => void) | undefined;
  readonly #registerEmergencyStop: ComputerUseHostOptions['registerEmergencyStop'];
  #unregisterEmergencyStop: (() => void) | undefined;
  readonly #grants = new Map<string, ActiveGrant>();
  // Keep a background window reserved until native operations have been revoked.
  readonly #draining = new Set<ActiveGrant>();
  #shortcutGeneration = 0;
  readonly #finalizations = new Map<string, Promise<ComputerUseStopResult>>();
  #queue: Promise<void> = Promise.resolve();
  readonly #usedConfirmations = new Set<string>();
  readonly #confirmationOrder: string[] = [];
  #revoked = false;
  #revocationGeneration = 0;
  #providerChangedAt = 0;

  readonly #availabilityListeners = new Set<() => void>();

  constructor(options: ComputerUseHostOptions) {
    this.#backend = options.backend;
    this.#hostGeneration = options.hostGeneration;
    this.#now = options.now;
    this.#newId = options.newId;
    this.#policy = options.policy ?? (() => ({ ...disabled, enabled: options.enabled?.() === true }));
    this.#onNotice = options.onNotice;
    this.#registerEmergencyStop = options.registerEmergencyStop;
    this.permissions = options.permissions;
    this.#lastPolicy = structuredClone(this.policy);
    this.#backend.subscribeLive?.(
      (event) => this.#receive(event),
      (frame) => {
        frame.bytes.fill(0);
      },
    );
  }

  get policy(): DesktopComputerUsePolicySnapshot {
    try {
      if (!this.#revoked) return this.#policy();
    } catch {
      /* fail closed */
    }
    return disabled;
  }
  get enabled() {
    return this.policy.enabled;
  }
  subscribePolicy(listener: (change: PolicyChange) => void) {
    this.#policyListeners.add(listener);
    return () => this.#policyListeners.delete(listener);
  }
  subscribeLive(listener: (sessionId: string, value: LiveEvent) => void) {
    this.#liveListeners.add(listener);
    return () => this.#liveListeners.delete(listener);
  }
  #receive(value: LiveEvent) {
    const grant = this.#liveGrant,
      live = grant?.live;
    if (
      !grant ||
      !live ||
      value.grantId !== grant.grantId ||
      !Number.isSafeInteger(value.epoch) ||
      value.epoch < live.epoch
    )
      return;
    live.epoch = value.epoch;
    if (['seal', 'seal_ack', 'sealed'].includes(value.event)) live.sealed = true;
    if (live.sealed || ['takeover', 'paused', 'pause_ack'].includes(value.event)) live.paused = true;
    if (
      ['permission_lost', 'target_changed', 'display_changed', 'filter_uncertain', 'error', 'stopped'].includes(
        value.event,
      )
    )
      void this.#terminate(grant);
    for (const listener of this.#liveListeners) listener(grant.sessionId, value);
  }
  subscribeAvailability(listener: () => void): () => void {
    this.#availabilityListeners.add(listener);
    return () => {
      this.#availabilityListeners.delete(listener);
    };
  }
  async refreshAvailability(providerChanged = false): Promise<void> {
    if (providerChanged) this.#providerChangedAt = this.#now();
    const policy = this.policy,
      previous = this.#lastPolicy;
    this.#lastPolicy = structuredClone(policy);
    const parent = policy.enabled !== previous.enabled;
    if (parent) for (const listener of this.#availabilityListeners) listener();
    if (
      !parent &&
      !providerChanged &&
      (!policy.enabled || JSON.stringify(policy.liveDesktop) === JSON.stringify(previous.liveDesktop))
    )
      return;
    const grant = this.#liveGrant;
    const revoked =
      policy.enabled && grant?.live && (providerChanged || !allowed(grant.live, policy)) ? grant : undefined;
    const cleanup = revoked ? this.#terminate(revoked) : undefined;
    for (const listener of this.#policyListeners)
      listener({
        policy,
        ...(revoked
          ? {
              revokedGrants: [
                {
                  sessionId: revoked.sessionId,
                  grantId: revoked.grantId,
                  reason: providerChanged ? 'live_provider_changed' : 'live_policy_disabled',
                },
              ],
            }
          : {}),
      });
    if (!policy.enabled) await this.stopActive('global_setting_disabled', false);
    await cleanup;
  }
  #rememberAttempt(key: string) {
    const now = this.#now();
    for (const [entry, until] of this.#attempts) {
      if (until > now) break;
      this.#attempts.delete(entry);
    }
    this.#attempts.delete(key);
    this.#attempts.set(key, now + MAX_CONFIRMATION_AGE_MS + MAX_CLOCK_SKEW_MS);
  }
  async emergencyStop(input: {
    sessionId: string;
    activationAttemptId?: string;
    grantId?: string;
    revocationGeneration: number;
  }) {
    const { sessionId, activationAttemptId, grantId, revocationGeneration } = input;
    if (!Number.isSafeInteger(revocationGeneration) || revocationGeneration < 0 || (!activationAttemptId && !grantId))
      throw new Error('Invalid emergency stop.');
    if (activationAttemptId !== undefined) boundedString(activationAttemptId, 'activationAttemptId', 128);
    if (grantId !== undefined) boundedString(grantId, 'grantId', 128);
    const grant = this.#liveGrant;
    if (activationAttemptId) this.#rememberAttempt(JSON.stringify([sessionId, activationAttemptId]));
    const previous = grantId ? this.#revokedGrants.get(this.#finalizationKey(sessionId, grantId)) : undefined;
    if (previous && (!activationAttemptId || previous === activationAttemptId)) return { status: 'confirmed_revoked' };
    if (
      !grant ||
      sessionId !== grant.sessionId ||
      (activationAttemptId && activationAttemptId !== grant.live?.attempt) ||
      (grantId && grantId !== grant.grantId)
    )
      return { status: 'no_grant_created' };
    return { status: (await this.#terminate(grant, 'stop')) ? 'confirmed_revoked' : 'quarantined' };
  }
  #terminate(grant: ActiveGrant, source: 'stop' | 'cleanup' = 'cleanup'): Promise<boolean> {
    if (this.#liveGrant !== grant) return Promise.resolve(false);
    // Only an explicit Stop can retry unverified cleanup. Share any in-flight check.
    if (this.#termination === 'quarantined') {
      if (source !== 'stop') return Promise.resolve(false);
    } else if (this.#termination) return this.#termination;
    this.#revocationGeneration++;
    this.#clearActiveGrant(grant);
    this.#termination = (async () => {
      try {
        const confirmed = await Effect.runPromise(
          Effect.tryPromise({
            try: () => Promise.resolve().then(() => this.#backend.emergencyStop?.(grant.grantId)),
            catch: (original) => new DesktopLifecycleFailure({ original }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(2500),
              orElse: () => Effect.succeed(false as const),
            }),
          ),
        );
        if (confirmed === true) {
          if (grant.live) {
            this.#revokedGrants.set(this.#finalizationKey(grant.sessionId, grant.grantId), grant.live.attempt);
            if (this.#revokedGrants.size > MAX_USED_CONFIRMATIONS)
              this.#revokedGrants.delete(this.#revokedGrants.keys().next().value!);
          }
          this.#liveGrant = undefined;
          this.#termination = undefined;
          return true;
        }
      } catch {
        /* No verified exit. */
      }
      this.#termination = 'quarantined';
      this.#onNotice?.('Live Desktop cleanup unconfirmed. Computer use quarantined.');
      return false;
    })();
    return this.#termination;
  }
  handle(request: ComputerUseDesktopRequest, signal?: AbortSignal): Promise<ComputerUseDesktopResponse> {
    // A stop must also invalidate confirmations waiting behind another activation.
    const generation = this.#revocationGeneration;
    const run = () => this.#handle(request, signal, generation);
    const grant = this.#grants.get(request.sessionId);
    if (request.operation === 'stop' && (grant?.live || grant?.background)) return run();
    // Reads on separate apps can overlap. Order each window's reads and writes, but serialize
    // dispatch itself across the desktop. No grant is acquired while a model is reasoning.
    if (grant?.background && (request.operation === 'observe' || request.operation === 'act')) {
      const queued = (grant.queue ?? Promise.resolve()).then(() => {
        if (request.operation === 'observe') return run();
        const result = this.#queue.then(run);
        this.#queue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      });
      grant.queue = queued.then(
        () => undefined,
        () => undefined,
      );
      return queued;
    }
    if (['emergency_stop', 'lease_status', 'resync_sequence'].includes(request.operation)) return run();
    const control = ['pause', 'resume', 'seal', 'set_cursor_speed'].includes(request.operation);
    const result = (control ? this.#controlQueue : this.#queue).then(run);
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    if (control) this.#controlQueue = done;
    else this.#queue = done;
    return result;
  }
  async #control(request: ComputerUseDesktopRequest) {
    const grant = this.#authorized(request),
      live = grant.live,
      p = record(request.payload)!;
    if (!live && request.operation === 'seal' && this.#backend.control) {
      const epoch = p.minEpoch;
      if (
        p.keepActiveForInput !== true ||
        typeof epoch !== 'number' ||
        !Number.isSafeInteger(epoch) ||
        epoch <= (grant.captureEpoch ?? 0)
      )
        throw new Error('Invalid capture seal.');
      // Close observations before awaiting recorder/trace drain. Keep the
      // authorized input grant alive, even when capture cannot be finalized.
      grant.captureEpoch = epoch;
      const ack = record(await this.#backend.control(grant.grantId, 'seal', p));
      if (this.#authorized(request) !== grant || ack?.event !== 'seal_ack' || ack.epoch !== epoch)
        throw new Error('Capture seal failed.');
      return this.#success(request, { event: 'seal_ack', epoch });
    }
    if (!live || !this.#backend.control || !allowed(live, this.policy)) throw new Error('Live control unavailable.');
    const method = request.operation;
    if (method === 'resume') {
      if (
        p.expectedRequestId !== grant.requestId ||
        p.expectedEpoch !== live.epoch ||
        p.expectedPhase !== (live.sealed ? 'sealed' : 'paused_takeover') ||
        !live.paused ||
        typeof p.verifyUnsealed !== 'boolean' ||
        (live.sealed && p.verifyUnsealed !== true)
      )
        throw new Error('Stale resume.');
    } else if (method === 'set_cursor_speed') {
      if (!speed(p.cursorSpeed)) throw new Error('Invalid cursor speed.');
    } else if (method === 'annotate') {
      const annotation = record(p.annotation);
      if (
        !live.vision ||
        p.epoch !== live.epoch ||
        live.paused ||
        !annotation ||
        (annotation.clear !== undefined && (annotation.clear !== true || Object.keys(annotation).length !== 1)) ||
        (annotation.pendingApproval !== undefined &&
          (annotation.pendingApproval !== true || !record(annotation.rect) || annotation.durationMs !== undefined))
      )
        throw new Error('Invalid annotation.');
    } else {
      if (
        method === 'seal' &&
        (!Number.isSafeInteger(p.minEpoch) ||
          Number(p.minEpoch) < 1 ||
          (p.keepActiveForInput !== undefined && typeof p.keepActiveForInput !== 'boolean'))
      )
        throw new Error('Invalid seal.');
      live.paused = true;
      if (method === 'seal') live.sealed = true;
    }
    const previous = live.epoch;
    const result = await this.#backend.control(grant.grantId, method, p);
    const epoch = record(result)?.epoch;
    if (
      this.#grants.get(grant.sessionId) !== grant ||
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch < live.epoch ||
      (method === 'annotate' && epoch !== previous) ||
      (['resume', 'pause', 'seal'].includes(method) && epoch <= previous) ||
      (method === 'seal' && epoch < Number(p.minEpoch))
    )
      throw new Error('Invalid control acknowledgment.');
    if (method === 'resume') {
      live.paused = false;
      live.sealed = false;
    }
    live.epoch = epoch;
    return this.#success(request, result);
  }
  async stopActive(reason = 'desktop_emergency_stop', notify = true): Promise<boolean> {
    if (this.#liveGrant) {
      if (notify) for (const listener of this.#availabilityListeners) listener();
      return await this.#terminate(this.#liveGrant, 'stop');
    }
    this.#revocationGeneration += 1;
    const active = [...this.#grants.values()];
    for (const grant of active) this.#clearActiveGrant(grant);
    if (notify && active.length) for (const listener of this.#availabilityListeners) listener();
    await Promise.all(active.map((grant) => this.#rememberFinalization(grant, reason)));
    return active.length !== 0;
  }

  async revoke(reason: string): Promise<void> {
    if (this.#revoked) return;
    this.#revoked = true;
    for (const listener of this.#availabilityListeners) listener();
    if (this.#liveGrant) await this.#terminate(this.#liveGrant);
    else await this.stopActive(reason, false);
  }

  async #handle(
    request: ComputerUseDesktopRequest,
    signal: AbortSignal | undefined,
    generation: number,
  ): Promise<ComputerUseDesktopResponse> {
    try {
      if (
        request.version !== 2 &&
        [
          'emergency_stop',
          'annotate',
          'verify_window',
          'lease_status',
          'resync_sequence',
          'pause',
          'resume',
          'seal',
          'set_cursor_speed',
        ].includes(request.operation)
      )
        throw new Error('Live Desktop requires IPC v2.');
      if (request.operation === 'emergency_stop') {
        const p = record(request.payload);
        if (!p || (p.sessionId !== undefined && p.sessionId !== request.sessionId))
          throw new Error('Invalid stop session.');
        return this.#success(
          request,
          await this.emergencyStop({
            sessionId: request.sessionId,
            activationAttemptId: p.activationAttemptId as string | undefined,
            grantId: p.grantId as string | undefined,
            revocationGeneration: p.revocationGeneration as number,
          }),
        );
      }
      if (request.operation === 'lease_status' || request.operation === 'resync_sequence') {
        const g = this.#grants.get(request.sessionId);
        return this.#success(
          request,
          g &&
            this.enabled &&
            !expired(g, this.#now()) &&
            g.sessionId === request.sessionId &&
            g.grantId === grantIdOf(request.payload)
            ? {
                ownedBySession: true,
                grantId: g.grantId,
                expiresAt: g.expiresAt,
                nextSequence: g.nextSequence,
                epoch: g.live?.epoch,
                paused: g.live?.paused,
                ...(request.operation === 'lease_status' && !g.live && !g.background
                  ? { recording: this.#backend.recordingStatus?.(g.grantId) }
                  : {}),
              }
            : { ownedBySession: false },
        );
      }
      if (request.operation === 'stop') {
        const grantId = grantIdOf(request.payload);
        if (grantId !== undefined && this.#finalizations.has(this.#finalizationKey(request.sessionId, grantId)))
          return await this.#stop(request);
      }
      if (this.#revoked) return this.#failure(request, 'desktop_unavailable', 'The Desktop capability is unavailable.');
      if (signal?.aborted === true) return this.#failure(request, 'request_cancelled', 'The request was cancelled.');
      await this.#expireIfNeeded();
      if (!this.enabled) {
        const stopped = await this.stopActive('global_setting_disabled', false);
        if (request.operation === 'status') {
          return this.#success(request, { available: false, busy: false, ownedBySession: false });
        }
        if (request.operation === 'stop') return this.#success(request, { stopped });
        return this.#failure(request, 'desktop_unavailable', 'Enable computer use in global settings first.');
      }
      switch (request.operation) {
        case 'status':
          return this.#success(request, {
            liveDesktopProtocol: 11,
            available: true,
            busy: this.#grants.size > 0,
            ownedBySession: this.#grants.has(request.sessionId),
            expiresAt: this.#grants.get(request.sessionId)?.expiresAt,
            backend: await this.#backend.status(),
          });
        case 'verify_window':
          return await this.#verifyWindow(request, signal);
        case 'targets':
          return this.#success(
            request,
            await this.#backend.targets(request.version === 2 && this.policy.liveDesktop.enabled),
          );
        case 'activate':
          if (generation !== this.#revocationGeneration || signal?.aborted)
            return this.#failure(request, 'request_cancelled', 'The activation request was cancelled.');
          return await this.#activate(request, signal);
        case 'observe':
          return await this.#observe(request, signal);
        case 'act':
          return await this.#act(request, signal);
        case 'annotate':
        case 'pause':
        case 'resume':
        case 'seal':
        case 'set_cursor_speed':
          return await this.#control(request);
        case 'stop':
          return await this.#stop(request);
      }
    } catch (error) {
      if (error instanceof ComputerUseBackendError)
        return this.#failure(request, error.code, error.message, error.details);
      return this.#failure(request, 'invalid_request', error instanceof Error ? error.message : String(error));
    }
  }

  async #activate(request: ComputerUseDesktopRequest, signal?: AbortSignal): Promise<ComputerUseDesktopResponse> {
    const now = this.#now();
    const revocationGeneration = this.#revocationGeneration;
    const payload = request.payload;
    const activation = activationRequest(payload, now);
    const owner = activation.background;
    // Never trust a session-side busy check. Old grants, Live, recordings, hearing and whole
    // desktop access stay exclusive. Windows of the same application share state and focus.
    if (
      this.#liveGrant ||
      [...this.#grants.values(), ...this.#draining].some(
        (grant) =>
          !owner ||
          !grant.background ||
          grant.sessionId === request.sessionId ||
          grant.background.pid === owner.pid ||
          grant.background.bundle === owner.bundle ||
          grant.background.windowId === owner.windowId,
      )
    )
      return this.#failure(request, 'busy_in_another_session', 'Computer use is active in another session.');
    if (this.#usedConfirmations.has(activation.requestId))
      return this.#failure(request, 'stale_request', 'The activation confirmation was already used.');
    this.#rememberConfirmation(activation.requestId);
    const live = activation.live;
    if (live) {
      const key = JSON.stringify([request.sessionId, live.attempt]);
      if (
        request.version !== 2 ||
        !allowed(live, this.policy) ||
        this.#attempts.has(key) ||
        Number(record(payload)?.createdAt) <= this.#providerChangedAt
      )
        throw new Error('Live activation is unavailable.');
      this.#rememberAttempt(key);
    }
    const durationSeconds = activation.durationSeconds;
    const grant: ActiveGrant = {
      requestId: activation.requestId,
      sessionId: request.sessionId,
      grantId: this.#newId(),
      runId: this.#newId(),
      expiresAt: durationSeconds === undefined ? undefined : this.#now() + durationSeconds * 1000,
      nextSequence: 1,
      background: owner,
      desktop: activation.desktop,
      control: activation.control !== false,
      hear: activation.hear === true,
    };
    if (live) {
      grant.live = live;
      this.#liveGrant = grant;
    }
    let result: unknown;
    try {
      result = await this.#backend.activate({
        sessionId: grant.sessionId,
        grantId: grant.grantId,
        runId: grant.runId,
        expiresAt: grant.expiresAt,
        payload,
        signal,
      });
    } catch (error) {
      if (live && this.#liveGrant === grant) await this.#terminate(grant);
      throw error;
    }
    if (
      Boolean(signal?.aborted) ||
      this.#revoked ||
      !this.enabled ||
      expired(grant, this.#now()) ||
      (live && (!allowed(live, this.policy) || this.#liveGrant !== grant)) ||
      revocationGeneration !== this.#revocationGeneration
    ) {
      if (live) {
        if (this.#liveGrant === grant) await this.#terminate(grant);
      } else await this.#backend.stop({ ...grant, reason: 'request_cancelled' });
      return this.#failure(request, 'request_cancelled', 'The activation request was cancelled.');
    }
    this.#grants.set(grant.sessionId, grant);
    this.#scheduleExpiry(grant);
    if (this.#grants.size === 1) this.#registerShortcut();
    return this.#success(request, {
      sessionId: grant.sessionId,
      grantId: grant.grantId,
      runId: grant.runId,
      expiresAt: grant.expiresAt,
      nextSequence: grant.nextSequence,
      ...(live ? { epoch: live.epoch } : {}),
      hostGeneration: this.#hostGeneration,
      ...(owner ? { execution: 'background' } : {}),
      target: record(payload)?.target,
      result,
    });
  }

  #rememberConfirmation(requestId: string): void {
    this.#usedConfirmations.add(requestId);
    this.#confirmationOrder.push(requestId);
    if (this.#confirmationOrder.length <= MAX_USED_CONFIRMATIONS) return;
    const oldest = this.#confirmationOrder.shift();
    if (oldest !== undefined) this.#usedConfirmations.delete(oldest);
  }
  async #verifyWindow(request: ComputerUseDesktopRequest, signal?: AbortSignal): Promise<ComputerUseDesktopResponse> {
    const active = this.#authorized(request);
    const live = active.live;
    const payload = record(request.payload);
    const bounds = record(payload?.bounds);
    if (!live?.vision || !payload || !bounds || !this.#backend.verifyWindow) throw new Error('Window unavailable.');
    exactKeys(payload, ['grantId', 'bounds'], 'window verification');
    const keys = ['left', 'top', 'width', 'height', 'pid'];
    exactKeys(bounds, keys, 'window bounds');
    const epoch = live.epoch;
    const current = () =>
      this.#grants.get(active.sessionId) === active &&
      this.#liveGrant === active &&
      !signal?.aborted &&
      !expired(active, this.#now()) &&
      !live.paused &&
      !live.sealed &&
      live.epoch === epoch &&
      allowed(live, this.policy);
    if (
      !current() ||
      live.target.bundleId !== 'com.google.Chrome' ||
      live.target.processId !== bounds.pid ||
      !keys.every((key) => Number.isSafeInteger(bounds[key])) ||
      Number(bounds.width) <= 0 ||
      Number(bounds.height) <= 0
    )
      throw new Error('Window unavailable.');
    const id = await this.#backend.verifyWindow({
      sessionId: active.sessionId,
      grantId: active.grantId,
      epoch,
      bounds,
      signal,
    });
    if (
      !current() ||
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      id > 0xffffffff ||
      String(id) !== live.target.windowId
    )
      throw new Error('Window unavailable.');
    return this.#success(request, id);
  }

  async #observe(request: ComputerUseDesktopRequest, signal?: AbortSignal): Promise<ComputerUseDesktopResponse> {
    const active = this.#authorized(request);
    if (active.captureEpoch !== undefined) throw new Error('Capture sealed.');
    if (active.live && (!active.live.vision || active.live.paused || active.live.sealed))
      throw new Error('Observation unavailable.');
    const options = record(request.payload);
    if (options === undefined) throw new Error('Observation authorization is required.');
    exactKeys(
      options,
      [
        'grantId',
        'includeScreenshot',
        'hear',
        'skeleton',
        'root',
        'label',
        'role',
        'offset',
        'limit',
        ...(active.live ? ['epoch'] : []),
      ],
      'observation',
    );
    if (options.includeScreenshot !== undefined && typeof options.includeScreenshot !== 'boolean') {
      throw new Error('includeScreenshot must be a boolean.');
    }
    if (options.hear !== undefined && (typeof options.hear !== 'boolean' || active.live || !active.hear))
      throw new Error('The person did not approve hearing this Mac.');
    if (options.skeleton !== undefined && typeof options.skeleton !== 'boolean')
      throw new Error('skeleton must be a boolean.');
    for (const key of ['root', 'label', 'role'] as const)
      if (options[key] !== undefined) boundedString(options[key], key, 256);
    for (const key of ['offset', 'limit'] as const)
      if (options[key] !== undefined && !Number.isSafeInteger(options[key]))
        throw new Error(`${key} must be an integer.`);
    const epoch = active.live?.epoch;
    if (active.live && (!allowed(active.live, this.policy) || (options.epoch !== undefined && options.epoch !== epoch)))
      throw new Error('Stale observation.');
    const requestedImage = options.includeScreenshot === true && active.live?.target.scope !== 'display';
    const { hear, ...look } = options;
    active.keyView = undefined;
    const [result, heard] = await Promise.all([
      this.#backend.observe({
        sessionId: active.sessionId,
        grantId: active.grantId,
        payload: active.live ? { ...options, epoch } : look,
        signal,
      }),
      typeof hear === 'boolean'
        ? this.#backend.hear?.({ sessionId: active.sessionId, grantId: active.grantId, on: hear })
        : undefined,
    ]);
    if (
      this.#grants.get(active.sessionId) !== active ||
      active.captureEpoch !== undefined ||
      signal?.aborted === true ||
      active.live?.epoch !== epoch ||
      active.live?.paused ||
      active.live?.sealed ||
      expired(active, this.#now()) ||
      (active.live && !allowed(active.live, this.policy))
    )
      return this.#failure(request, 'request_cancelled', 'The observation request was cancelled.');
    if (active.live && !requestedImage && record(result)?.screenshot !== undefined)
      return this.#failure(request, 'request_cancelled', 'Unexpected Live screenshot.');
    if (active.control && !active.live && !active.background)
      active.keyView = desktopKeyView(result as ComputerControlScreen);
    return this.#success(request, heard ? { ...record(result), ...heard } : result);
  }

  async #act(request: ComputerUseDesktopRequest, signal?: AbortSignal): Promise<ComputerUseDesktopResponse> {
    const active = this.#authorized(request);
    if (!active.control) return this.#failure(request, 'invalid_request', 'The person approved seeing only.');
    const sequence = sequenceOf(request.payload);
    // An ordinary request that was cancelled on its way here leaves a gap. Only a repeat is refused.
    if (active.live ? sequence !== active.nextSequence : sequence < active.nextSequence) {
      return this.#failure(request, 'invalid_request', 'The action sequence is stale.');
    }
    const live = active.live,
      p = record(request.payload)!;
    const action = actionOf(request.payload, live);
    if (action.kind === 'key_press') {
      const refusal =
        live || active.background || active.captureEpoch !== undefined || signal?.aborted
          ? 'Not sent: keys need full control.'
          : desktopKeyRefusal(active.keyView, action);
      if (refusal) return this.#failure(request, 'unsupported_action', refusal);
    }
    if ((action.kind === 'enter_fullscreen' || action.kind === 'exit_fullscreen') && !active.desktop)
      return this.#failure(request, 'unsupported_action', 'Full screen requires a supported desktop window.');
    if (
      active.background &&
      (action.sensitiveBundleId !== undefined ||
        !['set_value', 'expand', 'collapse', 'scroll'].includes(String(action.kind)))
    )
      return this.#failure(
        request,
        'unsupported_action',
        'Not available in background mode. No foreground action was sent.',
      );
    if (live && action.sensitiveBundleId !== undefined) throw new Error('Sensitive input is not a Live action.');
    if (live && (!allowed(live, this.policy) || !validFence(live, active.grantId, p, this.#now())))
      return this.#failure(request, 'fence_rejected', 'Invalid execution fence.', {
        preExecution: true,
        authoritativeNextSequence: active.nextSequence,
      });
    active.keyView = undefined;
    active.nextSequence = sequence + 1;
    let result: unknown;
    try {
      result = await this.#backend.act({
        sessionId: active.sessionId,
        grantId: active.grantId,
        sequence,
        payload: action,
        ...(live ? { epoch: live.epoch, executionFence: p.executionFence } : {}),
        signal,
      });
    } catch (error) {
      if (live && error instanceof ComputerUseBackendError && error.details?.preExecution === true) {
        active.nextSequence = sequence;
        return this.#failure(request, error.code, error.message, {
          preExecution: true,
          authoritativeNextSequence: sequence,
        });
      }
      if (
        live &&
        error instanceof ComputerUseBackendError &&
        (error.code === 'app_reply_timeout' || error.code === 'action_refused')
      ) {
        if (
          error.details?.sequence !== sequence ||
          this.#grants.get(active.sessionId) !== active ||
          live.epoch !== p.epoch ||
          live.paused ||
          live.sealed ||
          signal?.aborted ||
          expired(active, this.#now())
        )
          return this.#failure(request, 'outcome_uncertain', 'Live action unconfirmed.');
        return this.#failure(request, error.code, error.message, {
          sequence,
          authoritativeNextSequence: active.nextSequence,
        });
      }
      throw error;
    }
    if (this.#grants.get(active.sessionId) !== active || signal?.aborted === true)
      return this.#failure(request, 'request_cancelled', 'The action request was cancelled.');
    return this.#success(request, result);
  }

  async #stop(request: ComputerUseDesktopRequest): Promise<ComputerUseDesktopResponse> {
    const requestedGrantId = grantIdOf(request.payload);
    const finalizationKey =
      requestedGrantId === undefined ? undefined : this.#finalizationKey(request.sessionId, requestedGrantId);
    const finalization = finalizationKey === undefined ? undefined : this.#finalizations.get(finalizationKey);
    if (finalization !== undefined && finalizationKey !== undefined) {
      return this.#success(request, await finalization);
    }
    const active = this.#authorized(request);
    this.#clearActiveGrant(active);
    const result = await this.#rememberFinalization(active, 'requested');
    return this.#success(request, result);
  }

  #finalizationKey(sessionId: string, grantId: string): string {
    return `${sessionId}\0${grantId}`;
  }

  #rememberFinalization(active: ActiveGrant, reason: string): Promise<ComputerUseStopResult> {
    const key = this.#finalizationKey(active.sessionId, active.grantId);
    const finalization = this.#backend.stop({ sessionId: active.sessionId, grantId: active.grantId, reason });
    if (active.background) {
      this.#draining.add(active);
      // An unconfirmed teardown is not a release of ownership.
      void finalization.then(
        () => this.#draining.delete(active),
        () => undefined,
      );
    }
    if (active.live)
      void finalization.then(
        () => {
          if (this.#liveGrant === active && !this.#termination) this.#liveGrant = undefined;
        },
        () => {
          if (this.#liveGrant === active) void this.#terminate(active);
        },
      );
    this.#finalizations.set(key, finalization);
    void finalization.catch((error: unknown) =>
      this.#onNotice?.(`Computer-use grant finalization failed (${reason}): ${String(error)}`),
    );
    while (this.#finalizations.size > 16) {
      const oldest = this.#finalizations.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#finalizations.delete(oldest);
    }
    return finalization;
  }

  #authorized(request: ComputerUseDesktopRequest): ActiveGrant {
    const active = this.#grants.get(request.sessionId);
    if (
      active === undefined ||
      active.sessionId !== request.sessionId ||
      grantIdOf(request.payload) !== active.grantId
    ) {
      throw new Error('The computer-use grant is unavailable for this session.');
    }
    return active;
  }

  async #expireIfNeeded(): Promise<void> {
    const expiredGrants = [...this.#grants.values()].filter((grant) => expired(grant, this.#now()));
    await Promise.all(expiredGrants.map((grant) => this.#expire(grant)));
  }

  async #expire(grant: ActiveGrant) {
    if (this.#grants.get(grant.sessionId) !== grant) return;
    this.#clearActiveGrant(grant);
    if (grant.live) await this.#terminate(grant);
    else await this.#rememberFinalization(grant, 'expired');
  }

  #scheduleExpiry(grant: ActiveGrant): void {
    if (grant.expiresAt === undefined) return;
    const delay = Math.max(0, grant.expiresAt - this.#now());
    grant.expiryTimer = setTimeout(() => {
      void this.#expire(grant).catch(() => undefined); // finalization reports its own failure
    }, delay);
    grant.expiryTimer.unref?.();
  }

  #registerShortcut(): void {
    if (this.#registerEmergencyStop === undefined) return;
    const generation = ++this.#shortcutGeneration;
    try {
      this.#unregisterEmergencyStop = this.#registerEmergencyStop(() => {
        if (this.#shortcutGeneration !== generation) return;
        void this.stopActive().catch((error: unknown) => this.#onNotice?.(String(error)));
      });
      if (this.#unregisterEmergencyStop === undefined)
        this.#onNotice?.('Global emergency shortcut unavailable. Use Computer Use > Stop Computer Use.');
    } catch (error) {
      this.#onNotice?.(
        `Global emergency shortcut unavailable: ${String(error)}. Use Computer Use > Stop Computer Use.`,
      );
    }
  }

  #clearActiveGrant(grant: ActiveGrant): void {
    if (this.#grants.get(grant.sessionId) !== grant) return;
    clearTimeout(grant.expiryTimer);
    this.#grants.delete(grant.sessionId);
    if (this.#grants.size) return;
    this.#shortcutGeneration++;
    const unregister = this.#unregisterEmergencyStop;
    this.#unregisterEmergencyStop = undefined;
    try {
      unregister?.();
    } catch (error) {
      this.#onNotice?.(`Could not unregister the global emergency shortcut: ${String(error)}`);
    }
  }

  #success(request: ComputerUseDesktopRequest, result: unknown): ComputerUseDesktopResponse {
    return {
      type: COMPUTER_USE_IPC_RESPONSE,
      version: request.version,
      requestId: request.requestId,
      hostGeneration: this.#hostGeneration,
      ok: true,
      result,
    };
  }

  #failure(
    request: ComputerUseDesktopRequest,
    code: string,
    error: string,
    details?: ComputerUseFailureDetails,
  ): ComputerUseDesktopResponse {
    return {
      type: COMPUTER_USE_IPC_RESPONSE,
      version: request.version,
      requestId: request.requestId,
      hostGeneration: this.#hostGeneration,
      ok: false,
      code,
      error,
      ...(details ? { details } : {}),
    };
  }
}
