import {
  contractFingerprint,
  foldDeliveries,
  PoProtocolError,
  RELOADING,
  UPDATE_REQUIRED,
  type ParamsOf,
  type PoCallOptions,
  type PoContract,
  type PoLive,
  type PoRef,
  type PoRefStatus,
  type ProtocolClient,
  type ProtocolConnectionState,
  type ProtocolLink,
} from '@agimon-ai/po-contract';
import { applyImmutable, type JsonValue, type Op } from '@agimon-ai/po-contract/delta';
import { Cause, Clock, Deferred, Effect, Exit, Record, Schema } from 'effect';

import { ProtocolDispatchFailure, WireDecodeError } from '../../dataTypes/transportErrors';
import {
  CHORD_WIRE_VERSION,
  decodeFrame,
  encodeFrame,
  parseServerResumeConnection,
  parseServerResumeToken,
  PING_INTERVAL_MS,
  PING_TIMEOUT_MS,
  WIRE_VERSION,
  type Frame,
} from './wire';

type State = Record<string, JsonValue>;

/** How long a hold refused with RELOADING waits before its one retry. */
const RELOAD_RETRY_DELAY_MS = 250;

/** Po's error for a failure frame: `[code, message, reason?]`, or a Chord 1.8 server's `['b' | 'w', { error }]`. */
function failureOf(code: unknown, message: unknown, reason: unknown): PoProtocolError {
  if (typeof message === 'object' && message !== null && 'error' in message) {
    const chord = (message as { error: { code?: string; message?: string } }).error;
    if (chord.code === 'contract_mismatch')
      return new PoProtocolError({
        code: UPDATE_REQUIRED,
        message: `The Po server runs other protocol code: ${chord.message ?? ''}`,
      });
    return new PoProtocolError({
      code: chord.code ?? 'failed',
      message: chord.message ?? 'Po protocol operation failed.',
    });
  }
  return new PoProtocolError({
    code: typeof code === 'string' ? code : 'failed',
    message: typeof message === 'string' ? message : 'Po protocol operation failed.',
    reason: typeof reason === 'string' ? reason : undefined,
  });
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new PoProtocolError({ code: 'aborted', message: 'The call was aborted.' });
}

const clock = Clock.Clock.defaultValue();
const nowMillis = (): number => clock.currentTimeMillisUnsafe();

const asDispatchFailure = (cause: unknown): ProtocolDispatchFailure => ProtocolDispatchFailure.make({ cause });

function runClientEffect<A>(effect: Effect.Effect<A, ProtocolDispatchFailure>): Promise<A> {
  return Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const [reason] = exit.cause.reasons;
    if (exit.cause.reasons.length === 1 && reason !== undefined && Cause.isFailReason(reason)) {
      throw reason.error.cause;
    }
    throw Cause.squash(exit.cause);
  });
}

function awaitAbort(signal: AbortSignal): Effect.Effect<never, Error> {
  return Effect.callback<never, Error>((resume) => {
    const onAbort = (): void => {
      resume(Effect.fail(abortError(signal)));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

interface Session {
  readonly link: ProtocolLink;
  readonly holds: Map<number, RefCore>;
  readonly awaitingHello: Set<RefCore>;
  readonly calls: Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>;
  nextId: number;
  helloReceived: boolean;
  resumeToken: string | undefined;
  resumeConnectionId: string | undefined;
  lastHeard: number;
  timer: ReturnType<typeof setInterval> | undefined;
}

interface RefCore {
  bind(session: Session): void;
  unbind(): void;
  onFrame(frame: Frame): void;
  fail(error: PoProtocolError): void;
}

export function createPoProtocolClient(options: {
  name?: string;
  openLink: () => Promise<ProtocolLink>;
  onError?: (error: unknown) => void;
}): ProtocolClient {
  const listeners = new Set<(change: { state: ProtocolConnectionState }) => void>();
  const refs = new Set<RefCore>();
  const refReadyDeferreds = new WeakMap<object, Deferred.Deferred<void, ProtocolDispatchFailure>>();
  let session: Session | undefined;
  let connecting: Promise<void> | undefined;
  let disposed = false;
  let updateError: PoProtocolError | undefined;

  const emit = (state: ProtocolConnectionState): void => {
    for (const listener of Array.from(listeners)) listener({ state });
  };
  const send = (target: Session, frame: Frame): void => target.link.send(encodeFrame(frame));

  const reportError = (error: unknown): void => {
    if (disposed || updateError !== undefined || !(error instanceof PoProtocolError) || error.code !== UPDATE_REQUIRED)
      return;
    updateError = error;
    emit('update_required');
    for (const ref of Array.from(refs)) ref.fail(error);
    session?.link.close();
  };

  const onMessage = (target: Session, message: Uint8Array): void => {
    target.lastHeard = nowMillis();
    const frame = decodeFrame(message);
    if (Schema.is(WireDecodeError)(frame)) {
      options.onError?.(frame);
      target.link.close();
      return;
    }
    const [tag, id] = frame;
    switch (tag) {
      case 'h':
        if (id !== WIRE_VERSION) {
          reportError(
            new PoProtocolError({
              code: UPDATE_REQUIRED,
              message:
                id === CHORD_WIRE_VERSION
                  ? 'The Po server speaks the retired Chord protocol.'
                  : `The Po server speaks wire version ${String(id)}.`,
            }),
          );
          return;
        }
        target.helloReceived = true;
        target.resumeToken = parseServerResumeToken(frame[2]);
        target.resumeConnectionId = parseServerResumeConnection(frame[2]);
        if (target.awaitingHello.size > 0) {
          const waiting = Array.from(target.awaitingHello);
          target.awaitingHello.clear();
          for (const ref of waiting) ref.bind(target);
        }
        return;
      case 'r':
      case 'e': {
        const pending = target.calls.get(id as number);
        if (pending === undefined) return;
        target.calls.delete(id as number);
        if (tag === 'r') pending.resolve(frame[2]);
        else pending.reject(failureOf(frame[2], frame[3], frame[4]));
        return;
      }
      case 'p':
        send(target, ['P']);
        return;
      case 'P':
        return;
      default:
        target.holds.get(id as number)?.onFrame(frame);
    }
  };

  const closeSession = (target: Session): void => {
    if (target.timer !== undefined) clearInterval(target.timer);
    for (const pending of target.calls.values())
      pending.reject(new PoProtocolError({ code: 'disconnected', message: 'The Po link closed.' }));
    target.calls.clear();
    target.awaitingHello.clear();
    for (const ref of target.holds.values()) ref.unbind();
    target.holds.clear();
    if (session !== target) return;
    session = undefined;
    emit('disconnected');
  };

  const call = (
    bound: () => { session: Session; hold: number } | undefined,
    whenBound: (signal: AbortSignal | undefined) => Effect.Effect<void, ProtocolDispatchFailure>,
    method: string,
    args: unknown,
    signal: AbortSignal | undefined,
  ): Effect.Effect<unknown, ProtocolDispatchFailure> =>
    Effect.gen(function* () {
      if (signal?.aborted) return yield* asDispatchFailure(abortError(signal));
      let current = bound();
      while (current === undefined) {
        yield* whenBound(signal);
        current = bound();
      }
      // The signal may have aborted while waiting: an already-aborted signal never fires its listener.
      if (signal?.aborted) return yield* asDispatchFailure(abortError(signal));
      const target = current.session;
      const id = target.nextId++;
      return yield* Effect.callback<unknown, ProtocolDispatchFailure>((resume) => {
        const onAbort = (): void => {
          if (!target.calls.delete(id)) return;
          send(target, ['x', id]);
          resume(Effect.fail(asDispatchFailure(abortError(signal!))));
        };
        target.calls.set(id, {
          resolve: (value) => {
            signal?.removeEventListener('abort', onAbort);
            resume(Effect.succeed(value));
          },
          reject: (failure) => {
            signal?.removeEventListener('abort', onAbort);
            resume(Effect.fail(asDispatchFailure(failure)));
          },
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          send(target, ['c', id, current.hold, method, args === undefined ? null : args]);
        } catch (failure) {
          target.calls.delete(id);
          signal?.removeEventListener('abort', onAbort);
          resume(Effect.fail(asDispatchFailure(failure)));
        }
        return Effect.sync(() => {
          target.calls.delete(id);
          signal?.removeEventListener('abort', onAbort);
        });
      });
    });

  const createRef = <C extends PoContract>(contract: C, params: ParamsOf<C>): PoRef<C> => {
    const fingerprint = contractFingerprint(contract);
    const stateKeys = Record.keys(contract.spec.state);
    let binding: { session: Session; hold: number } | undefined;
    let live = false;
    let state: State | undefined;
    let rev = 0;
    let resumeToken: string | undefined;
    let resumeConnectionId: string | undefined;
    let resumeHold: number | undefined;
    let awaitingResumedFirstFrame = false;
    let status: PoRefStatus = 'loading';
    let error: unknown;
    let released = false;
    // A hold refused with RELOADING retries once after a short wait; a second refusal ends it as usual.
    let reloadRetried = false;
    const clearResume = (): void => {
      rev = 0;
      resumeToken = undefined;
      resumeConnectionId = undefined;
      resumeHold = undefined;
      awaitingResumedFirstFrame = false;
    };
    const hasResumeState = (): boolean =>
      state !== undefined && resumeToken !== undefined && resumeHold !== undefined && rev > 0;
    const statusListeners = new Set<(status: PoRefStatus) => void>();
    const valueListeners = new Map<string, Set<(value: unknown) => void>>();
    const liveWaiters = new Set<() => void>();
    const readyDeferred = Deferred.makeUnsafe<void, ProtocolDispatchFailure>();
    const settleReady = (failure?: unknown): void => {
      Effect.runSync(
        failure === undefined
          ? Deferred.succeed(readyDeferred, undefined)
          : Deferred.fail(readyDeferred, asDispatchFailure(failure)),
      );
    };
    const ready = runClientEffect(readyDeferred.pipe(Deferred.await));
    // Marks the barrier handled so an unawaited ref never trips unhandledRejection; every awaiter of `ready`
    // still receives the failure, and setStatus keeps it in `error`.
    ready.catch(() => undefined);

    const setStatus = (next: PoRefStatus, failure?: unknown): void => {
      if (status === 'gone' || status === next) return;
      status = next;
      if (next === 'live') settleReady();
      if (next === 'gone') {
        error = failure;
        settleReady(failure ?? new PoProtocolError({ code: 'gone', message: `${contract.name} is gone.` }));
      }
      for (const listener of Array.from(statusListeners)) listener(next);
      for (const waiter of Array.from(liveWaiters)) waiter();
    };

    const publish = (previous: State | undefined, next: State): void => {
      state = next;
      for (const key of stateKeys) {
        if (previous !== undefined && Object.is(previous[key], next[key])) continue;
        for (const listener of Array.from(valueListeners.get(key) ?? [])) listener(next[key]);
      }
    };

    const core: RefCore = {
      bind(target) {
        if (released || status === 'gone' || binding !== undefined) return;
        if (hasResumeState() && !target.helloReceived) {
          target.awaitingHello.add(core);
          return;
        }
        const hold = target.nextId++;
        binding = { session: target, hold };
        live = false;
        target.holds.set(hold, core);
        if (hasResumeState() && target.resumeToken === resumeToken) {
          awaitingResumedFirstFrame = true;
          const hint =
            resumeConnectionId !== undefined
              ? { token: resumeToken, hold: resumeHold, rev, conn: resumeConnectionId }
              : { token: resumeToken, hold: resumeHold, rev };
          send(target, ['H', hold, contract.name, fingerprint, params, hint]);
        } else {
          clearResume();
          send(target, ['H', hold, contract.name, fingerprint, params]);
        }
      },
      unbind() {
        binding = undefined;
        live = false;
        awaitingResumedFirstFrame = false;
        setStatus('loading');
      },
      onFrame(frame) {
        if (binding === undefined) return;
        const [tag] = frame;
        if (tag === 'b' || tag === 'v' || tag === 's') {
          const wasResuming = awaitingResumedFirstFrame;
          awaitingResumedFirstFrame = false;
          let next: State;
          if (tag === 's') {
            try {
              if (state === undefined) throw new Error(`${contract.name}: delta received without baseline state.`);
              next = applyImmutable<State>(state, frame[2] as readonly Op[]);
            } catch (failure) {
              if (wasResuming) {
                const target = binding.session;
                const failedHold = binding.hold;
                target.holds.delete(failedHold);
                binding = undefined;
                live = false;
                clearResume();
                send(target, ['R', failedHold]);
                setStatus('loading');
                if (!released && status !== 'gone' && session === target) core.bind(target);
                return;
              }
              throw failure;
            }
            rev += 1;
          } else {
            next = frame[2] as State;
            rev = tag === 'b' ? 1 : rev + 1;
          }
          resumeToken = binding.session.resumeToken;
          resumeConnectionId = binding.session.resumeConnectionId;
          resumeHold = binding.hold;
          send(binding.session, ['a', binding.hold]);
          live = true;
          reloadRetried = false;
          publish(state, next);
          setStatus('live');
          return;
        }
        if (tag === 'f') {
          const failure = failureOf(frame[2], frame[3], frame[4]);
          const target = binding.session;
          target.holds.delete(binding.hold);
          binding = undefined;
          // The object's plugin was swapping generations: holding is idempotent, so try once more on this link.
          if (failure.code === RELOADING && !reloadRetried) {
            reloadRetried = true;
            live = false;
            setStatus('loading');
            Effect.runFork(
              Effect.sleep(RELOAD_RETRY_DELAY_MS).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (!released && status !== 'gone' && binding === undefined && session === target)
                      core.bind(target);
                  }),
                ),
              ),
            );
            return;
          }
          core.fail(failure);
          if (failure.code === UPDATE_REQUIRED) reportError(failure);
        }
      },
      fail(failure) {
        live = false;
        clearResume();
        setStatus('gone', failure);
        refs.delete(core);
      },
    };

    const whenBound = (signal: AbortSignal | undefined): Effect.Effect<void, ProtocolDispatchFailure> =>
      Effect.callback<void, ProtocolDispatchFailure>((resume) => {
        const check = (): boolean => {
          if (signal?.aborted) resume(Effect.fail(asDispatchFailure(abortError(signal))));
          else if (released) {
            const releasedError = new PoProtocolError({ code: 'released', message: `${contract.name} was released.` });
            resume(releasedError.pipe(asDispatchFailure, Effect.fail));
          } else if (status === 'gone')
            resume(
              Effect.fail(
                asDispatchFailure(error ?? new PoProtocolError({ code: 'gone', message: `${contract.name} is gone.` })),
              ),
            );
          else if (binding !== undefined && live) resume(Effect.void);
          else return false;
          return true;
        };
        if (check()) return;
        const waiter = (): void => {
          if (!check()) return;
          liveWaiters.delete(waiter);
          signal?.removeEventListener('abort', waiter);
        };
        liveWaiters.add(waiter);
        signal?.addEventListener('abort', waiter, { once: true });
        return Effect.sync(() => {
          liveWaiters.delete(waiter);
          signal?.removeEventListener('abort', waiter);
        });
      });

    const ref: Record<string, unknown> = {
      get status() {
        return status;
      },
      get error() {
        return error;
      },
      ready,
      onStatus(listener: (status: PoRefStatus) => void) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      release() {
        if (released) return;
        released = true;
        clearResume();
        refs.delete(core);
        session?.awaitingHello.delete(core);
        if (binding !== undefined) {
          binding.session.holds.delete(binding.hold);
          send(binding.session, ['R', binding.hold]);
          binding = undefined;
        }
        statusListeners.clear();
        valueListeners.clear();
        settleReady(new PoProtocolError({ code: 'released', message: `${contract.name} was released.` }));
        for (const waiter of Array.from(liveWaiters)) waiter();
      },
    };
    for (const key of stateKeys) {
      const member: PoLive<unknown> = {
        get value() {
          if (state === undefined)
            throw new PoProtocolError({ code: 'not_ready', message: `${contract.name}: not live yet` });
          return state[key];
        },
        subscribe(listener) {
          const fold = foldDeliveries(listener);
          let last: { value: unknown } | undefined;
          const deliver = (value: unknown): void => {
            if (last !== undefined && Object.is(last.value, value)) return;
            last = { value };
            fold(value);
          };
          let set = valueListeners.get(key);
          if (set === undefined) valueListeners.set(key, (set = new Set()));
          set.add(deliver);
          if (state !== undefined) deliver(state[key]);
          return () => {
            valueListeners.get(key)?.delete(deliver);
          };
        },
      };
      ref[key] = member;
    }
    for (const [name, schemas] of Record.toEntries(contract.spec.methods)) {
      ref[name] = async (...input: unknown[]): Promise<unknown> => {
        const callOptions = (schemas.args === undefined ? input[0] : input[1]) as PoCallOptions | undefined;
        const result = await runClientEffect(
          call(
            () => (binding !== undefined && live ? binding : undefined),
            whenBound,
            name,
            schemas.args === undefined ? undefined : input[0],
            callOptions?.signal,
          ),
        );
        return schemas.result === undefined ? undefined : result;
      };
    }
    refs.add(core);
    if (updateError !== undefined) core.fail(updateError);
    else if (session !== undefined) core.bind(session);
    refReadyDeferreds.set(ref, readyDeferred);
    return ref as PoRef<C>;
  };

  return {
    get connected() {
      return session !== undefined;
    },
    get updateRequired() {
      return updateError !== undefined;
    },
    connect() {
      if (disposed) return Promise.reject(new Error('The protocol client is disposed.'));
      if (updateError !== undefined) return Promise.reject(updateError);
      if (session !== undefined) return Promise.resolve();
      connecting ??= (async () => {
        try {
          const link = await options.openLink();
          if (disposed) {
            link.close();
            throw new Error('The protocol client is disposed.');
          }
          let open = true;
          const target: Session = {
            link,
            holds: new Map(),
            awaitingHello: new Set(),
            calls: new Map(),
            nextId: 0,
            helloReceived: false,
            resumeToken: undefined,
            resumeConnectionId: undefined,
            lastHeard: nowMillis(),
            timer: undefined,
          };
          link.onClose(() => {
            open = false;
            closeSession(target);
          });
          if (!open) return;
          link.onMessage((message) => onMessage(target, message));
          send(target, ['h', WIRE_VERSION, { resume: 1 }]);
          // The hello can close the link at once; a closed session must not start a heartbeat or become current.
          if (!open) return;
          target.timer = setInterval(() => {
            if (nowMillis() - target.lastHeard > PING_TIMEOUT_MS) link.close();
            else send(target, ['p']);
          }, PING_INTERVAL_MS);
          (target.timer as { unref?: () => void }).unref?.();
          session = target;
          emit('connected');
          for (const ref of Array.from(refs)) ref.bind(target);
        } finally {
          connecting = undefined;
        }
      })();
      return connecting;
    },
    disconnect() {
      session?.link.close();
    },
    reportError,
    dispose() {
      if (disposed) return;
      disposed = true;
      session?.link.close();
      listeners.clear();
    },
    onConnectionStateChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    hold(contract, params) {
      return createRef(contract, params);
    },
    async get(contract, params, getOptions) {
      const signal = getOptions?.signal;
      if (signal?.aborted) throw abortError(signal);
      const ref = createRef(contract, params);
      try {
        const readyDeferred = refReadyDeferreds.get(ref);
        await (signal === undefined || readyDeferred === undefined
          ? ref.ready
          : runClientEffect(
              readyDeferred.pipe(
                Deferred.await,
                Effect.raceFirst(awaitAbort(signal).pipe(Effect.mapError(asDispatchFailure))),
              ),
            ));
        return ref;
      } catch (failure) {
        ref.release();
        throw failure instanceof Error ? failure : new PoProtocolError({ code: 'failed', message: String(failure) });
      }
    },
  };
}
