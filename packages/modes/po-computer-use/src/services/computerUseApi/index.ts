import { hasInputTemplate, parseInputTemplate, renderInputTemplate } from '@agimon-ai/po-config/inputTemplate';
import type { PoComputerUseSessionAccess, PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import { desktopKeyView, desktopKeyRefusal, validKeyPress } from '@agimon-ai/po-core/liveDesktop';
import type {
  LiveComputerUseService,
  LiveDesktopEpoch,
  LiveActivationContextService,
} from '@agimon-ai/po-core/liveDesktop';
import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { Deferred, Effect } from 'effect';
import { Value } from 'typebox/value';

import { COMPUTER_USE_RECORDING_MAX_BYTES } from '../../constants/computerUse';
import { ComputerRefusal } from '../../dataTypes/computerBoundaryFailure';
import {
  CompletionSchema,
  LiveProposalSchema,
  ResumeSchema,
  SpeedSchema,
  LiveActivationSchema,
} from '../../schemas/apiContracts';
import { routes } from '../../types/apiRoutes';
import type { ComputerUseAction, ComputerUseObservation, ComputerUseObservationOptions } from '../../types/computerUse';
import {
  LEASE_HOLDING_PHASES,
  type ComputerUseControlRequest,
  API_BASE_PATH,
  computerUseChannelType,
  COMPUTER_USE_CONFIRMATION_WINDOW_MS,
  COMPUTER_USE_DURATION_CHOICES_MS,
  COMPUTER_USE_WAKE_LIMIT,
  type ComputerUseAccess,
  type ComputerUseActivationRequest,
  type ComputerUseArtifactView,
  type ComputerUseTraceFileView,
  type ComputerUseBrokerRequest,
  type ComputerUseSessionView,
} from '../../types/computerUseApi';
import { computerIo, isComputerRetired, runComputer, type ComputerInvocation } from '../computerEffects';
import type { LiveActivationLease } from '../liveDesktop';
import type { ComputerUseSessionClient } from '../sessionApiClient';
import { redactComputerUseTrace, type ComputerUseTraceRecord } from '../traceRedaction';
import { eraseScreen, fingerprint, lend, position, screenResult, visible } from './liveScreen';

interface PendingRequest {
  readonly request: ComputerUseBrokerRequest;
  readonly completion: Deferred.Deferred<unknown, Error>;
  readonly dispose: () => void;
  claimed: boolean;
  readonly startedAt: number;
  readonly onFailure?: (reason: 'refused' | 'timeout') => void;
}

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    return record(await request.json()) ?? {};
  } catch {
    return {};
  }
}

const PLAIN_KINDS = [
  'press',
  'focus',
  'expand',
  'collapse',
  'toggle',
  'check',
  'uncheck',
  'scroll_to',
  'enter_fullscreen',
  'exit_fullscreen',
];

function validScrollAmount(amount: unknown): boolean {
  return (
    amount === 'line' ||
    amount === 'page' ||
    (Number.isInteger(amount) && (amount as number) >= 1 && (amount as number) <= 100)
  );
}

function semanticAction(value: Record<string, unknown>): boolean {
  const allowed = (keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
  if (value.kind === 'launch') return typeof value.app === 'string' && value.app.length > 0 && allowed(['kind', 'app']);
  const base =
    typeof value.snapshotId === 'string' &&
    value.snapshotId.length > 0 &&
    typeof value.elementRef === 'string' &&
    value.elementRef.length > 0;
  if (!base) return false;
  if (PLAIN_KINDS.includes(value.kind as string)) return allowed(['kind', 'snapshotId', 'elementRef']);
  if (value.kind === 'key_press') return validKeyPress(value);
  if (value.kind === 'type')
    return typeof value.text === 'string' && allowed(['kind', 'snapshotId', 'elementRef', 'text']);
  if (value.kind === 'set_value' || value.kind === 'select')
    return typeof value.value === 'string' && allowed(['kind', 'snapshotId', 'elementRef', 'value']);
  if (value.kind === 'scroll')
    return (
      ['up', 'down', 'left', 'right'].includes(value.direction as string) &&
      validScrollAmount(value.amount) &&
      allowed(['kind', 'snapshotId', 'elementRef', 'direction', 'amount'])
    );
  if (value.kind === 'perform')
    return (
      typeof value.action === 'string' &&
      /^AX[A-Za-z]{1,62}$/u.test(value.action) &&
      allowed(['kind', 'snapshotId', 'elementRef', 'action'])
    );
  return false;
}

/** Throws on anything but the documented observation options, so every caller shares one check. */
export function observationOptions(value: unknown): ComputerUseObservationOptions {
  const options = record(value);
  if (options === undefined) throw new TypeError('Observation options must be an object.');
  for (const [key, entry] of Object.entries(options)) {
    const valid =
      key === 'includeScreenshot' || key === 'skeleton' || key === 'hear'
        ? typeof entry === 'boolean'
        : key === 'root' || key === 'label' || key === 'role'
          ? typeof entry === 'string' && entry.length > 0 && entry.length <= 256
          : key === 'offset'
            ? Number.isInteger(entry) && (entry as number) >= 0 && (entry as number) <= 2_000
            : key === 'limit' && Number.isInteger(entry) && (entry as number) >= 1 && (entry as number) <= 500;
    if (!valid) throw new TypeError(`Invalid observation option "${key}".`);
  }
  return options as ComputerUseObservationOptions;
}
function traceFileView(value: unknown): ComputerUseTraceFileView | undefined {
  const input = record(value);
  if (
    typeof input?.artifactId !== 'string' ||
    !Number.isSafeInteger(input.sizeBytes) ||
    (input.sizeBytes as number) < 1
  )
    return undefined;
  return {
    artifactId: input.artifactId,
    sizeBytes: input.sizeBytes as number,
    ...(Number.isSafeInteger(input.sequence) && (input.sequence as number) >= 0
      ? { sequence: input.sequence as number }
      : {}),
  };
}
function artifactView(value: unknown): ComputerUseArtifactView | undefined {
  const input = record(value);
  if (typeof input?.artifactId !== 'string' || (input.status !== 'ready' && input.status !== 'failed'))
    return undefined;
  const safeUrl = (candidate: unknown) =>
    typeof candidate === 'string' && candidate.startsWith('/api/') ? candidate : undefined;
  const downloadUrl = safeUrl(input.downloadUrl);
  const previewUrl = safeUrl(input.previewUrl);
  const artifactFailure = record(input.failure);
  const safeFailure =
    typeof artifactFailure?.code === 'string' && typeof artifactFailure.message === 'string'
      ? {
          code: artifactFailure.code.slice(0, 128),
          message: artifactFailure.message.slice(0, 512),
        }
      : undefined;
  const trace = traceFileView(input.trace);
  const windows = Array.isArray(input.windows)
    ? input.windows.slice(0, 32).flatMap((entry) => traceFileView(entry) ?? [])
    : [];
  return {
    artifactId: input.artifactId,
    status: input.status,
    ...(trace === undefined ? {} : { trace }),
    ...(windows.length === 0 ? {} : { windows }),
    ...(typeof input.sizeBytes === 'number' && Number.isSafeInteger(input.sizeBytes) && input.sizeBytes > 0
      ? { sizeBytes: input.sizeBytes }
      : {}),
    ...(downloadUrl === undefined ? {} : { downloadUrl }),
    ...(previewUrl === undefined ? {} : { previewUrl }),
    ...(typeof input.actionCount === 'number' ? { actionCount: input.actionCount } : {}),
    ...(typeof input.completedAt === 'string' ? { completedAt: input.completedAt } : {}),
    ...(safeFailure === undefined ? {} : { failure: safeFailure }),
  };
}

export interface ComputerInputProfile {
  readSelection(): {
    readonly env?: Readonly<Record<string, string>>;
    readonly generation: number;
    readonly signal: AbortSignal;
  };
  resolveInputSecret(name: string, request: { surface: string; target: string; signal?: AbortSignal }): Promise<string>;
}

export interface ComputerUseApiOptions {
  readonly getLiveContext?: () => LiveActivationContextService | undefined;
  readonly resolveBillingSource?: (provider: string, model: string) => string | undefined;
  readonly privateDetails?: (
    approvalId: string,
    actionDetails: (fence: string) => unknown,
    viewer: { connectionId: string; channel: 'web' | 'phone' },
  ) => Promise<unknown>;
  readonly requestLiveActivation?: LiveComputerUseService['requestActivation'];
  readonly sessionId?: string;
  readonly internalToken?: string;
  readonly hubToken?: string;
  readonly directEvents: PoDirectEventBus;
  readonly requestTimeoutMs?: number;
  readonly invocation?: ComputerInvocation;
  readonly desktop?: PoComputerUseSessionAccess;
  /** A Desktop import is only a source. The session owns the durable artifact. */
  readonly publishRecording?: (requestId: string, source: ComputerUseArtifactView) => Promise<string | undefined>;
  readonly onFinalizationError?: (error: unknown) => void;
  readonly beforeActivate?: () => void;
  readonly onLateGrant?: () => void;
  readonly profileRuntime?: () => ComputerInputProfile | undefined;
}

/** For Live and after a typed password: the only failures that do not end access. */
function keepsAccess(code: string | undefined) {
  return code === 'unsupported_action' || code === 'stale_request' || code === 'action_unconfirmed';
}
/** For ordinary access: the only failure that ends it, because Desktop no longer has it. */
const ACCESS_GONE = 'desktop_unavailable';

export class ComputerUseRequestBroker implements PoApiHandler {
  private readonly sessionId: string;
  private readonly internalToken?: string;
  private readonly hubToken?: string;
  private readonly directEvents: PoDirectEventBus;
  readonly #requestTimeoutMs: number;
  private revision = 0;
  private wake = 0;
  private phase: ComputerUseSessionView['phase'] = 'inactive';
  private activation?: ComputerUseActivationRequest;
  private readonly usedApprovals = new Set<string>();
  private grantId?: string;
  private expiresAt?: number;
  #keyView?: ReturnType<typeof desktopKeyView>;
  #actionSequence = 0;
  // Unlike the transport sequence, never reset or roll this back after a refused dispatch.
  #mutationRevision = 0;
  // Only Desktop's typed stale receipt proves that this revision did not mutate the target.
  #staleRevision?: number;
  get staleRevision(): number | undefined {
    return this.#staleRevision;
  }
  get mutationRevision(): number {
    return this.#mutationRevision;
  }
  private expiry?: AbortController;
  private readonly invocation?: ComputerInvocation;
  private failure?: ComputerUseSessionView['failure'];
  private artifact?: ComputerUseArtifactView;
  private readonly publishRecording?: ComputerUseApiOptions['publishRecording'];
  private readonly onFinalizationError?: ComputerUseApiOptions['onFinalizationError'];
  private publishing?: string;
  private readonly recordings = new Map<string, Deferred.Deferred<string | undefined>>();
  private pending?: PendingRequest;
  private closed = false;
  private readonly desktop?: PoComputerUseSessionAccess;
  private readonly beforeActivate?: () => void;
  private readonly onLateGrant?: () => void;
  readonly #profileRuntime?: () => ComputerInputProfile | undefined;
  #nativeTarget?: Record<string, unknown>;
  private resolvingInput = false;
  private inputController?: AbortController;
  private captureSealed = false;
  private readonly listeners = new Set<(state: ComputerUseSessionView) => void>();
  private readonly unsubscribePolicy?: () => void;
  private readonly unsubscribeDesktop?: () => void;

  private static readonly DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
  private lease?: LiveActivationLease;
  private liveAttempt?: { activationAttemptId: string; grantId?: string };
  private revokedAttempt?: { activationAttemptId: string; grantId?: string };
  private stopReceipt?: Deferred.Deferred<void, Error>;
  private waitForStop?: Promise<void>;
  private confirmStop(confirmed: boolean) {
    if (confirmed && this.liveAttempt) {
      this.revokedAttempt = this.liveAttempt;
      this.liveAttempt = undefined;
    }
    if (!this.stopReceipt) return;
    Deferred.doneUnsafe(
      this.stopReceipt,
      confirmed ? Effect.void : Effect.fail(new ComputerRefusal({ message: 'Live Desktop revocation unconfirmed.' })),
    );
    this.stopReceipt = undefined;
    this.waitForStop = undefined;
  }
  private matchesAttempt(target: { activationAttemptId: string; grantId?: string }, attempt?: typeof this.liveAttempt) {
    return (
      !!attempt &&
      target.activationAttemptId === attempt.activationAttemptId &&
      (target.grantId === undefined || target.grantId === attempt.grantId)
    );
  }
  private sealPending = false;
  private sealAck?: number;
  private cursorSpeed?: LiveActivationLease['request']['cursorSpeed'];
  private readonly ledger: ComputerUseTraceRecord[] = [];
  private recordOutcome(pending: PendingRequest, outcome: ComputerUseTraceRecord['outcome']) {
    const { request } = pending;
    if (!request.executionFence || request.operation !== 'act' || !request.sequence || !this.lease) return;
    const timestamp = Date.now();
    this.ledger.push(
      redactComputerUseTrace({
        sequence: request.sequence,
        timestamp,
        runId: request.grantId,
        bundleId: String(request.executionFence.bundleId),
        action: request.payload as ComputerUseAction,
        durationMs: timestamp - pending.startedAt,
        outcome,
      }),
    );
    if (this.ledger.length > 128) this.ledger.shift();
  }
  private epoch = 0;
  private epochLifetime = new AbortController();
  private control?: {
    request: ComputerUseControlRequest;
    claimed: boolean;
    finish: (result?: Record<string, unknown>) => void;
  };
  private readonly participants = new Set<Parameters<LiveComputerUseService['registerSealParticipant']>[0]>();
  private readonly frames = new Set<Parameters<LiveComputerUseService['subscribeFrames']>[0]>();
  private detach?: () => void;
  private detachLease?: () => void;
  private readonly getLiveContext?: ComputerUseApiOptions['getLiveContext'];
  private readonly resolveBillingSource?: ComputerUseApiOptions['resolveBillingSource'];
  private readonly privateDetails?: ComputerUseApiOptions['privateDetails'];
  private pendingDetails?: (fence: string) => unknown;
  private readonly requestLiveActivation?: ComputerUseApiOptions['requestLiveActivation'];
  public isLive() {
    return !!this.lease;
  }

  private holding() {
    return LEASE_HOLDING_PHASES.some((phase) => phase === this.phase);
  }
  private stopGrant(message: string, notify = true) {
    if (!this.holding()) return;
    if (this.phase === 'awaiting_confirmation') {
      this.releaseActivation();
      this.phase = 'inactive';
    } else this.phase = 'stopping';
    this.expiry?.abort();
    this.inputController?.abort();
    this.rejectPending(message);
    if (notify) this.changed();
  }
  /** No expiry means access lasts until it is stopped. A Live lease always has one. */
  private expired(): boolean {
    return this.expiresAt === undefined ? this.lease !== undefined : Date.now() >= this.expiresAt;
  }
  private armExpiry(deadline: number) {
    this.expiry?.abort();
    const timer = new AbortController();
    this.expiry = timer;
    // The grant timer must not hold a generation lease through retirement.
    const retirement = this.invocation?.background?.signal;
    const expire = () => {
      if (!this.closed && !timer.signal.aborted) this.stopGrant('The computer-use grant expired.');
    };
    void runComputer(
      this.invocation,
      Effect.sleep(Math.max(0, deadline - Date.now())).pipe(Effect.andThen(Effect.sync(expire))),
      retirement ? AbortSignal.any([timer.signal, retirement]) : timer.signal,
    ).catch((error: unknown) => {
      if (this.closed || timer.signal.aborted) return;
      // Retirement fences host callbacks. Revoke locally and let the host release its claim.
      this.stopGrant('The computer-use grant expired.', !retirement?.aborted && !isComputerRetired(error));
    });
  }
  private valid(lease: LiveDesktopEpoch) {
    if (
      !this.lease ||
      this.closed ||
      this.lease.signal.aborted ||
      lease.grantId !== this.grantId ||
      lease.epoch !== this.epoch ||
      !this.expiresAt ||
      Date.now() >= this.expiresAt ||
      this.epochLifetime.signal.aborted
    )
      return false;
    return this.routeMatches(this.lease);
  }
  private routeMatches(lease: LiveActivationLease) {
    const current = this.getLiveContext?.()?.read();
    const expected = lease.request;
    return (
      !!current &&
      !lease.signal.aborted &&
      current.provider === expected.provider &&
      current.model === expected.model &&
      current.billingSource === expected.billingSource &&
      current.sessionIncarnation === expected.sessionIncarnation &&
      current.activationId === expected.activationId &&
      current.routeGeneration === expected.routeGeneration &&
      current.mediaLeaseId === expected.mediaLeaseId &&
      current.mediaGeneration === expected.mediaGeneration &&
      current.connectionId === expected.connectionId
    );
  }
  public async activateLive(lease: LiveActivationLease) {
    await lease.verify();
    lease.signal.throwIfAborted();
    const request = lease.request;
    const policy = this.desktop?.policy?.liveDesktop;
    if (
      this.desktop?.policy?.enabled !== true ||
      !policy?.enabled ||
      !this.desktop?.subscribeControlEvents ||
      !this.desktop.subscribeFrames ||
      Date.now() >= request.activationExpiresAt ||
      !Value.Check(LiveActivationSchema.properties.target, request.target) ||
      (request.capabilities.vision && !policy.vision) ||
      (request.capabilities.control && !policy.control) ||
      request.capabilities.hybridInput ||
      ('scope' in request.target && request.capabilities.control)
    )
      throw new Error('Live Desktop is unavailable.');
    this.startActivation(
      { locality: 'approval', approvalId: lease.approvalId },
      request.target,
      request.durationMinutes * 60000,
      false,
      lease,
    );
  }
  private async checkLease(lease: LiveActivationLease) {
    try {
      await lease.verify();
    } catch {
      return false;
    }
    return (
      this.lease === lease && !this.closed && !lease.signal.aborted && Date.now() < lease.request.activationExpiresAt
    );
  }
  private attachStreams(grantId: string) {
    const events = this.desktop!.subscribeControlEvents!(grantId, this.epoch, (event) => {
      if (
        this.grantId !== grantId ||
        event.grantId !== grantId ||
        !Number.isSafeInteger(event.epoch) ||
        event.epoch < this.epoch ||
        !this.holding()
      )
        return;
      if (event.event === 'seal_ack') this.sealAck = event.epoch;
      const seal =
        ['sealed', 'seal', 'seal_ack'].includes(event.event) || (event.event === 'takeover' && this.phase === 'sealed');
      if (!seal && !['takeover', 'pause_ack', 'paused'].includes(event.event)) {
        this.stopGrant('Desktop control was lost.');
        return;
      }
      if (
        event.epoch === this.epoch &&
        ((seal && this.phase === 'sealed') || (!seal && this.phase === 'paused_takeover'))
      )
        return;
      if (event.epoch <= this.epoch || this.control) {
        this.stopGrant('Conflicting control event.');
        return;
      }
      this.epoch = event.epoch;
      this.preempt(seal ? 'sealed' : 'paused_takeover');
      if (seal)
        void this.sealParticipants(grantId, this.epoch).catch(() => {
          if (grantId === this.grantId) this.stopGrant('Seal failed.');
        });
    });
    this.detach = events;
    const frames = this.desktop!.subscribeFrames!(grantId, this.epoch, (frame) => {
      if (grantId !== frame.grantId || !this.lease?.request.capabilities.vision) return;
      for (const listener of this.frames) {
        if (this.phase !== 'active' || !this.valid(frame)) break;
        listener({ grantId, epoch: frame.epoch, bytes: new Uint8Array(frame.bytes) });
      }
    });
    this.detach = () => {
      events();
      frames();
    };
  }
  private preempt(phase: 'sealed' | 'paused_takeover') {
    this.pendingDetails = undefined;
    this.phase = phase;
    this.rejectPending('Desktop control was interrupted.');
    this.epochLifetime.abort();
    this.changed();
  }
  private async sendControl(operation: ComputerUseControlRequest['operation'], payload: Record<string, unknown>) {
    const grantId = this.grantId;
    if (!grantId || this.control || !this.holding()) throw new Error('Control unavailable.');
    const request = { id: crypto.randomUUID(), operation, payload, grantId };
    const result = await runComputer(
      this.invocation,
      Effect.callback<Record<string, unknown> | undefined>((resume) => {
        const timer = new AbortController();
        const finish = (value?: Record<string, unknown>) => {
          if (this.control?.request !== request) return;
          this.control = undefined;
          timer.abort();
          resume(Effect.succeed(value));
        };
        this.control = { request, claimed: false, finish };
        void runComputer(
          this.invocation,
          Effect.sleep(2000).pipe(Effect.andThen(Effect.sync(() => finish()))),
          timer.signal,
        ).catch(() => finish());
        this.changed();
        return Effect.sync(() => {
          if (this.control?.request === request) this.control = undefined;
          timer.abort();
        });
      }),
    );
    if (!result || this.grantId !== grantId || !this.holding() || this.expired())
      throw new Error('Desktop control was not acknowledged.');
    return result;
  }
  private async sealParticipants(grantId: string, epoch: number) {
    const lease = Object.freeze({ grantId, epoch });
    this.sealPending = true;
    const results = await runComputer(
      this.invocation,
      computerIo(() => Promise.all([...this.participants].map((seal) => seal(lease)))).pipe(Effect.timeout(2000)),
    );
    if (this.grantId === grantId && this.epoch === epoch) this.sealPending = false;
    if (
      this.grantId !== grantId ||
      this.epoch !== epoch ||
      results.some((ack) => ack.grantId !== grantId || ack.epoch !== epoch)
    )
      throw new Error('Seal was not acknowledged.');
  }
  private async interrupt(lease: LiveDesktopEpoch, operation: 'seal' | 'pause') {
    if (!this.valid(lease) || !['active', 'paused_approval', 'resyncing'].includes(this.phase))
      throw new Error('Stale grant.');
    const grantId = lease.grantId;
    const epoch = ++this.epoch;
    this.preempt(operation === 'seal' ? 'sealed' : 'paused_takeover');
    try {
      const [result] = await Promise.all([
        this.sendControl(operation, operation === 'seal' ? { minEpoch: epoch } : {}),
        operation === 'seal' ? this.sealParticipants(grantId, epoch) : undefined,
      ]);
      if (result.epoch !== epoch || epoch !== this.epoch || (operation === 'seal' && this.sealAck !== epoch))
        throw new Error('Invalid epoch.');
      this.changed();
    } catch (error) {
      if (grantId === this.grantId) this.stopGrant('Control failed.');
      throw error;
    }
  }
  private async resync(grantId: string) {
    this.phase = 'resyncing';
    try {
      const result = await this.sendControl('resync_sequence', {});
      if (
        this.phase !== 'resyncing' ||
        result.ownedBySession !== true ||
        result.grantId !== grantId ||
        !Number.isSafeInteger(result.nextSequence) ||
        Number(result.nextSequence) < 1 ||
        (this.lease && (result.epoch !== this.epoch || result.paused !== false))
      )
        throw new Error();
      this.#actionSequence = Number(result.nextSequence) - 1;
      this.phase = 'active';
      this.changed();
    } catch {
      if (this.grantId === grantId) this.stopGrant('Sequence reconciliation failed.');
    }
  }
  private async propose(
    lease: LiveDesktopEpoch & { requestId: string; liveFenceId?: string },
    input: unknown,
    signal: AbortSignal,
  ): ReturnType<LiveComputerUseService['proposeAct']> {
    const blocked = {
      outcome: 'blocked',
      settlement: 'cancelled',
      reason: 'Live Desktop action is not authorized.',
    } as const;
    const action = record(structuredClone(input));
    const context = this.getLiveContext?.();
    const capabilities = this.lease?.request.capabilities;
    const { requestId, liveFenceId } = lease;
    const askedAt = Date.now();
    if (
      !action ||
      typeof requestId !== 'string' ||
      !requestId ||
      signal.aborted ||
      this.pending ||
      this.phase !== 'active' ||
      !this.valid(lease) ||
      !context?.settle ||
      !capabilities?.control ||
      !capabilities.vision ||
      action.kind === 'key_press' ||
      action.kind === 'launch' ||
      action.kind === 'enter_fullscreen' ||
      action.kind === 'exit_fullscreen' ||
      Object.values(action).some((value) => typeof value === 'string' && hasInputTemplate(value))
    )
      return blocked;
    const { fingerprint: expected, ...native } = action;
    if (
      (expected !== undefined && !fingerprint(expected)) ||
      !semanticAction({ ...native, snapshotId: native.snapshotId ?? (expected ? 'live' : undefined) }) ||
      this.lease?.request.target.scope === 'display'
    )
      return blocked;
    // A request timestamp alone is never authority for a click or text input.
    const needsApproval = !['scroll', 'scroll_to', 'focus', 'expand', 'collapse'].includes(String(action.kind));
    if (needsApproval && (typeof liveFenceId !== 'string' || !liveFenceId.trim())) return blocked;
    Object.freeze(action);
    const bound = Object.freeze({ grantId: lease.grantId, epoch: lease.epoch, requestId });
    const epochSignal = this.epochLifetime.signal;
    const lifetime = AbortSignal.any([signal, epochSignal]);
    // Resolve the recipient from a trusted, screenshot-free observation, never proposal metadata.
    const response = await runComputer(
      this.invocation,
      this.dispatch('observe', { includeScreenshot: false, epoch: bound.epoch, limit: 500 }, lifetime, bound),
    );
    if (!response.ok) return blocked;
    const snapshot = record(await response.json());
    const elements = snapshot?.elements;
    if (!Array.isArray(elements) || !this.valid(bound) || this.phase !== 'active' || lifetime.aborted) return blocked;
    const matches = elements.map(record).filter((node) => node?.ref === action.elementRef);
    const node = matches[0];
    if (
      !node ||
      !visible(node) ||
      // Scroll areas usually have no name. Every other action needs one the person can recognize.
      (action.kind !== 'scroll' && (typeof node.label !== 'string' || !node.label.trim())) ||
      node.enabled !== true ||
      !position(node.bounds) ||
      !fingerprint(node.fingerprint) ||
      typeof snapshot?.snapshotId !== 'string' ||
      !snapshot.snapshotId ||
      (expected !== undefined ? node.fingerprint !== expected : snapshot.snapshotId !== action.snapshotId)
    )
      return blocked;
    const identity = record(node.identity);
    const payload = { ...native, snapshotId: snapshot.snapshotId };
    const target = this.lease?.request.target;
    if (
      matches.length !== 1 ||
      !target ||
      !identity ||
      typeof identity.role !== 'string' ||
      !identity.role ||
      identity.role !== node.role ||
      typeof identity.bundleId !== 'string' ||
      !identity.bundleId ||
      typeof identity.windowId !== 'string' ||
      !identity.windowId ||
      typeof identity.topologyFingerprint !== 'string' ||
      !identity.topologyFingerprint ||
      ![identity.targetGeneration, identity.displayId, identity.processId].every(
        (value) => Number.isSafeInteger(value) && Number(value) > 0,
      ) ||
      (target.scope === 'display'
        ? identity.displayId !== target.displayId || identity.topologyFingerprint !== target.topologyFingerprint
        : identity.bundleId !== target.bundleId ||
          identity.processId !== target.processId ||
          identity.windowId !== target.windowId)
    )
      return blocked;
    this.phase = 'paused_approval';
    this.changed();
    let used = false,
      refusal: 'refused' | 'timeout' | undefined,
      executed = false;
    // Keep cleanup independent of caller cancellation. Epoch loss clears the
    // native panel at the takeover, seal or shutdown barrier instead.
    const annotate = async (annotation: Record<string, unknown>) => {
      const response = await runComputer(
        this.invocation,
        this.dispatch('approvalAnnotation', { annotation, epoch: bound.epoch }, epochSignal, bound),
      );
      if (!response.ok || record(await response.json())?.epoch !== bound.epoch)
        throw new Error('Approval annotation failed.');
    };
    let clearing: Promise<void> | undefined;
    const clear = () =>
      (clearing ??= (async () => {
        if (epochSignal.aborted || !this.valid(bound)) return;
        try {
          await annotate({ clear: true });
        } catch {
          if (!epochSignal.aborted && this.valid(bound)) this.stopGrant('Approval highlight could not be cleared.');
        }
      })());
    const cancel = () => {
      if (this.epochLifetime.signal === epochSignal) this.pendingDetails = undefined;
      void clear();
    };
    try {
      try {
        await annotate({ rect: position(node.bounds), pendingApproval: true });
      } catch {
        return blocked;
      }
      if (lifetime.aborted || !this.valid(bound)) return blocked;
      lifetime.addEventListener('abort', cancel, { once: true });
      const label = typeof node.label === 'string' ? node.label : '';
      this.pendingDetails = (id) =>
        id === liveFenceId && this.phase === 'paused_approval' && this.valid(bound) && !lifetime.aborted && !used
          ? structuredClone({ target, role: identity.role, label, action, recipient })
          : undefined;
      const recipient = Object.freeze({
        ...bound,
        targetRole: identity.role,
        targetLabel: label,
      });
      const outcome = await context.settle(recipient, action, lifetime, async (fence) => {
        if (
          used ||
          this.phase !== 'paused_approval' ||
          !this.valid(bound) ||
          lifetime.aborted ||
          fence.grantId !== bound.grantId ||
          fence.epoch !== bound.epoch ||
          fence.requestId !== requestId ||
          (needsApproval &&
            (fence.approvedFenceId !== liveFenceId ||
              !Number.isSafeInteger(fence.authorizedAt) ||
              Number(fence.authorizedAt) < askedAt)) ||
          !Number.isSafeInteger(fence.expiresAt) ||
          Number(fence.expiresAt) <= Date.now()
        )
          throw new Error('Stale approval.');
        used = true;
        await clear();
        if (lifetime.aborted || !this.valid(bound) || Number(fence.expiresAt) <= Date.now())
          throw new Error('Stale approval.');
        const authorizedAt = fence.authorizedAt ?? askedAt;
        if (
          !Number.isSafeInteger(authorizedAt) ||
          Number(authorizedAt) > Date.now() ||
          Number(authorizedAt) + 60000 <= Date.now()
        )
          throw new Error('Stale approval.');
        const executionFence = {
          authorizedAt,
          fingerprint: node.fingerprint,
          role: identity.role,
          bundleId: identity.bundleId,
          processId: identity.processId,
          windowId: identity.windowId,
          displayId: identity.displayId,
          targetGeneration: identity.targetGeneration,
          topologyFingerprint: identity.topologyFingerprint,
          epoch: bound.epoch,
          grantId: bound.grantId,
          expiresAt: Math.min(this.expiresAt!, Number(fence.expiresAt)),
        };
        const result = await runComputer(
          this.invocation,
          this.dispatch('act', payload, lifetime, bound, executionFence, (reason) => {
            refusal = reason;
          }),
        );
        if (!result.ok) throw new Error('Live action failed.');
        executed = true;
      });
      if (outcome === 'executed' && executed) {
        // The action ran, so an unusable reading only means it cannot be confirmed. It must not become an error.
        const readable = Number.isSafeInteger(snapshot.observedAt) && Number(snapshot.observedAt) > 0;
        if (needsApproval || !readable || epochSignal.aborted || signal.aborted) return { outcome: 'executed' };
        return { outcome: 'executed', before: lend(screenResult(snapshot, false), epochSignal, signal) };
      }
      if (refusal === 'timeout')
        return {
          outcome: 'blocked',
          settlement: refusal,
          reason: 'The app did not reply in time. The action could not be confirmed. Do not retry.',
        };
      if (refusal === 'refused') return { outcome: 'blocked', settlement: refusal, reason: 'The action was refused.' };
      if (outcome === 'uncertain' && this.valid(bound) && this.phase === 'paused_approval')
        this.stopGrant('Uncertain action.');
      return outcome === 'cancelled' && !used ? blocked : { ...blocked, settlement: 'uncertain' };
    } finally {
      lifetime.removeEventListener('abort', cancel);
      if (this.epochLifetime.signal === epochSignal) this.pendingDetails = undefined;
      used = true;
      await clear();
      if (this.phase === 'paused_approval' && this.valid(bound)) {
        this.phase = 'active';
        this.changed();
      }
    }
  }
  public readonly live: Omit<LiveComputerUseService, 'requestActivation'> = {
    readScreen: async (lease, options, signal) => {
      const bound = { grantId: lease.grantId, epoch: lease.epoch };
      const active = () =>
        this.phase === 'active' && !signal.aborted && this.valid(bound) && this.lease?.request.capabilities.vision;
      if (!active()) throw new Error('Screen unavailable.');
      const image = options.includeScreenshot === true;
      const epoch = this.epochLifetime.signal;
      const response = await runComputer(
        this.invocation,
        this.dispatch('observe', { includeScreenshot: image, epoch: bound.epoch, limit: 500 }, signal, bound),
      );
      if (!response.ok) throw new Error('Screen unavailable.');
      const screen = screenResult(await response.json(), image);
      if (epoch.aborted || !active()) {
        eraseScreen(screen);
        throw new Error('Screen unavailable.');
      }
      return lend(screen, epoch, signal);
    },
    context: (lease) => {
      if (this.phase !== 'active' || !this.valid(lease) || !this.lease) return;
      const request = this.lease.request;
      const signal = this.epochLifetime.signal;
      return {
        provider: request.provider,
        model: request.model,
        billingSource: request.billingSource,
        resolveBillingSource: (provider, model) => {
          try {
            if (signal.aborted || provider !== request.provider || model !== request.model || !this.valid(lease))
              return;
            const source = this.resolveBillingSource?.(provider, model);
            return source?.trim() && source === request.billingSource ? source : undefined;
          } catch {
            return undefined;
          }
        },
        sessionIncarnation: request.sessionIncarnation,
        activationId: request.activationId,
        mediaLeaseId: request.mediaLeaseId,
        mediaGeneration: request.mediaGeneration,
        connectionId: request.connectionId,
        routeGeneration: request.routeGeneration,
        retention: request.retention,
        capabilities: Object.freeze({ ...request.capabilities }),
        signal,
        verifyWindow: async (bounds) => {
          const target = request.target;
          if (
            signal.aborted ||
            !this.valid(lease) ||
            target.bundleId !== 'com.google.Chrome' ||
            target.processId !== bounds.pid
          )
            return;
          const id = await this.desktop?.verifyWindow?.(lease.grantId, bounds, signal);
          if (
            !signal.aborted &&
            this.phase === 'active' &&
            this.valid(lease) &&
            id !== undefined &&
            Number.isSafeInteger(id) &&
            id > 0 &&
            String(id) === target.windowId
          )
            return id;
          return undefined;
        },
      };
    },
    status: async () => {
      if (this.closed) return { phase: 'unavailable' };
      if (!this.lease) return { phase: 'inactive' };
      const phase = this.phase;
      if (
        phase === 'active' ||
        phase === 'paused_approval' ||
        phase === 'paused_takeover' ||
        phase === 'sealed' ||
        phase === 'resyncing'
      ) {
        if (!this.grantId || this.expired()) return { phase: 'unavailable' };
        return { phase, grantId: this.grantId, epoch: this.epoch };
      }
      return { phase };
    },
    subscribeFrames: async (listener) => {
      this.frames.add(listener);
      return () => this.frames.delete(listener);
    },
    registerSealParticipant: async (seal) => {
      this.participants.add(seal);
      return () => this.participants.delete(seal);
    },
    proposeAct: (lease, action, signal) => this.propose(lease, action, signal),
    annotate: async (lease, annotation, signal) => {
      if (
        !this.valid(lease) ||
        !this.lease?.request.capabilities.vision ||
        !record(annotation) ||
        record(annotation)?.pendingApproval !== undefined ||
        this.phase !== 'active'
      )
        throw new Error('Annotation unavailable.');
      const response = await runComputer(
        this.invocation,
        this.dispatch('annotate', { annotation: structuredClone(annotation), epoch: lease.epoch }, signal, {
          ...lease,
        }),
      );
      if (!response.ok) throw new Error('Annotation failed.');
    },
    pause: (lease) => this.interrupt(lease, 'pause'),
    seal: (lease) => this.interrupt(lease, 'seal'),
    currentGrant: () => this.liveAttempt && { ...this.liveAttempt },
    verifyRevoked: async (target) => this.matchesAttempt(target, this.revokedAttempt),
    stopGrant: async (target) => {
      if (!this.matchesAttempt(target, this.liveAttempt)) return this.matchesAttempt(target, this.revokedAttempt);
      await this.live.stop();
      return this.matchesAttempt(target, this.revokedAttempt);
    },
    stop: async () => {
      if (this.waitForStop) return this.waitForStop;
      const retry = this.phase === 'stopping';
      if (this.lease) this.stopGrant('Live Desktop was stopped.');
      if (!this.liveAttempt) return;
      if (this.closed || !this.lease) throw new Error('Live Desktop revocation unconfirmed.');
      const receipt = Deferred.makeUnsafe<void, Error>();
      this.stopReceipt = receipt;
      this.waitForStop = runComputer(this.invocation, Deferred.await(receipt).pipe(Effect.timeout(3000))).finally(
        () => {
          if (this.stopReceipt === receipt) {
            this.stopReceipt = undefined;
            this.waitForStop = undefined;
          }
        },
      );
      const waiting = this.waitForStop;
      if (retry && !this.invocation?.background?.signal.aborted) this.changed();
      return waiting;
    },
  };
  public constructor(options: ComputerUseApiOptions) {
    this.getLiveContext = options.getLiveContext;
    this.resolveBillingSource = options.resolveBillingSource;
    this.privateDetails = options.privateDetails;
    this.requestLiveActivation = options.requestLiveActivation;
    this.invocation = options.invocation;
    this.sessionId = options.sessionId ?? 'unknown';
    this.internalToken = options.internalToken;
    this.hubToken = options.hubToken;
    this.directEvents = options.directEvents;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? ComputerUseRequestBroker.DEFAULT_REQUEST_TIMEOUT_MS;
    this.desktop = options.desktop;
    this.beforeActivate = options.beforeActivate;
    this.onLateGrant = options.onLateGrant;
    this.publishRecording = options.publishRecording;
    this.onFinalizationError = options.onFinalizationError;
    this.#profileRuntime = options.profileRuntime;
    this.unsubscribePolicy = options.desktop?.subscribePolicy?.(({ revokedGrants }) => {
      const grantId = this.grantId;
      if (
        this.closed ||
        !grantId ||
        !this.holding() ||
        !revokedGrants?.some((entry) => entry.sessionId === this.sessionId && entry.grantId === grantId)
      )
        return;
      this.stopGrant('Desktop revoked the grant.');
    });
    this.unsubscribeDesktop = options.desktop?.subscribe(() => {
      this.inputController?.abort();
      this.expiry?.abort();
      if (!options.desktop?.available) {
        this.confirmStop(false);
        this.rejectPending('Desktop disconnected.');
        if (this.liveAttempt) this.phase = 'stopping';
        else {
          this.phase = 'failed';
          this.grantId = undefined;
          this.releaseActivation();
        }
        this.failure = {
          code: 'desktop_unavailable',
          message: 'Desktop disconnected.',
        };
      } else if (this.phase !== 'inactive' && this.phase !== 'failed') {
        this.phase = 'stopping';
        this.rejectPending('Control was stopped by Desktop.');
      }
      this.changed();
    });
  }

  public state(): ComputerUseSessionView {
    const live = this.lease?.request;
    // Only action enums, outcomes and times leave the broker. No labels, input, IDs or trace metadata.
    const feed = this.ledger.slice(-5).map(({ actionKind, outcome, timestamp }) => ({
      operation: 'act' as const,
      kind: actionKind,
      outcome,
      timestamp,
    }));
    return Object.freeze({
      sessionId: this.sessionId,
      revision: this.revision,
      ...(live
        ? {
            live: {
              retention: live.retention,
              control: live.capabilities.control,
              cursorSpeed: this.cursorSpeed ?? live.cursorSpeed,
              ...(feed.length ? { feed, latestAction: feed.at(-1) } : {}),
            },
          }
        : {}),
      ...(this.lease && this.grantId ? { epoch: this.epoch } : {}),
      ...(this.control ? { controlPending: true as const } : {}),
      wake: this.wake,
      phase: this.phase,
      ...(this.activation === undefined
        ? {}
        : {
            requestId: this.activation.requestId,
            target: this.activation.target,
            ...(this.activation.execution ? { execution: this.activation.execution } : {}),
            ...(this.activation.access === undefined ? {} : { access: this.activation.access }),
            ...(this.activation.durationSeconds === undefined
              ? {}
              : { durationMs: this.activation.durationSeconds * 1_000 }),
          }),
      ...(this.expiresAt === undefined ? {} : { expiresAt: this.expiresAt }),
      ...(this.failure === undefined ? {} : { failure: this.failure }),
      ...(this.artifact === undefined ? {} : { artifact: this.artifact }),
    });
  }

  /** Read the recorder behind this activation, not the access flags. Never take a new screen sample. */
  public async recordingStatus(requestId: string): Promise<'active' | 'ended' | 'error'> {
    const grant = this.grantId;
    const current = () =>
      !!grant &&
      this.grantId === grant &&
      this.activation?.requestId === requestId &&
      this.activation.access?.includes('record') &&
      !this.lease &&
      !this.closed &&
      this.phase === 'active';
    if (!current()) throw new Error('Recording access changed.');
    const status = await this.sendControl('lease_status', {});
    if (
      !current() ||
      status.ownedBySession !== true ||
      status.grantId !== grant ||
      (status.recording !== 'active' && status.recording !== 'ended' && status.recording !== 'error')
    )
      throw new Error('Desktop did not confirm the current recorder.');
    return status.recording;
  }
  /** Tools and the API share this broker. No socket, credential discovery, or second state store. */
  public sessionClient(): ComputerUseSessionClient {
    const result = async <T>(response: Response): Promise<T> => {
      const value = (await response.json()) as T & { error?: string };
      if (!response.ok) throw new Error(value.error ?? `Computer-use request failed (${response.status}).`);
      return value;
    };
    const requireDesktop = (): void => {
      if (this.lease || this.closed || !this.desktop?.available || this.desktop.enabled === false)
        throw new Error('Desktop computer use is unavailable.');
    };
    return {
      state: async () => {
        if (this.lease) throw new Error('Live grant is private.');
        return this.state();
      },
      subscribeStatus: (listener) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
      observe: async (signal, options = {}) => {
        requireDesktop();
        return result<ComputerUseObservation>(await this.enqueue('observe', observationOptions(options), signal));
      },
      act: async (action: ComputerUseAction, signal, stillCurrent) => {
        requireDesktop();
        if (!semanticAction(action as unknown as Record<string, unknown>))
          throw new Error('A valid semantic action is required.');
        return result(await this.performAction(action, signal, stillCurrent));
      },
      stop: async (signal) => {
        if (this.lease) throw new Error('Live grant is private.');
        signal?.throwIfAborted();
        this.inputController?.abort();
        if (this.phase !== 'inactive' && this.phase !== 'failed' && this.phase !== 'stopping') {
          this.phase = 'stopping';
          this.rejectPending('Computer use was stopped.');
          this.changed();
        }
        return this.state();
      },
    };
  }
  private changed(): void {
    if (!this.holding()) {
      this.control?.finish();
      this.epochLifetime.abort();
      this.detach?.();
      this.detach = undefined;
    }
    this.revision += 1;
    this.wake = (this.wake + 1) % COMPUTER_USE_WAKE_LIMIT;
    const state = this.state();
    for (const listener of this.listeners) listener(state);
    this.directEvents.publish(computerUseChannelType, this.sessionId, state);
  }

  private authorized(request: Request, token: string | undefined): boolean {
    return token !== undefined && request.headers.get('authorization') === `Bearer ${token}`;
  }

  public activateFast(channel: 'web' | 'phone') {
    const caller = { locality: 'fast', requestId: crypto.randomUUID(), channel } as const;
    this.startActivation(caller, { scope: 'desktop' }, undefined, false, undefined, ['see', 'control', 'hear']);
    return caller.requestId;
  }

  /** Only called by the in-process approved-operation handler. There is no HTTP activation route. */
  public activateApproved(
    approvalId: string,
    target: Record<string, unknown>,
    access: readonly ComputerUseAccess[],
    traceConsent: boolean,
    execution?: 'background',
  ): ComputerUseSessionView {
    return this.startActivation(
      { locality: 'approval', approvalId },
      target,
      undefined,
      traceConsent,
      undefined,
      access,
      execution,
    );
  }
  private startActivation(
    caller: ComputerUseActivationRequest['caller'],
    target: Record<string, unknown>,
    durationMs: number | undefined,
    traceConsent: boolean,
    lease?: LiveActivationLease,
    access?: readonly ComputerUseAccess[],
    execution?: 'background',
  ) {
    if (this.closed || !this.desktop?.available || !this.desktop.claimApproved || this.desktop.enabled === false)
      throw new Error('Desktop computer use is unavailable.');
    if (this.liveAttempt) throw new Error('Live Desktop revocation unconfirmed.');
    if (this.captureSealed) throw new Error('Computer use is sealed after sensitive input.');
    if (this.phase !== 'inactive' && this.phase !== 'failed') throw new Error('Computer use is already busy.');
    if (caller.locality === 'approval' && (!caller.approvalId || this.usedApprovals.has(caller.approvalId)))
      throw new Error('This computer-use approval has already been used.');
    if (durationMs !== undefined && !COMPUTER_USE_DURATION_CHOICES_MS.some((duration) => duration === durationMs))
      throw new Error('The requested duration is invalid.');
    this.beforeActivate?.();
    if (caller.locality === 'fast') {
      if (!this.desktop.claimFast || !this.desktop.releaseFast) throw new Error('Fast computer use is unavailable.');
      this.desktop.claimFast(caller.requestId, caller.channel);
    } else {
      this.desktop.claimApproved(caller.approvalId);
      this.usedApprovals.add(caller.approvalId);
    }
    const createdAt = Date.now();
    this.activation = Object.freeze({
      requestId: caller.locality === 'fast' ? caller.requestId : crypto.randomUUID(),
      target: Object.freeze({ ...target }),
      ...(execution ? { execution } : {}),
      ...(access === undefined ? {} : { access: Object.freeze([...access]) }),
      ...(durationMs === undefined ? {} : { durationSeconds: durationMs / 1_000 }),
      createdAt,
      confirmationExpiresAt: createdAt + COMPUTER_USE_CONFIRMATION_WINDOW_MS,
      confirmedAt: createdAt,
      traceConsent: traceConsent && target.scope !== 'desktop',
      caller: Object.freeze(caller),
    });
    this.lease = lease;
    this.cursorSpeed = lease?.request.cursorSpeed;
    if (lease) {
      const abort = () => {
        if (this.lease === lease) this.stopGrant('Activation cancelled.');
      };
      lease.signal.addEventListener('abort', abort, { once: true });
      this.detachLease = () => lease.signal.removeEventListener('abort', abort);
    }
    this.phase = 'awaiting_confirmation';
    this.armExpiry(lease?.request.activationExpiresAt ?? this.activation.confirmationExpiresAt);
    this.failure = undefined;
    this.publishing = undefined;
    this.artifact = undefined;
    this.changed();
    return this.state();
  }

  /** Capture the receipt before issuing Stop. Revoking control never waits for a file copy. */
  public recordingReceipt(requestId: string) {
    const receipt = this.recordings.get(requestId);
    if (!receipt) throw new Error('Recording access changed.');
    return Deferred.await(receipt).pipe(
      Effect.timeoutOrElse({
        duration: 180_000,
        orElse: () => Effect.fail(new ComputerRefusal({ message: 'Recording finalization is not confirmed.' })),
      }),
    );
  }

  public drainRecordings() {
    const pending = Array.from(this.recordings.keys(), (id) => this.recordingReceipt(id));
    return Effect.all(pending, { discard: true, concurrency: 'unbounded' });
  }

  private completeRecording(requestId: string, path?: string) {
    const receipt = this.recordings.get(requestId);
    if (!receipt) return;
    this.recordings.delete(requestId);
    Deferred.doneUnsafe(receipt, Effect.succeed(path));
  }

  /** End access immediately. A copy from this grant may finish after a later grant has started. */
  private async finalizeRecording(requestId: string, source: unknown): Promise<void> {
    this.publishing = requestId;
    const artifact = artifactView(source) ?? {
      artifactId: crypto.randomUUID(),
      status: 'failed' as const,
      failure: { code: 'recording_failed', message: 'Desktop did not return a recording.' },
    };
    let saved: string | undefined;
    // Enter while the stop request is live. Its response can drain before the copy finishes;
    // both notification and state listeners must still run under an admitted generation.
    try {
      await runComputer(
        this.invocation,
        computerIo(async (signal) => {
          try {
            saved = await this.publishRecording?.(requestId, artifact);
          } catch (error) {
            if (!signal.aborted && !this.closed) this.onFinalizationError?.(error);
          }
          if (artifact.status !== 'ready' || !artifact.sizeBytes || artifact.failure) saved = undefined;
          if (signal.aborted || this.closed || this.publishing !== requestId || this.phase !== 'inactive') return;
          this.publishing = undefined;
          this.artifact = saved
            ? artifact
            : {
                artifactId: artifact.artifactId,
                status: 'failed',
                ...(artifact.failure && { failure: artifact.failure }),
              };
          this.changed();
        }),
      );
    } catch (error) {
      if (!this.closed && !this.invocation?.background?.signal.aborted && !isComputerRetired(error)) {
        this.onFinalizationError?.(error);
      }
    } finally {
      this.completeRecording(requestId, saved);
    }
  }
  private releaseActivation(finalizing?: string): void {
    if (this.activation && this.activation.requestId !== finalizing) this.completeRecording(this.activation.requestId);
    this.#keyView = undefined;
    this.pendingDetails = undefined;
    const caller = this.activation?.caller;
    if (caller?.locality === 'approval') this.desktop?.releaseApproved?.(caller.approvalId);
    if (caller?.locality === 'fast') this.desktop?.releaseFast?.(caller.requestId);
    this.activation = undefined;
    this.lease = undefined;
    this.sealAck = undefined;
    this.sealPending = false;
    this.ledger.length = 0;
    this.detachLease?.();
    this.detachLease = undefined;
  }

  private rejectPending(message: string): void {
    const pending = this.pending;
    if (pending === undefined) return;
    this.pending = undefined;
    this.recordOutcome(pending, pending.claimed ? 'uncertain' : 'cancelled');
    if (!pending.claimed && pending.request.operation === 'act') this.#actionSequence--;
    pending.dispose();
    Deferred.doneUnsafe(pending.completion, Effect.fail(new ComputerRefusal({ message: message })));
  }

  /** Ordinary access outlives a slow or cancelled request. The model reads the screen again and carries on. */
  #stopAfterUncertainRequest(message: string): void {
    if (this.holding() && (this.lease || this.captureSealed || this.phase !== 'active')) {
      this.phase = 'stopping';
      this.rejectPending(message);
      this.changed();
    } else this.rejectPending(message);
  }

  private async performAction(
    action: ComputerUseAction,
    requestSignal?: AbortSignal,
    stillCurrent?: () => boolean,
  ): Promise<Response> {
    if (this.lease) return jsonError('Private Live grant.', 409);
    // Checked before a secret is resolved. Desktop refuses the action again on its side.
    if (this.activation !== undefined && this.activation.access?.includes('control') !== true)
      return jsonError('The person approved seeing only. Stop this access, then request control.', 403);
    if (
      this.activation?.execution === 'background' &&
      (!['set_value', 'expand', 'collapse', 'scroll'].includes(String(action.kind)) ||
        (action.kind === 'set_value' && hasInputTemplate(action.value)))
    )
      return jsonError(
        'Unavailable in background mode. No action was sent. Ask before requesting exclusive control.',
        403,
      );
    if (
      (action.kind === 'enter_fullscreen' || action.kind === 'exit_fullscreen') &&
      record(this.activation?.target)?.scope !== 'desktop'
    )
      return jsonError('Full screen requires a supported desktop window.', 403);
    if (this.resolvingInput) return jsonError('Another computer-use request is live.', 409);
    if (action.kind !== 'set_value' || !hasInputTemplate(action.value))
      return runComputer(
        this.invocation,
        this.dispatch('act', action, requestSignal, undefined, undefined, undefined, stillCurrent),
      );
    this.resolvingInput = true;
    const resolve = Effect.gen({ self: this }, function* () {
      if (this.phase !== 'active' || this.pending || !this.grantId) throw new ComputerRefusal({ message: '' });
      const parts = parseInputTemplate(action.value);
      const profile = this.#profileRuntime?.();
      if (!profile) throw new ComputerRefusal({ message: '' });
      const snapshot = profile.readSelection();
      const generation = snapshot.generation;
      const grantId = this.grantId;
      const target = this.#nativeTarget;
      const usesSecret = parts.some((part) => part.kind === 'secret');
      if (usesSecret && (!target || target.scope === 'desktop' || typeof target.bundleId !== 'string'))
        throw new ComputerRefusal({ message: '' });
      const controller = new AbortController();
      this.inputController = controller;
      const signal = AbortSignal.any([snapshot.signal, controller.signal, ...(requestSignal ? [requestSignal] : [])]);
      // No renderer or resolver may see private input before every capture
      // participant has acknowledged the very same epoch. Old hosts fail closed.
      const epoch = ++this.epoch;
      this.captureSealed = true;
      const [ack] = yield* computerIo(() =>
        Promise.all([
          this.sendControl('seal', { minEpoch: epoch, keepActiveForInput: true }),
          this.sealParticipants(grantId, epoch),
        ]),
      );
      if (
        ack.epoch !== epoch ||
        ack.event !== 'seal_ack' ||
        this.epoch !== epoch ||
        this.phase !== 'active' ||
        this.grantId !== grantId
      )
        throw new ComputerRefusal({ message: '' });
      signal.throwIfAborted();
      const runTemplateEffect = Effect.runPromiseWith(yield* Effect.context<never>());
      const value = yield* computerIo(() =>
        renderInputTemplate(parts, {
          readEnv: (name) => (snapshot.env && Object.hasOwn(snapshot.env, name) ? snapshot.env[name] : undefined),
          resolveSecret: (name) =>
            profile.resolveInputSecret(name, {
              surface: 'computer',
              target: target!.bundleId as string,
              signal,
            }),
          onResolved: () => {
            signal.throwIfAborted();
          },
          signal,
          runEffect: runTemplateEffect,
        }),
      );
      signal.throwIfAborted();
      if (
        this.closed ||
        this.phase !== 'active' ||
        this.grantId !== grantId ||
        this.#nativeTarget !== target ||
        this.#profileRuntime?.() !== profile ||
        profile.readSelection().generation !== generation
      )
        throw new ComputerRefusal({ message: '' });
      this.resolvingInput = false;
      return yield* this.dispatch(
        'act',
        {
          ...action,
          value,
          ...(usesSecret ? { sensitiveBundleId: target!.bundleId } : {}),
        },
        signal,
        undefined,
        undefined,
        undefined,
        stillCurrent,
      );
    });
    try {
      return await runComputer(this.invocation, resolve, requestSignal);
    } catch {
      return jsonError('Computer input template failed.', 400);
    } finally {
      this.inputController = undefined;
      this.resolvingInput = false;
    }
  }

  private enqueue(
    operation: ComputerUseBrokerRequest['operation'],
    payload?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    return runComputer(this.invocation, this.dispatch(operation, payload, signal));
  }
  private dispatch(
    operation: ComputerUseBrokerRequest['operation'] | 'approvalAnnotation',
    payload?: unknown,
    signal?: AbortSignal,
    live?: LiveDesktopEpoch,
    executionFence?: Record<string, unknown>,
    onFailure?: (reason: 'refused' | 'timeout') => void,
    stillCurrent?: () => boolean,
  ) {
    return Effect.gen({ self: this }, function* () {
      if (this.resolvingInput) return jsonError('Another computer-use request is live.', 409);
      if (operation === 'observe' && this.captureSealed)
        return jsonError('Observations are sealed after sensitive input.', 409);
      if (live ? !this.valid(live) : !!this.lease) return jsonError('Stale grant.', 409);
      if (
        this.phase !== (executionFence || operation === 'approvalAnnotation' ? 'paused_approval' : 'active') ||
        this.grantId === undefined ||
        this.expired()
      )
        return jsonError('Computer use is not active.', 409);
      if (this.pending !== undefined) return jsonError('Another computer-use request is live.', 409);
      if (signal?.aborted === true) return jsonError('The computer-use request was cancelled.', 499);
      if (stillCurrent && !stillCurrent()) return jsonError('Decision superseded before dispatch.', 409);
      const action = record(payload);
      if (operation === 'act' && action?.kind === 'key_press') {
        const refusal = live ? 'Not sent: keys need full control.' : desktopKeyRefusal(this.#keyView, action);
        if (refusal) return jsonError(refusal, 409);
      }
      // Consume the observation before publishing any mutation, even if its receipt is lost.
      if (operation === 'observe' || operation === 'act') this.#keyView = undefined;
      if (operation === 'act') this.#mutationRevision++;
      const sequence = operation === 'act' ? ++this.#actionSequence : undefined;
      const request: ComputerUseBrokerRequest = {
        id: crypto.randomUUID(),
        operation: operation === 'approvalAnnotation' ? 'annotate' : operation,
        ...(executionFence ? { executionFence } : {}),
        grantId: this.grantId,
        ...(sequence === undefined ? {} : { sequence }),
        ...(payload === undefined ? {} : { payload }),
      };
      // Admission and publication happen in one synchronous turn, before any suspension.
      const completion = Deferred.makeUnsafe<unknown, Error>();
      const stop = (message: string) => {
        if (this.pending?.completion === completion) this.#stopAfterUncertainRequest(message);
      };
      const onAbort = () => stop('The computer-use request was cancelled.');
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending = {
        request,
        completion,
        claimed: false,
        startedAt: Date.now(),
        onFailure,
        dispose: () => signal?.removeEventListener('abort', onAbort),
      };
      const wait = Deferred.await(completion).pipe(
        Effect.timeoutOrElse({
          duration: this.#requestTimeoutMs,
          orElse: () =>
            Effect.suspend(() => {
              stop('The computer-use request timed out.');
              return Deferred.await(completion);
            }),
        }),
      );
      const result = yield* Effect.result(
        Effect.sync(() => this.changed()).pipe(
          Effect.andThen(wait),
          Effect.ensuring(Effect.sync(() => stop('The computer-use request was interrupted.'))),
        ),
      );
      if (result._tag === 'Success') return Response.json(this.captureSealed ? { applied: true } : result.success);
      const error = result.failure;
      return jsonError(
        this.captureSealed
          ? 'Sensitive computer input failed.'
          : error instanceof Error
            ? error.message
            : String(error),
        502,
      );
    });
  }

  public async fetch(request: Request): Promise<Response> {
    if (this.closed) return jsonError('Computer-use broker is closed.', 503);
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'GET' && path === routes.artifact.path) {
      if (
        !(this.desktop?.authorizeRecording?.(request.headers) ?? this.desktop?.authorize(request.headers)) ||
        !this.desktop?.fetchRecording
      )
        return jsonError('Not found.', 404);
      const artifactId = url.searchParams.get('artifactId') ?? '';
      const offsetText = url.searchParams.get('offset') ?? '';
      const offset = Number(offsetText);
      if (
        !/^[0-9]+$/u.test(offsetText) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > COMPUTER_USE_RECORDING_MAX_BYTES
      )
        return jsonError('Invalid recording offset.', 400);
      return this.desktop.fetchRecording(artifactId, `bytes=${offset}-${offset + 1024 * 1024 - 1}`);
    }
    const agent = path.startsWith('/agent/');
    const hub = path.startsWith('/hub/');
    if ((agent && !this.authorized(request, this.internalToken)) || (hub && !this.authorized(request, this.hubToken)))
      return jsonError('Not found.', 404);

    if (agent && this.lease) return jsonError('Private Live grant.', 409);
    if (request.method === 'POST' && path === routes.hubLiveDetails.path) {
      const { approvalId, connectionId, channel } = await body(request);
      if (typeof connectionId !== 'string' || !connectionId || (channel !== 'phone' && channel !== 'web'))
        return jsonError('Invalid viewer.', 400);
      if (typeof approvalId !== 'string') return jsonError('Invalid approval.', 400);
      const details = await this.privateDetails?.(approvalId, (id) => this.pendingDetails?.(id), {
        connectionId,
        channel,
      });
      return Response.json(details ?? null, { headers: { 'cache-control': 'no-store' } });
    }
    if (request.method === 'GET' && path === routes.hubState.path) {
      const policy = this.desktop?.policy;
      const context =
        policy?.enabled && policy.liveDesktop.enabled && policy.liveDesktop.vision
          ? this.getLiveContext?.()?.read()
          : undefined;
      const vision = context && {
        provider: context.provider,
        model: context.model,
        billingSource: context.billingSource,
      };
      return Response.json({ ...this.state(), vision });
    }
    if (request.method === 'GET' && path === routes.agentState.path) return Response.json(this.state());
    if (request.method === 'POST' && path === routes.agentObserve.path)
      return this.enqueue('observe', undefined, request.signal);
    if (request.method === 'POST' && path === routes.agentAction.path) {
      const action = await body(request);
      if (!semanticAction(action)) return jsonError('A valid semantic action is required.', 400);
      return this.performAction(action as unknown as ComputerUseAction, request.signal);
    }
    if (request.method === 'POST' && (path === routes.agentStop.path || path === routes.hubRequestStop.path)) {
      const lease = this.lease;
      if (lease) {
        const reason = path === routes.hubRequestStop.path ? record(await body(request))?.reason : undefined;
        if (this.lease === lease) {
          if (typeof reason === 'string' && this.phase === 'activating')
            this.failure = { code: 'desktop_unavailable', message: reason.slice(0, 512) };
          this.stopGrant('Live Desktop stopped.');
        }
      } else await this.sessionClient().stop();
      return Response.json(this.state(), { status: 202 });
    }
    if (request.method === 'POST' && path === routes.hubRequestLiveActivation.path) {
      const proposal = await body(request);
      if (
        !Value.Check(LiveProposalSchema, proposal) ||
        (proposal.target.scope === 'display' && proposal.capabilities.control)
      )
        return jsonError('Invalid Live Desktop proposal.', 400);
      if (this.requestLiveActivation) {
        try {
          return Response.json(await this.requestLiveActivation(proposal, request.signal), { status: 202 });
        } catch {
          return jsonError('Live Desktop approval rejected.', 403);
        }
      }
      return jsonError('Live Desktop approval is unavailable.', 503);
    }
    if (request.method === 'GET' && path === routes.hubActivation.path) {
      if (this.activation?.confirmedAt === undefined || this.phase !== 'awaiting_confirmation')
        return Response.json(null);
      const lease = this.lease;
      if (lease) {
        if (!(await this.checkLease(lease)) || this.phase !== 'awaiting_confirmation') {
          if (this.lease === lease && this.phase === 'awaiting_confirmation') this.stopGrant('Approval expired.');
          return Response.json(null);
        }
        const a = this.activation,
          r = lease.request;
        const live = {
          requestId: a.requestId,
          activationAttemptId: a.requestId,
          activationGeneration: this.revision + 1,
          grantMode: 'live_desktop',
          target: r.target,
          durationSeconds: a.durationSeconds,
          createdAt: r.requestedAt,
          expiresAt: r.activationExpiresAt,
          retention: r.retention,
          recordingAudio: 'none',
          capabilities: r.capabilities,
          cursorSpeed: r.cursorSpeed,
          keepTrace: false,
          caller: a.caller,
        };
        if (!Value.Check(LiveActivationSchema, live)) {
          this.stopGrant('Invalid grant.');
          return Response.json(null);
        }
        this.liveAttempt = { activationAttemptId: a.requestId };
        this.phase = 'activating';
        this.changed();
        return Response.json(live);
      }
      // Once handed to Desktop, activation can still succeed after a stop. Own
      // the receipt from dispatch until rejection or final artifact publication.
      if (this.activation.access?.includes('record'))
        this.recordings.set(this.activation.requestId, Deferred.makeUnsafe<string | undefined>());
      this.phase = 'activating';
      this.changed();
      return Response.json(this.activation);
    }
    if (request.method === 'GET' && path === routes.hubAuthorization.path)
      return Response.json(this.grantId === undefined ? null : { grantId: this.grantId, expiresAt: this.expiresAt });
    if (request.method === 'GET' && path === routes.hubControlNext.path) {
      if (!this.control || this.control.claimed || !this.holding()) return Response.json(null);
      this.control.claimed = true;
      return Response.json(this.control.request);
    }
    if (request.method === 'POST' && path === routes.hubControlComplete.path) {
      const input = await body(request);
      if (!Value.Check(CompletionSchema, input)) return jsonError('Invalid control receipt.', 400);
      if (!this.control?.claimed || this.control.request.id !== input.id) return jsonError('Stale control.', 409);
      this.control.finish('error' in input ? undefined : record(input.result));
      return Response.json(this.state());
    }
    if (request.method === 'POST' && path === routes.hubSpeed.path) {
      const input = await body(request);
      if (
        !Value.Check(SpeedSchema, input) ||
        !this.lease?.request.capabilities.control ||
        !this.routeMatches(this.lease) ||
        !this.grantId ||
        this.control ||
        this.phase !== 'active' ||
        input.expectedRequestId !== this.activation?.requestId ||
        input.expectedEpoch !== this.epoch ||
        this.expired()
      )
        return jsonError('Stale speed change.', 409);
      try {
        const ack = await this.sendControl('set_cursor_speed', { cursorSpeed: input.cursorSpeed });
        if (ack.epoch !== this.epoch || this.epoch !== input.expectedEpoch) throw new Error();
        this.cursorSpeed = input.cursorSpeed;
      } catch {
        this.changed();
        return jsonError('Speed change not confirmed.', 409);
      }
      this.changed();
      return Response.json(this.state());
    }
    if (request.method === 'POST' && path === routes.hubResume.path) {
      const input = await body(request);
      const grantId = this.grantId;
      if (
        !Value.Check(ResumeSchema, input) ||
        this.sealPending ||
        (this.phase === 'sealed' && this.sealAck !== this.epoch) ||
        !this.lease ||
        !this.routeMatches(this.lease) ||
        !grantId ||
        this.control ||
        input.expectedRequestId !== this.activation?.requestId ||
        input.expectedEpoch !== this.epoch ||
        this.phase !== input.expectedPhase ||
        this.expired()
      )
        return jsonError('Stale resume.', 409);
      try {
        const result = await this.sendControl('resume', {
          expectedRequestId: input.expectedRequestId,
          expectedPhase: this.phase,
          expectedEpoch: this.epoch,
          verifyUnsealed: true,
        });
        if (this.phase !== input.expectedPhase || result.epoch !== this.epoch + 1) throw new Error();
        this.epoch++;
        this.epochLifetime = new AbortController();
        if (!this.valid({ grantId, epoch: this.epoch })) throw new Error();
        this.phase = 'active';
        this.changed();
        return Response.json(this.state());
      } catch {
        if (grantId === this.grantId) this.stopGrant('Resume failed.');
        return jsonError('Resume failed.', 409);
      }
    }
    if (request.method === 'GET' && path === routes.hubNext.path) {
      if (this.lease && this.grantId && !this.valid({ grantId: this.grantId, epoch: this.epoch }))
        return Response.json(null);
      // A lost completion is uncertain. Never offer the same dispatch to a second consumer.
      if (!this.pending || this.pending.claimed) return Response.json(null);
      if (
        this.expired() ||
        (this.pending.request.executionFence && Number(this.pending.request.executionFence.expiresAt) <= Date.now())
      ) {
        this.stopGrant('Dispatch deadline expired.');
        return Response.json(null);
      }
      this.pending.claimed = true;
      return Response.json(this.pending.request);
    }
    if (request.method === 'POST' && path === routes.hubComplete.path) {
      const input = await body(request);
      if (!Value.Check(CompletionSchema, input)) return jsonError('Invalid completion receipt.', 400);
      const id = typeof input.id === 'string' ? input.id : undefined;
      if (!this.pending?.claimed || this.pending.request.id !== id) return jsonError('The request is stale.', 409);
      const pending = this.pending;
      this.pending = undefined;
      pending.dispose();
      if ('error' in input) {
        const { operation, sequence, executionFence, grantId } = pending.request;
        const next = input.details?.authoritativeNextSequence;
        const recorded =
          input.details &&
          'sequence' in input.details &&
          input.details.sequence === sequence &&
          sequence !== undefined &&
          next === sequence + 1 &&
          sequence === this.#actionSequence &&
          executionFence &&
          this.phase === 'paused_approval' &&
          this.valid({ grantId, epoch: Number(executionFence.epoch) }) &&
          (input.code === 'app_reply_timeout' || input.code === 'action_refused');
        const rejected =
          input.details &&
          'preExecution' in input.details &&
          input.code !== 'app_reply_timeout' &&
          input.code !== 'action_refused' &&
          (next === undefined || next === sequence);
        if (
          operation === 'act' &&
          !executionFence &&
          !this.lease &&
          !this.captureSealed &&
          input.code === 'stale_request' &&
          (!input.details || rejected)
        )
          this.#staleRevision = this.#mutationRevision;
        this.recordOutcome(pending, rejected || (recorded && input.code === 'action_refused') ? 'failed' : 'uncertain');
        if (recorded) pending.onFailure?.(input.code === 'app_reply_timeout' ? 'timeout' : 'refused');
        else if (rejected && operation === 'act') {
          pending.onFailure?.('refused');
          if (next !== undefined) this.#actionSequence = next - 1;
          else void this.resync(grantId);
        } else if (
          executionFence ||
          input.details ||
          (this.lease || this.captureSealed ? !keepsAccess(input.code) : input.code === ACCESS_GONE)
        ) {
          this.phase = 'stopping';
          this.failure = { code: 'desktop_unavailable', message: input.error.slice(0, 512) };
        }
        Deferred.doneUnsafe(pending.completion, Effect.fail(new ComputerRefusal({ message: input.error })));
      } else {
        this.recordOutcome(pending, 'succeeded');
        if (pending.request.operation === 'observe' && !this.lease && !this.captureSealed)
          this.#keyView = desktopKeyView(input.result as ComputerUseObservation);
        Deferred.doneUnsafe(pending.completion, Effect.succeed(input.result));
      }
      this.changed();
      return Response.json(this.state());
    }
    if (request.method === 'POST' && path === routes.hubStop.path) {
      const input = await body(request);
      const grantId = record(input.host)?.grantId;
      if (input.revokedAttempt !== undefined && (!this.lease || input.revokedAttempt !== this.activation?.requestId))
        return jsonError('Stale revocation.', 409);
      if (this.lease && this.phase !== 'activating' && input.revokedAttempt !== this.activation?.requestId)
        return jsonError('Missing revocation receipt.', 409);
      const lateGrant = this.phase === 'stopping' && !this.grantId && typeof grantId === 'string';
      if (
        !this.lease &&
        ((input.host !== undefined && this.phase !== 'activating' && !lateGrant) ||
          (input.stoppedGrantId !== this.grantId && !lateGrant) ||
          (input.artifact !== undefined && !this.grantId))
      )
        return jsonError('Stale Desktop receipt.', 409);
      this.inputController?.abort();
      if (this.phase === 'activating' && input.revokedAttempt === undefined) {
        if (typeof input.error === 'string') {
          this.confirmStop(true);
          this.phase = 'failed';
          this.failure = {
            code: 'desktop_unavailable',
            message: input.error.slice(0, 512),
          };
          this.releaseActivation();
        } else {
          const host = record(input.host);
          if (
            typeof host?.grantId !== 'string' ||
            (host.expiresAt === undefined
              ? this.lease !== undefined
              : !Number.isFinite(host.expiresAt) || (host.expiresAt as number) <= Date.now())
          )
            return jsonError('Desktop did not issue a complete grant.', 502);
          const lease = this.lease;
          if (
            lease &&
            (!(await this.checkLease(lease)) ||
              this.phase !== 'activating' ||
              !host.grantId ||
              !Number.isSafeInteger(host.epoch) ||
              Number(host.epoch) < 1 ||
              Number(host.expiresAt) <= Date.now() ||
              Number(host.expiresAt) > Date.now() + lease.request.durationMinutes * 60000)
          ) {
            if (this.lease === lease) this.stopGrant('Invalid Live receipt.');
            return jsonError('Stale grant.', 409);
          }
          const selectedTarget = record(host.target);
          if (
            host.execution !== this.activation?.execution ||
            (host.execution === 'background' &&
              (!selectedTarget ||
                !this.activation?.target ||
                Object.entries(this.activation.target).some(([key, value]) => selectedTarget[key] !== value)))
          )
            return jsonError('Desktop did not confirm the approved background window. Update Po Desktop.', 502);
          this.#nativeTarget = selectedTarget === undefined ? undefined : Object.freeze({ ...selectedTarget });
          if (this.activation !== undefined && selectedTarget !== undefined)
            this.activation = Object.freeze({
              ...this.activation,
              target: Object.freeze({ ...selectedTarget }),
            });
          this.grantId = host.grantId;
          if (this.liveAttempt) this.liveAttempt.grantId = host.grantId;
          this.expiresAt = host.expiresAt as number | undefined;
          this.#actionSequence = 0;
          this.phase = 'active';
          this.epochLifetime = new AbortController();
          // The confirmation timer must not outlive activation and end access that has no limit.
          if (this.expiresAt === undefined) this.expiry?.abort();
          else this.armExpiry(this.expiresAt);
          if (lease) {
            this.epoch = Number(host.epoch);
            try {
              this.attachStreams(this.grantId);
            } catch {
              this.stopGrant('Stream binding failed.');
              return jsonError('Streams unavailable.', 503);
            }
          }
        }
      } else if (lateGrant) {
        // Desktop confirmed an in-flight activation after Stop. Keep the grant ID for the stop receipt.
        this.grantId = grantId;
      } else {
        this.expiry?.abort();
        this.confirmStop(true);
        this.rejectPending('The computer-use session stopped.');
        const recording =
          this.grantId && (this.activation?.access?.includes('record') || this.lease?.request.retention === 'record')
            ? this.activation?.requestId
            : undefined;
        this.phase = 'inactive';
        this.grantId = undefined;
        this.expiresAt = undefined;
        this.releaseActivation(recording);
        this.#nativeTarget = undefined;
        if (recording) void this.finalizeRecording(recording, input.artifact);
      }
      this.changed();
      if (lateGrant) this.onLateGrant?.();
      return Response.json(this.state());
    }
    return jsonError('Not found.', 404);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.confirmStop(false);
    for (const id of this.recordings.keys()) this.completeRecording(id);
    this.detach?.();
    this.releaseActivation();
    this.control?.finish();
    this.epochLifetime.abort();
    this.frames.clear();
    this.participants.clear();
    this.inputController?.abort();
    this.expiry?.abort();
    this.unsubscribePolicy?.();
    this.unsubscribeDesktop?.();
    this.listeners.clear();
    this.rejectPending('Computer-use broker closed.');
    this.grantId = undefined;
    this.expiresAt = undefined;
  }
}

export function createComputerUseApi(options: ComputerUseApiOptions): ComputerUseRequestBroker {
  return new ComputerUseRequestBroker(options);
}

export const api: PoApi = {
  basePath: API_BASE_PATH,
  start(context: PoApiContext): PoApiHandler {
    if (context.directEvents === undefined) throw new Error('Computer-use API requires the session direct event bus.');
    return createComputerUseApi({
      ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      ...(context.internalToken === undefined ? {} : { internalToken: context.internalToken }),
      ...(context.hubToken === undefined ? {} : { hubToken: context.hubToken }),
      directEvents: context.directEvents,
      desktop: context.computerUse,
    });
  },
};
