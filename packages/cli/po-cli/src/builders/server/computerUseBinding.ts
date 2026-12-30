import {
  PoComputerUseHostError,
  type PoComputerUseHostBinding,
  type PoComputerUsePolicy,
  type PoComputerUsePolicyEvent,
} from '@agimon-ai/po-core/hubChannel';
import { poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { Data, Effect, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';
import { ComputerUseRecordingStore } from './computerUseRecordings';
import { ComputerUseStreams } from './computerUseStreams';

class ComputerUseBindingFailure extends Data.TaggedError('ComputerUseBindingFailure')<{
  readonly cause: unknown;
}> {}

type LiveAttempt = {
  id: string;
  grantId?: string;
  stopped: boolean;
  confirmed?: boolean;
  revocationRequested?: boolean;
  stopping?: Promise<unknown>;
};
type Claim = {
  id: string;
  fastChannel?: 'web' | 'phone';
  activating?: boolean;
  attempt?: LiveAttempt;
  grantId?: string;
  stop?: Promise<unknown>;
};
/** Stopping ends access at once. The reply waits for the recording to be closed, which grows with its length. */
const STOP_REPLY_MS = 180_000;
const CONTROL = new Set(['lease_status', 'resync_sequence', 'pause', 'resume', 'seal', 'set_cursor_speed']);
function policyOf(value: unknown): PoComputerUsePolicy | undefined {
  const policy = value as PoComputerUsePolicy | undefined;
  const live = policy?.liveDesktop;
  if (
    typeof policy?.enabled !== 'boolean' ||
    !live ||
    [live.enabled, live.control, live.vision, live.hybridInput].some((flag) => typeof flag !== 'boolean') ||
    !['ephemeral', 'record'].includes(live.defaultRetention) ||
    !['slow', 'normal', 'fast', 'instant'].includes(live.cursorSpeed)
  )
    return;
  return Object.freeze({ enabled: policy.enabled, liveDesktop: Object.freeze({ ...live }) });
}
function detailsOf(code: string, value: unknown): PoComputerUseHostError['details'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { sequence, authoritativeNextSequence: next, preExecution } = value as Record<string, unknown>;
  if (next !== undefined && (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 1)) return;
  const keys = Object.keys(value);
  if (preExecution === true && keys.every((key) => key === 'preExecution' || key === 'authoritativeNextSequence'))
    return next === undefined ? { preExecution: true } : { preExecution: true, authoritativeNextSequence: next };
  if (
    (code === 'action_refused' || code === 'app_reply_timeout') &&
    typeof sequence === 'number' &&
    Number.isSafeInteger(sequence) &&
    sequence > 0 &&
    next === sequence + 1 &&
    keys.every((key) => key === 'sequence' || key === 'authoritativeNextSequence')
  )
    return { sequence, authoritativeNextSequence: next };
  return undefined;
}

const MAX_BYTES = 8 * 1024 * 1024;
const DESKTOP_HEADER = 'x-po-desktop';
type Transport = Pick<typeof process, 'send' | 'connected' | 'on' | 'off' | 'versions'> & {
  emitWarning?: typeof process.emitWarning;
};

/** The capability is discovered over the inherited Desktop IPC channel, never from environment flags. */
export async function createComputerUseBinding(
  transport: Transport,
  remotePolicy: {
    isDeviceAuthorized?: (deviceId: string) => boolean;
    stepUpRequired?: () => boolean;
  } = {},
): Promise<(PoComputerUseHostBinding & { readonly supportsLiveDesktop: boolean }) | undefined> {
  // Ordinary Node IPC parents do not answer the Desktop hello.
  if (!transport.send || !transport.connected || !transport.versions.electron) return undefined;
  if (!cliHost.runtime.temporaryDirectory) throw new Error('A host temporary directory is required.');
  const recordings = new ComputerUseRecordingStore(
    getOrThrow(await cliHost.files().createTempDir('po-recordings-', BACKGROUND_CONTEXT)),
  );
  let version = 1;
  let supportsLiveDesktop = false;
  let policy: PoComputerUsePolicy | undefined;
  let pipe: { close(): void } | undefined;
  const streams = new ComputerUseStreams();
  const policyListeners = new Map<(event: PoComputerUsePolicyEvent) => void, string>();
  const liveRetention = new Map<string, 'ephemeral' | 'record'>();
  // Retain the attempt through claim release: cancellation cannot wait for an activate reply.
  const attempts = new Map<string, LiveAttempt>();
  let available = false;
  let enabled = false;
  let closed = false;
  let token = '';
  let generation: string | undefined;
  // Trace consent recorded per grant from the frozen activation the person approved. Absent means false.
  const traceConsent = new Map<string, boolean>();
  const ownedSessions = new Set<string>();
  const claims = new Map<string, Claim>();
  const revokedSessions = new Set<string>();
  const listeners = new Map<() => void, string | undefined>();
  const delegations = new Map<
    string,
    {
      deviceId: string;
      approved: boolean;
      /** Desktop holds a grant now. An expiry is optional, so it cannot stand in for this. */
      active: boolean;
      abort: AbortController;
      grantId?: string;
      expiresAt?: number;
    }
  >();
  const nativeAuthorized = (headers: Headers): boolean => {
    const proof = headers.get(DESKTOP_HEADER) ?? '';
    const encoder = new TextEncoder();
    return (
      available &&
      /^[a-f0-9]{64}$/u.test(proof) &&
      cliHost.hostCrypto.timingSafeEqual(encoder.encode(proof), encoder.encode(token))
    );
  };
  const remoteCaller = (headers: Headers) => {
    const caller = poApiCallerFrom(headers);
    return caller?.locality === 'remote' && remotePolicy.isDeviceAuthorized?.(caller.deviceId) === true
      ? caller
      : undefined;
  };
  const notify = (sessionId?: string): void => {
    for (const [listener, session] of listeners)
      if (sessionId === undefined || session === undefined || session === sessionId) listener();
  };
  const revoke = (sessionId: string, retainRecording = false): void => {
    const delegated = delegations.get(sessionId);
    if (delegated === undefined) return;
    if (!retainRecording) delegations.delete(sessionId);
    streams.stop(sessionId);
    delegated.active = false;
    delegated.expiresAt = undefined;
    delegated.abort.abort();
    revokedSessions.add(sessionId);
    if (delegated.grantId !== undefined && available) {
      void exchange(
        {
          type: 'po:computer-use:request',
          sessionId,
          operation: 'stop',
          payload: { grantId: delegated.grantId },
        },
        30_000,
      )
        .then((result) =>
          recordings.importStop(sessionId, delegated.grantId!, result.result, {
            liveRetention: liveRetention.get(delegated.grantId!),
            trace: traceConsent.get(delegated.grantId!) === true,
          }),
        )
        .catch(() => close());
    }
    notify(sessionId);
  };
  const pending = new Map<string, { finish: (value?: Record<string, unknown>, error?: Error) => void }>();
  const send = (value: object): void => {
    if (closed || !transport.connected) throw new Error('Desktop computer use is disconnected.');
    transport.send!(value, (error: Error | null) => {
      if (error) close();
    });
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    pipe?.close();
    streams.clear();
    policyListeners.clear();
    policy = undefined;
    available = false;
    token = '';
    transport.off('message', onMessage);
    transport.off('disconnect', close);
    transport.off('exit', close);
    for (const request of pending.values())
      request.finish(undefined, new Error('Desktop computer use is disconnected.'));
    pending.clear();
    for (const sessionId of delegations.keys()) revoke(sessionId);
    notify();
    listeners.clear();
    void recordings.close().catch(() => transport.emitWarning?.('Computer-use recording cleanup failed.'));
    // Keep ownership pinned while the server is alive, including after Desktop disconnects.
  };
  const onMessage = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    const availability = message.type === 'po:computer-use:availability' && message.version === 1;
    const handshake = !available && message.type === 'po:computer-use:ready' && message.version === 2;
    if (message.version !== version && !availability && !handshake) return;
    if (version === 2 && message.type === 'po:computer-use:control-event') {
      streams.control(message);
      return;
    }
    if (version === 2 && message.type === 'po:computer-use:policy') {
      const next = policyOf(message.policy);
      const revoked = message.revokedGrants === undefined ? [] : message.revokedGrants;
      if (
        !next ||
        next.enabled !== enabled ||
        !Array.isArray(revoked) ||
        revoked.some(
          (item) =>
            typeof item?.sessionId !== 'string' || typeof item.grantId !== 'string' || typeof item.reason !== 'string',
        )
      )
        return close();
      policy = next;
      const matching = revoked.filter(({ sessionId, grantId }) => attempts.get(sessionId)?.grantId === grantId);
      for (const { sessionId, grantId } of matching) {
        streams.stop(sessionId, grantId);
        const attempt = attempts.get(sessionId);
        if (attempt && attempt.grantId === grantId) attempt.stopped = true;
        const delegation = delegations.get(sessionId);
        if (delegation && delegation.grantId === grantId) {
          delegation.active = false;
          delegation.expiresAt = undefined;
          delegation.abort.abort();
          revokedSessions.add(sessionId);
        }
      }
      for (const [listener, id] of policyListeners)
        listener({
          policy: next,
          revokedGrants: matching.filter((item) => item.sessionId === id),
        });
      return;
    }
    if (message.type === 'po:computer-use:availability' && typeof message.enabled === 'boolean') {
      enabled = message.enabled;
      if (policy) policy = Object.freeze({ ...policy, enabled });
      streams.clear();
      for (const attempt of attempts.values()) attempt.stopped = true;
      // Native stop/expiry also notifies availability without changing the global setting.
      for (const sessionId of delegations.keys()) revoke(sessionId, true);
      notify();
      return;
    }
    if (typeof message.requestId !== 'string') return;
    if (message.type !== 'po:computer-use:ready' && message.type !== 'po:computer-use:response') return;
    if (new TextEncoder().encode(JSON.stringify(message)).byteLength > MAX_BYTES) {
      close();
      return;
    }
    pending.get(message.requestId)?.finish(message);
  };
  transport.on('message', onMessage);
  transport.on('disconnect', close);
  transport.on('exit', close);

  const slots = { request: 0, control: 0, emergency: 0 };
  const exchange = async (
    value: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    awaitCancelledGrant = false,
  ): Promise<Record<string, unknown>> => {
    signal?.throwIfAborted();
    const lane =
      value.type === 'po:computer-use:control'
        ? 'control'
        : value.type === 'po:computer-use:emergency-stop'
          ? 'emergency'
          : 'request';
    if (closed || slots[lane] >= (lane === 'control' ? 16 : lane === 'emergency' ? 1 : 128))
      throw new Error('Desktop computer-use transport is unavailable or busy.');
    const outcome = await cliHost.run(
      Effect.callback<Record<string, unknown>, ComputerUseBindingFailure>((resume) => {
        const requestId = crypto.randomUUID();
        const cancel = (): void => {
          try {
            send({ type: 'po:computer-use:cancel', version, requestId });
          } catch {
            // Delivery is best-effort; the caller still finishes the request locally.
            return;
          }
        };
        const finish = (result?: Record<string, unknown>, error?: Error): void => {
          if (!pending.delete(requestId)) return;
          slots[lane]--;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (error) resume(Effect.fail(new ComputerUseBindingFailure({ cause: error })));
          else resume(Effect.succeed(result!));
        };
        const onAbort = (): void => {
          cancel();
          // Ordinary approvals have no attempt-scoped stop. Keep listening for a late grant.
          if (awaitCancelledGrant) return;
          finish(undefined, new Error('Desktop computer-use request was cancelled.'));
        };
        const timer = setTimeout(() => {
          cancel();
          finish(undefined, new Error('Desktop computer-use request timed out.'));
        }, timeoutMs);
        slots[lane]++;
        pending.set(requestId, { finish });
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const message = { ...value, version, requestId };
          if (new TextEncoder().encode(JSON.stringify(message)).byteLength > MAX_BYTES)
            throw new Error('Desktop computer-use request is too large.');
          send(message);
        } catch (error) {
          finish(undefined, error instanceof Error ? error : new Error(String(error)));
        }
        return Effect.sync(() => {
          if (!pending.delete(requestId)) return;
          slots[lane]--;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
    return outcome.success;
  };

  try {
    const ready = await exchange({ type: 'po:computer-use:hello', versions: [2, 1] }, 1_500);
    if (
      ready.type !== 'po:computer-use:ready' ||
      typeof ready.token !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(ready.token)
    ) {
      throw new Error('Invalid Desktop capability handshake.');
    }
    if (ready.version === 2) {
      version = 2;
      supportsLiveDesktop = ready.liveDesktopProtocol === 11;
      policy = policyOf(ready.policy);
      if (!policy || policy.enabled !== ready.enabled) throw new Error('Invalid Desktop policy.');
      if (ready.frameFd === 4) {
        if (!cliHost.openDesktopFramePipe) throw new Error('Desktop frame pipe is unavailable.');
        pipe = cliHost.openDesktopFramePipe({
          onData(chunk) {
            try {
              streams.push(chunk);
            } catch {
              close();
            }
          },
          onClose: close,
        });
      }
    }
    token = ready.token;
    available = true;
    enabled = ready.enabled === true;
  } catch {
    close();
    return undefined;
  }

  const checkResponse = (result: Record<string, unknown>, attempt?: LiveAttempt) => {
    if (
      typeof result.hostGeneration !== 'string' ||
      (generation !== undefined && generation !== result.hostGeneration)
    ) {
      close();
      throw new Error('Desktop generation changed. Authorize a new session.');
    }
    generation = result.hostGeneration;
    if (result.ok !== true) {
      if (attempt) attempt.stopped = true;
      const message = typeof result.error === 'string' ? result.error : 'Desktop request failed.';
      throw typeof result.code === 'string'
        ? new PoComputerUseHostError({ code: result.code, message, details: detailsOf(result.code, result.details) })
        : new Error(message);
    }
  };
  const importStop = (sessionId: string, grantId: string, result: unknown) =>
    recordings.importStop(sessionId, grantId, result, {
      liveRetention: liveRetention.get(grantId),
      trace: traceConsent.get(grantId) === true,
    });
  // Keep the same finalization through release, including while recording import is pending.
  const stopApproved = (sessionId: string, approval: Claim, grantId: string) => {
    approval.stop ??= exchange(
      { type: 'po:computer-use:request', sessionId, operation: 'stop', payload: { grantId } },
      approval.attempt ? 30_000 : STOP_REPLY_MS,
    ).then((result) => {
      checkResponse(result);
      if (approval.attempt && (result.result as { stopped?: unknown } | undefined)?.stopped === true)
        approval.attempt.confirmed = true;
      return importStop(sessionId, grantId, result.result);
    });
    return approval.stop;
  };
  let revocationGeneration = 0;
  const revokeAttempt = (sessionId: string, attempt: LiveAttempt): Promise<unknown> => {
    if (attempt.confirmed) return Promise.resolve({ status: 'confirmed_revoked' });
    if (attempt.stopping) return attempt.stopping;
    attempt.revocationRequested = true;
    attempt.stopped = true;
    streams.stop(sessionId, attempt.grantId);
    const payload = {
      sessionId,
      activationAttemptId: attempt.id,
      ...(attempt.grantId ? { grantId: attempt.grantId } : {}),
      revocationGeneration: ++revocationGeneration,
    };
    attempt.stopping = exchange(
      { type: 'po:computer-use:emergency-stop', sessionId, operation: 'emergency_stop', payload },
      30_000,
    )
      .then((result) => {
        checkResponse(result);
        const receipt = result.result as { status?: unknown } | undefined;
        attempt.confirmed =
          receipt?.status === 'confirmed_revoked' || (!attempt.grantId && receipt?.status === 'no_grant_created');
        return receipt;
      })
      .finally(() => {
        attempt.stopping = undefined;
      });
    return attempt.stopping;
  };
  const match = ({
    sessionId,
    activationAttemptId,
    grantId,
  }: Parameters<NonNullable<PoComputerUseHostBinding['stopGrant']>>[0]) => {
    const attempt = attempts.get(sessionId);
    return attempt && attempt.id === activationAttemptId && (grantId === undefined || grantId === attempt.grantId)
      ? attempt
      : undefined;
  };

  const claim = (sessionId: string, id: string, fastChannel?: 'web' | 'phone') => {
    if (!available || !enabled) throw new Error('Desktop computer use is unavailable.');
    if (typeof id !== 'string' || id === '') throw new Error('A claim id is required.');
    const existing = claims.get(sessionId);
    if (existing?.id === id && existing.fastChannel === fastChannel) return;
    if (existing !== undefined || ownedSessions.has(sessionId) || delegations.has(sessionId))
      throw new Error('This session is already claimed.');
    claims.set(sessionId, { id, fastChannel });
    revokedSessions.delete(sessionId);
  };
  const release = (sessionId: string, id: string, fast: boolean) => {
    const approval = claims.get(sessionId);
    if (approval?.id !== id || (approval.fastChannel !== undefined) !== fast) return;
    claims.delete(sessionId);
    if (approval.stop) return;
    const { attempt, grantId } = approval;
    if (attempt) {
      // Only an explicit recovery request may retry an uncertain revocation.
      if (!attempt.revocationRequested)
        void revokeAttempt(sessionId, attempt).catch(() => {
          // pendingRevocation retains the attempt until Desktop confirms the stop.
          transport.emitWarning?.('Live Desktop revocation unconfirmed.');
        });
    } else if (grantId !== undefined) {
      void stopApproved(sessionId, approval, grantId).catch(() => close());
    }
  };

  return {
    supportsLiveDesktop,
    get revocationFailure() {
      return closed ? ('desktop_ipc_closed' as const) : undefined;
    },
    pendingRevocation(sessionId) {
      const attempt = attempts.get(sessionId);
      if (attempt?.stopped && !attempt.confirmed) return { activationAttemptId: attempt.id, grantId: attempt.grantId };
      return undefined;
    },
    async stopGrant(target) {
      const attempt = match(target);
      if (!available || !attempt) return false;
      await revokeAttempt(target.sessionId, attempt);
      return available && attempt.confirmed === true;
    },
    async verifyRevoked(target) {
      return available && match(target)?.confirmed === true;
    },
    get policy() {
      return policy;
    },
    subscribePolicy(sessionId, listener) {
      policyListeners.set(listener, sessionId);
      return () => {
        policyListeners.delete(listener);
      };
    },
    subscribeFrames: pipe ? streams.subscribeFrames.bind(streams) : undefined,
    subscribeControlEvents: version === 2 ? streams.subscribeControlEvents.bind(streams) : undefined,
    get available() {
      return available;
    },
    get enabled() {
      return available && enabled;
    },
    authorize: nativeAuthorized,
    readRecording: (scope, artifactId, range) => recordings.read(scope.sessionId, artifactId, range),
    authorizeActivation(headers) {
      if (!available || !enabled) return false;
      if (nativeAuthorized(headers)) return true;
      const caller = remoteCaller(headers);
      return (
        caller !== undefined &&
        (remotePolicy.stepUpRequired?.() === true ? caller.stepUp === 'verified' : caller.stepUp === 'not-required')
      );
    },
    authorizePending(sessionId, headers) {
      if (nativeAuthorized(headers)) return true;
      const caller = remoteCaller(headers);
      const delegated = delegations.get(sessionId);
      return (
        available &&
        enabled &&
        caller !== undefined &&
        delegated !== undefined &&
        delegated.deviceId === caller.deviceId &&
        !delegated.active &&
        !delegated.abort.signal.aborted
      );
    },
    authorizeRecording(sessionId, headers) {
      if (nativeAuthorized(headers)) return true;
      const caller = remoteCaller(headers);
      const delegated = delegations.get(sessionId);
      return (
        available && caller !== undefined && delegated?.approved === true && delegated.deviceId === caller.deviceId
      );
    },
    authorizeSession(sessionId, headers) {
      if (nativeAuthorized(headers)) return true;
      const caller = remoteCaller(headers);
      const delegated = delegations.get(sessionId);
      if (claims.has(sessionId)) return false;
      if (available && enabled && caller !== undefined && !ownedSessions.has(sessionId)) return true;
      return (
        available &&
        enabled &&
        caller !== undefined &&
        delegated?.approved === true &&
        delegated.active &&
        (delegated.expiresAt === undefined || delegated.expiresAt > Date.now()) &&
        delegated.deviceId === caller.deviceId &&
        !delegated.abort.signal.aborted
      );
    },
    claimSession(sessionId, headers) {
      if (!available || !enabled) throw new Error('Desktop computer use is unavailable.');
      if (claims.has(sessionId)) throw new Error('This session is claimed by an approved activation.');
      const caller = headers === undefined ? undefined : remoteCaller(headers);
      if (caller !== undefined) {
        const previous = delegations.get(sessionId);
        if (previous !== undefined && previous.deviceId !== caller.deviceId)
          throw new Error('This session belongs to another paired device.');
        if (previous?.abort.signal.aborted) {
          previous.abort = new AbortController();
          previous.grantId = undefined;
        }
        if (previous === undefined)
          delegations.set(sessionId, {
            deviceId: caller.deviceId,
            approved: false,
            active: false,
            abort: new AbortController(),
          });
      } else if (headers !== undefined && !nativeAuthorized(headers)) {
        throw new Error('Native or paired authorization is required.');
      }
      revokedSessions.delete(sessionId);
      ownedSessions.add(sessionId);
    },
    claimApproved: (sessionId, id) => claim(sessionId, id),
    releaseApproved: (sessionId, id) => release(sessionId, id, false),
    claimFast(sessionId, id, channel) {
      if (channel !== 'phone' && channel !== 'web') throw new Error('Invalid Fast channel.');
      claim(sessionId, id, channel);
    },
    releaseFast: (sessionId, id) => release(sessionId, id, true),
    approvalOf(sessionId) {
      const current = claims.get(sessionId);
      return current?.fastChannel ? undefined : current?.id;
    },
    revokeDevice(deviceId) {
      for (const [sessionId, delegated] of delegations) if (delegated.deviceId === deviceId) revoke(sessionId);
    },
    authorizePermissions(headers, change) {
      if (!available) return false;
      if (nativeAuthorized(headers)) return true;
      const caller = remoteCaller(headers);
      if (caller === undefined) return false;
      if (!change) return true;
      return remotePolicy.stepUpRequired?.() === true ? caller.stepUp === 'verified' : caller.stepUp === 'not-required';
    },
    async permissions(permission) {
      if (!available) throw new Error('Desktop is unavailable.');
      const result = await exchange(
        {
          type: 'po:desktop:permissions',
          ...(permission === undefined ? {} : { permission }),
        },
        // A request can wait on the person answering a macOS prompt.
        permission === undefined ? 10_000 : 120_000,
      );
      if (result.ok !== true)
        throw new Error(typeof result.error === 'string' ? result.error : 'Desktop permission request failed.');
      return result.result;
    },
    ownsSession: (sessionId) => ownedSessions.has(sessionId),
    forgetSession: (sessionId) => {
      revoke(sessionId);
      claims.delete(sessionId);
      streams.stop(sessionId);
      const attempt = attempts.get(sessionId);
      if (attempt) attempt.stopped = true;
      void recordings
        .forgetSession(sessionId)
        .catch(() => transport.emitWarning?.('Computer-use recording cleanup failed.'));
      // Keep private history pinned to Desktop, but never replay device approval after restart.
    },
    subscribe(listener, sessionId) {
      listeners.set(listener, sessionId);
      return () => {
        listeners.delete(listener);
      };
    },
    async request(scope, request) {
      if (!available) throw new Error('Desktop computer use is unavailable.');
      const emergency = request.operation === 'emergency_stop';
      const stopping = emergency || request.operation === 'stop';
      const control = CONTROL.has(request.operation);
      const current = attempts.get(scope.sessionId);
      const approval = claims.get(scope.sessionId);
      const stop = stopping
        ? (request.payload as { grantId?: unknown; activationAttemptId?: unknown } | undefined)
        : undefined;
      const matchingStop =
        current !== undefined &&
        stop != null &&
        (stop.activationAttemptId === current.id ||
          (current.grantId !== undefined && stop.grantId === current.grantId)) &&
        (stop.activationAttemptId === undefined || stop.activationAttemptId === current.id) &&
        (stop.grantId === undefined || stop.grantId === current.grantId);
      let payload = request.payload;
      let attempt: LiveAttempt | undefined;
      const activation =
        request.operation === 'activate'
          ? (request.payload as
              | { grantMode?: unknown; retention?: unknown; activationAttemptId?: unknown; caller?: unknown }
              | undefined)
          : undefined;
      const live = activation?.grantMode === 'live_desktop';
      const verifying = request.operation === 'verify_window';
      if (live && !supportsLiveDesktop)
        throw new Error('Update Po Desktop to use Live Desktop (IPC v2, Live Desktop protocol 11).');
      if (version === 1 && (verifying || emergency || control || request.operation === 'annotate'))
        throw new Error('Live Desktop requires IPC v2.');
      if (
        live &&
        (!policy?.enabled ||
          !policy.liveDesktop.enabled ||
          (activation.retention !== 'record' && activation.retention !== 'ephemeral'))
      )
        throw new Error('Live Desktop unavailable.');
      if (
        verifying &&
        (!current?.grantId ||
          current.stopped ||
          !policy?.enabled ||
          !policy.liveDesktop.enabled ||
          !policy.liveDesktop.vision ||
          (request.payload as { grantId?: unknown } | undefined)?.grantId !== current.grantId)
      )
        throw new Error('Live window unavailable.');
      if (
        current?.stopped &&
        current.grantId &&
        !stopping &&
        (request.payload as { grantId?: unknown } | undefined)?.grantId === current.grantId
      )
        throw new Error('Live Desktop grant was revoked.');
      if (revokedSessions.has(scope.sessionId) && !stopping && request.operation !== 'status')
        throw new Error('Computer-use delegation was revoked.');
      if (
        request.operation !== 'status' &&
        request.operation !== 'targets' &&
        !(emergency && matchingStop) &&
        !ownedSessions.has(scope.sessionId) &&
        !claims.has(scope.sessionId)
      ) {
        throw new Error('This session has not been authorized by Desktop.');
      }
      if (request.operation === 'activate') {
        const approvalId = approval?.id;
        const caller = (
          request.payload as
            | { caller?: { locality?: unknown; approvalId?: unknown; requestId?: unknown; channel?: unknown } }
            | undefined
        )?.caller;
        // Native and paired activation payloads (no approval caller) stay on their existing path.
        const approvalCaller = caller?.locality === 'approval';
        if (approval?.fastChannel || caller?.locality === 'fast') {
          const fast = request.payload as {
            requestId?: unknown;
            target?: { scope?: unknown };
            access?: unknown;
            traceConsent?: unknown;
          };
          if (
            !approval?.fastChannel ||
            caller?.locality !== 'fast' ||
            caller.channel !== approval.fastChannel ||
            caller.requestId !== approval.id ||
            fast.requestId !== approval.id ||
            activation?.grantMode !== undefined ||
            fast.target?.scope !== 'desktop' ||
            Object.keys(fast.target).length !== 1 ||
            fast.traceConsent !== false ||
            !Array.isArray(fast.access) ||
            fast.access.length !== 3 ||
            !fast.access.includes('see') ||
            !fast.access.includes('control') ||
            !fast.access.includes('hear')
          )
            throw new Error('Invalid Fast activation.');
        } else if (
          (live || approvalCaller || approvalId !== undefined) &&
          (!approvalCaller || typeof caller.approvalId !== 'string' || caller.approvalId !== approvalId)
        )
          throw new Error('Activation requires its approved claim.');
        if (current && !current.confirmed) throw new Error('Live activation already in progress.');
        if (approval?.activating) throw new Error('Approval already used.');
        if (live) {
          if (typeof activation.activationAttemptId !== 'string' || !activation.activationAttemptId)
            throw new Error('Missing Live activation attempt.');
          const { caller: _caller, ...wire } = activation;
          payload = wire;
          attempt = { id: activation.activationAttemptId, stopped: false };
          attempts.set(scope.sessionId, attempt);
        }
        if (approval) {
          approval.activating = true;
          approval.attempt = attempt;
        }
      }
      const delegated = delegations.get(scope.sessionId);
      if (delegated !== undefined && remotePolicy.isDeviceAuthorized?.(delegated.deviceId) !== true) {
        revoke(scope.sessionId);
        if (!stopping) throw new Error('The paired device was revoked.');
      }
      if (emergency && current) {
        if (!matchingStop) throw new Error('Stale Live revocation.');
        return revokeAttempt(scope.sessionId, current);
      }
      if (matchingStop) {
        current.stopped = true;
        streams.stop(scope.sessionId, current.grantId);
      }
      if (request.operation === 'stop' && approval?.grantId !== undefined && stop?.grantId === approval.grantId)
        return stopApproved(scope.sessionId, approval, approval.grantId);
      if (stopping && delegated !== undefined) {
        delegated.active = false;
        delegated.expiresAt = undefined;
        delegated.abort.abort();
      }
      const signal = emergency
        ? undefined
        : delegated === undefined || stopping
          ? request.signal
          : request.signal === undefined
            ? delegated.abort.signal
            : AbortSignal.any([request.signal, delegated.abort.signal]);
      const result = await exchange(
        {
          type: emergency
            ? 'po:computer-use:emergency-stop'
            : control
              ? 'po:computer-use:control'
              : 'po:computer-use:request',
          sessionId: scope.sessionId,
          operation: request.operation,
          ...(payload === undefined ? {} : { payload }),
        },
        request.operation === 'activate' ? 120_000 : request.operation === 'stop' ? STOP_REPLY_MS : 30_000,
        signal,
        request.operation === 'activate' && !!approval && !live,
      );
      checkResponse(result, attempt);
      if (request.operation === 'activate' && delegated !== undefined) {
        if (
          delegations.get(scope.sessionId) !== delegated ||
          delegated.abort.signal.aborted ||
          remotePolicy.isDeviceAuthorized?.(delegated.deviceId) !== true
        )
          throw new Error('The paired activation was revoked.');
        delegated.approved = true;
        delegated.active = true;
        const grant = result.result as { grantId?: unknown; expiresAt?: unknown } | undefined;
        delegated.expiresAt = typeof grant?.expiresAt === 'number' ? grant.expiresAt : undefined;
        if (typeof grant?.grantId === 'string') delegated.grantId = grant.grantId;
      }
      if (request.operation === 'activate') {
        const grantId = (result.result as { grantId?: unknown } | undefined)?.grantId;
        if (
          live &&
          typeof grantId === 'string' &&
          (activation.retention === 'record' || activation.retention === 'ephemeral')
        ) {
          if (!attempt || attempt.stopped || attempts.get(scope.sessionId) !== attempt)
            throw new Error('Live activation was revoked.');
          attempt.grantId = grantId;
          liveRetention.set(grantId, activation.retention);
          const grant = result.result as { epoch?: unknown; expiresAt?: unknown };
          if (
            typeof grant.epoch !== 'number' ||
            !Number.isSafeInteger(grant.epoch) ||
            grant.epoch < 0 ||
            typeof grant.expiresAt !== 'number' ||
            !Number.isSafeInteger(grant.expiresAt) ||
            grant.expiresAt <= Date.now()
          )
            throw new Error('Invalid Live Desktop lease.');
          streams.open(scope.sessionId, grantId, grant.epoch, grant.expiresAt);
        }
        const approved = (request.payload as { traceConsent?: unknown } | undefined)?.traceConsent === true;
        if (typeof grantId === 'string' && approved) traceConsent.set(grantId, true);
        if (approval && typeof grantId === 'string') {
          approval.grantId = grantId;
          // A replacement claim (even with the same id) cannot inherit a late grant.
          if (!live && (claims.get(scope.sessionId) !== approval || signal?.aborted)) {
            await stopApproved(scope.sessionId, approval, grantId);
            throw new Error('Approved activation was revoked.');
          }
        }
      }
      if (request.operation === 'stop') {
        if (delegated !== undefined) {
          delegated.active = false;
          delegated.expiresAt = undefined;
        }
        const grantId = (request.payload as { grantId?: unknown } | undefined)?.grantId;
        if (typeof grantId !== 'string') throw new Error('Recording finalization requires its grant.');
        return importStop(scope.sessionId, grantId, result.result);
      }
      if (verifying && (current?.stopped || attempts.get(scope.sessionId) !== current || signal?.aborted)) return;
      return result.result;
    },
    close() {
      if (closed) return;
      try {
        send({ type: 'po:computer-use:close', version });
      } finally {
        close();
      }
    },
  };
}
