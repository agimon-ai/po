import { Duration, Effect, Option, Scope, TxRef } from 'effect';

import { DiReadyLeaseError, DiReloadingError } from '../../dataTypes/diGenerationGateErrors';
import type { AsyncContextCarrier, DiInvocationClassification, RequestBorrowScope } from '../../schemas/asyncContext';
import type { DiGenerationId, DiNodeKey, DiScopeId } from '../../schemas/identity';

export interface DiGenerationIdentity {
  readonly scopeId: DiScopeId;
  readonly nodeKey: DiNodeKey;
  readonly generationId: DiGenerationId;
  readonly incarnation: number;
}

export interface DiGenerationIdentityInput {
  readonly scopeId?: DiScopeId;
  readonly nodeKey?: DiNodeKey;
  readonly generationId: DiGenerationId;
  readonly incarnation?: number;
}

let nextIncarnation = 0;

/** Build an opaque compound generation identity distinct across scopes, nodes, generations, and incarnations. */
export function makeDiGenerationIdentity(input: DiGenerationIdentityInput): DiGenerationIdentity {
  return {
    scopeId: input.scopeId ?? 'default',
    nodeKey: input.nodeKey ?? 'anonymous',
    generationId: input.generationId,
    incarnation: input.incarnation ?? ++nextIncarnation,
  };
}

/** Collision-safe canonical key for a compound generation identity. */
export function diGenerationIdentityKey(identity: DiGenerationIdentity): string {
  return JSON.stringify([identity.scopeId, identity.nodeKey, identity.generationId, identity.incarnation]);
}

/** Strict comparison across every component of a compound generation identity. */
export function sameDiGenerationIdentity(a: DiGenerationIdentity, b: DiGenerationIdentity): boolean {
  return (
    a.scopeId === b.scopeId &&
    a.nodeKey === b.nodeKey &&
    a.generationId === b.generationId &&
    a.incarnation === b.incarnation
  );
}

export type DiInvocationContext =
  | {
      kind: 'activation';
      activationId: string;
      ownerToken: symbol;
      ownerIdentity: DiGenerationIdentity;
      ownerGenerationId: DiGenerationId;
      consumed: boolean;
    }
  | { kind: 'background' }
  | { kind: 'request'; scope: BorrowScope };

export interface DiGenerationGateOptions {
  readonly generationId: DiGenerationId;
  readonly scopeId?: DiScopeId;
  readonly nodeKey?: DiNodeKey;
  readonly incarnation?: number;
  readonly identity?: DiGenerationIdentity;
  readonly carrier: AsyncContextCarrier<DiInvocationContext | undefined>;
  readonly leaseDrainMs: number;
}

export interface DiInvocationOptions {
  readonly signal?: AbortSignal;
  readonly classification?: DiInvocationClassification;
}

export interface DiGateLeaseState {
  readonly requests: number;
  readonly borrows: number;
  readonly admissionOpen: boolean;
  readonly revoked: boolean;
  readonly activationAborted: boolean;
}

export type DiReadyLeaseRejectionReason =
  | 'not_ready'
  | 'withdrawn'
  | 'superseded'
  | 'placement_changed'
  | 'environment_changed'
  | 'reloading'
  | 'revoked'
  | 'aborted'
  | 'disposed';

export type DiReadyLeaseValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: DiReadyLeaseRejectionReason; readonly detail?: string };

export interface DiReadyLeaseMember {
  readonly identity: DiGenerationIdentity;
  readonly gate: DiGenerationGate;
}

export interface DiReadyLeaseRequest {
  readonly scopeId: DiScopeId;
  readonly nodeKey: DiNodeKey;
  readonly placementKey?: string;
  readonly environmentRevision?: string | number;
  readonly expectedPlacementKey?: string;
  readonly expectedEnvironmentRevision?: string | number;
  readonly closure: readonly DiReadyLeaseMember[];
  /**
   * Optional STM predicate executed inside the same Effect.tx as closure validation and lease pinning.
   * Returning { ok: false, reason } rejects the lease atomically without pinning any member.
   */
  readonly validateTx?: Effect.Effect<DiReadyLeaseValidation, never, Effect.Transaction>;
  readonly signal?: AbortSignal;
}

export interface DiReadyLease {
  readonly scopeId: DiScopeId;
  readonly nodeKey: DiNodeKey;
  readonly placementKey: string | undefined;
  readonly environmentRevision: string | number | undefined;
  readonly identities: readonly DiGenerationIdentity[];
  readonly identityKeys: readonly string[];
  readonly signal: AbortSignal;
  readonly active: boolean;
  isCurrent(): boolean;
  run<T>(fn: () => T): T;
}

export type DiPreEntryOutcome =
  | { readonly _tag: 'ready' }
  | { readonly _tag: 'aborted'; readonly reason?: unknown }
  | { readonly _tag: 'timeout' };

export interface DiPreEntryDeferralOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

function awaitAbortSignal(signal: AbortSignal): Effect.Effect<void> {
  if (signal.aborted) return Effect.void;
  return Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * Bounded, cancellable Effect-native pre-entry deferral.
 * Waits on an Effect (such as `Effect.tx(...)` with `Effect.txRetry`, `Deferred.await`, or `Latch.await`)
 * before entering an operation, without holding any request lease or replaying entered effects.
 */
export function awaitDiPreEntry(
  wait: Effect.Effect<void>,
  options: DiPreEntryDeferralOptions,
): Effect.Effect<DiPreEntryOutcome> {
  return Effect.gen(function* () {
    if (options.signal?.aborted) {
      return { _tag: 'aborted', reason: options.signal.reason } as const;
    }
    const bounded = wait.pipe(
      Effect.as({ _tag: 'ready' } as const),
      Effect.timeoutOption(Duration.millis(Math.max(0, options.timeoutMs))),
      Effect.map((outcome) => (Option.isSome(outcome) ? outcome.value : ({ _tag: 'timeout' } as const))),
    );
    if (!options.signal) return yield* bounded;
    const aborted = awaitAbortSignal(options.signal).pipe(
      Effect.map(() => ({ _tag: 'aborted', reason: options.signal!.reason }) as const),
    );
    return yield* Effect.raceFirst(bounded, aborted);
  });
}

/**
 * STM-backed snapshot barrier for in-progress publications.
 * Callers snapshot only the tickets currently ahead of them and wait via `Effect.txRetry`
 * without enqueuing themselves behind future publications.
 */
export class DiPreEntryBarrier {
  readonly #active = TxRef.makeUnsafe<ReadonlySet<number>>(new Set());
  #nextTicket = 0;

  /** Register one in-progress publication and return its ticket for `settle`. */
  enter(): number {
    const ticket = ++this.#nextTicket;
    const active = this.#active;
    Effect.runSync(
      Effect.tx(
        TxRef.update(active, (current) => {
          const next = new Set(current);
          next.add(ticket);
          return next;
        }),
      ),
    );
    return ticket;
  }

  /** Mark a previously entered publication ticket settled (idempotent). */
  settle(ticket: number): void {
    const active = this.#active;
    Effect.runSync(
      Effect.tx(
        TxRef.update(active, (current) => {
          if (!current.has(ticket)) return current;
          const next = new Set(current);
          next.delete(ticket);
          return next;
        }),
      ),
    );
  }

  get pending(): boolean {
    const active = this.#active;
    return Effect.runSync(Effect.tx(TxRef.get(active))).size > 0;
  }

  /** Snapshot only the tickets currently active; returns an STM Effect waiting via `Effect.txRetry`. */
  snapshotTx(): Effect.Effect<void, never, Effect.Transaction> {
    const active = this.#active;
    const snapshot = new Set(Effect.runSync(Effect.tx(TxRef.get(active))));
    if (snapshot.size === 0) return Effect.void;
    return Effect.gen(function* () {
      const current = yield* TxRef.get(active);
      for (const ticket of snapshot) {
        if (current.has(ticket)) return yield* Effect.txRetry;
      }
    });
  }
}

function combined(signal: AbortSignal, extra?: AbortSignal) {
  return extra ? AbortSignal.any([signal, extra]) : signal;
}

function combineSignals(signals: readonly AbortSignal[]): AbortSignal {
  if (signals.length === 0) return new AbortController().signal;
  if (signals.length === 1) return signals[0]!;
  return AbortSignal.any([...signals]);
}

class BorrowScope implements RequestBorrowScope {
  readonly #controller = new AbortController();
  readonly #cleanups: Array<() => void> = [];
  readonly signal: AbortSignal;
  #released = false;
  constructor(signal?: AbortSignal) {
    this.signal = combined(this.#controller.signal, signal);
  }
  get active() {
    return !this.#released && !this.signal.aborted;
  }
  abort(reason?: unknown) {
    this.#controller.abort(reason);
  }
  onRelease(cleanup: () => void) {
    if (this.#released) cleanup();
    else this.#cleanups.push(cleanup);
  }
  release() {
    if (this.#released) return;
    this.#released = true;
    const errors: unknown[] = [];
    for (const cleanup of this.#cleanups.reverse()) {
      try {
        cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    this.#cleanups.length = 0;
    if (errors.length) throw new AggregateError(errors, 'Request release failed');
  }
}

/** One gate per physical generation incarnation. Gates in a host share a context carrier. */
export class DiGenerationGate {
  readonly #options: DiGenerationGateOptions;
  readonly #identity: DiGenerationIdentity;
  readonly #identityKey: string;
  readonly #ownerToken: symbol;
  readonly #background = new AbortController();
  readonly #activation = new AbortController();
  readonly #revocation = new AbortController();
  readonly #requests = new Set<{ scope: BorrowScope }>();
  readonly #borrows = new Set<BorrowScope>();
  readonly #leaseState: TxRef.TxRef<DiGateLeaseState>;
  #retirement?: Promise<void>;

  constructor(options: DiGenerationGateOptions) {
    this.#options = options;
    this.#identity =
      options.identity ??
      makeDiGenerationIdentity({
        scopeId: options.scopeId,
        nodeKey: options.nodeKey,
        generationId: options.generationId,
        incarnation: options.incarnation,
      });
    this.#identityKey = diGenerationIdentityKey(this.#identity);
    this.#ownerToken = Symbol(`po-di/gate/${this.#identityKey}`);
    this.#leaseState = TxRef.makeUnsafe<DiGateLeaseState>({
      requests: 0,
      borrows: 0,
      admissionOpen: true,
      revoked: false,
      activationAborted: false,
    });
  }

  get identity(): DiGenerationIdentity {
    return this.#identity;
  }
  get identityKey(): string {
    return this.#identityKey;
  }
  get ownerToken(): symbol {
    return this.#ownerToken;
  }
  get leaseStateRef(): TxRef.TxRef<DiGateLeaseState> {
    return this.#leaseState;
  }
  get classACount() {
    return this.#requests.size;
  }
  get borrowLeaseCount() {
    return this.#borrows.size;
  }
  get backgroundSignal() {
    return this.#background.signal;
  }
  get activationSignal() {
    return this.#activation.signal;
  }
  get revocationSignal() {
    return this.#revocation.signal;
  }
  get open() {
    return !this.backgroundSignal.aborted && !this.revocationSignal.aborted;
  }
  get signal() {
    return this.activationSignal;
  }
  get generationId() {
    return this.#identity.generationId;
  }

  #updateLeaseState(f: (state: DiGateLeaseState) => DiGateLeaseState) {
    Effect.runSync(Effect.tx(TxRef.update(this.#leaseState, f)));
  }

  /**
   * Composable STM admission check and counter increment for DiPublicationOwner and DiReadyLease.
   * Rejects without mutating counters when admission is closed or revoked.
   */
  tryAdmitInTx(
    expectedIdentity?: DiGenerationIdentity,
  ): Effect.Effect<DiReadyLeaseValidation, never, Effect.Transaction> {
    return Effect.gen({ self: this }, function* () {
      if (expectedIdentity && !sameDiGenerationIdentity(expectedIdentity, this.#identity)) {
        return { ok: false, reason: 'superseded', detail: `Gate ${this.#identityKey} superseded` } as const;
      }
      const state = yield* TxRef.get(this.#leaseState);
      if (state.revoked) {
        return { ok: false, reason: 'revoked', detail: `Gate ${this.#identityKey} revoked` } as const;
      }
      if (!state.admissionOpen) {
        return { ok: false, reason: 'reloading', detail: `Gate ${this.#identityKey} is retiring` } as const;
      }
      yield* TxRef.set(this.#leaseState, { ...state, requests: state.requests + 1 });
      return { ok: true } as const;
    });
  }

  /** Composable STM decrement matching tryAdmitInTx. */
  releaseRequestInTx(): Effect.Effect<void, never, Effect.Transaction> {
    return TxRef.update(this.#leaseState, (state) => ({
      ...state,
      requests: state.requests > 0 ? state.requests - 1 : 0,
    }));
  }

  /** Zero-polling STM predicate waiting until active leases drain, revoke, or abort activation. */
  awaitDrainedTx(includeRequests: boolean): Effect.Effect<void, never, Effect.Transaction> {
    return Effect.gen({ self: this }, function* () {
      const state = yield* TxRef.get(this.#leaseState);
      if (
        state.revoked ||
        state.activationAborted ||
        (state.borrows === 0 && (!includeRequests || state.requests === 0))
      ) {
        return;
      }
      return yield* Effect.txRetry;
    });
  }

  /** Effect-native bounded drain compatible with TestClock. Returns whether leases reached zero before timeout. */
  awaitDrainedEffect(
    includeRequests: boolean,
    ms: number,
  ): Effect.Effect<{ readonly drained: boolean; readonly abandoned: number }> {
    return Effect.tx(this.awaitDrainedTx(includeRequests)).pipe(
      Effect.timeoutOption(ms),
      Effect.map((outcome) => {
        if (Option.isNone(outcome)) {
          const abandoned = this.classACount + this.borrowLeaseCount;
          return { drained: false, abandoned };
        }
        const abandoned = includeRequests ? this.classACount + this.borrowLeaseCount : this.borrowLeaseCount;
        return { drained: abandoned === 0, abandoned };
      }),
    );
  }

  /** Register a request lease already committed in STM; returns an idempotent release function. */
  attachCommittedRequest(scope: BorrowScope): () => void {
    const lease = { scope };
    this.#requests.add(lease);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.#requests.delete(lease)) {
        this.#updateLeaseState((state) => ({
          ...state,
          requests: state.requests > 0 ? state.requests - 1 : 0,
        }));
      }
    };
  }

  runInScope<T>(scope: RequestBorrowScope, fn: () => T): T {
    return this.#options.carrier.run({ kind: 'request', scope: scope as BorrowScope }, fn);
  }

  activate<T>(activationId: string, fn: () => T): T {
    if (!this.open) throw new DiReloadingError();
    const { carrier } = this.#options;
    return carrier.run(
      {
        kind: 'activation',
        activationId,
        ownerToken: this.#ownerToken,
        ownerIdentity: this.#identity,
        ownerGenerationId: this.#identity.generationId,
        consumed: false,
      },
      fn,
    );
  }

  /** For streaming transports the host releases on completion, error or cancel. */
  admitRequest(signal?: AbortSignal) {
    const { carrier } = this.#options;
    const context = carrier.current();
    const parent = context?.kind === 'request' ? context.scope : undefined;
    if ((parent && !parent.active) || (!this.open && !this.isPinnedByActiveBorrowLease())) return undefined;
    const scope = parent ?? new BorrowScope(signal);
    const lease = { scope };
    this.#requests.add(lease);
    this.#updateLeaseState((state) => ({ ...state, requests: state.requests + 1 }));
    return {
      signal: parent ? combined(scope.signal, signal) : scope.signal,
      run: <T>(fn: () => T): T => {
        if (!this.#requests.has(lease)) throw new DiReloadingError();
        return carrier.run({ kind: 'request', scope }, fn);
      },
      release: () => {
        if (!this.#requests.delete(lease)) return;
        this.#updateLeaseState((state) => ({
          ...state,
          requests: state.requests > 0 ? state.requests - 1 : 0,
        }));
        if (!parent) scope.release();
      },
    };
  }

  async invoke<T>(
    fn: (signal: AbortSignal, classification: DiInvocationClassification) => T | Promise<T>,
    options: DiInvocationOptions = {},
  ): Promise<T> {
    const { carrier } = this.#options;
    const context = carrier.current();
    let classification = options.classification;
    if (
      context?.kind === 'activation' &&
      context.ownerToken === this.#ownerToken &&
      sameDiGenerationIdentity(context.ownerIdentity, this.#identity) &&
      !context.consumed &&
      (!classification || classification === 'electedHost')
    ) {
      context.consumed = true;
      classification = 'electedHost';
    }
    classification ??= context?.kind === 'background' ? 'background' : 'request';
    if (classification === 'request') {
      const lease = this.admitRequest(options.signal);
      if (!lease) throw new DiReloadingError();
      let result: T;
      try {
        lease.signal.throwIfAborted();
        result = await lease.run(() => fn(lease.signal, 'request'));
      } catch (error) {
        try {
          lease.release();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'Request and release failed');
        }
        throw error;
      }
      lease.release();
      return result;
    }
    if (!this.open) throw new DiReloadingError();
    const background = classification === 'background';
    const signal = combined(background ? this.backgroundSignal : this.activationSignal, options.signal);
    signal.throwIfAborted();
    // Clear the one-shot marker before even the synchronous part of the lifetime.
    return carrier.run(background ? { kind: 'background' } : undefined, () => fn(signal, classification));
  }

  isPinnedByActiveBorrowLease(): boolean {
    const context = this.#options.carrier.current();
    return (
      !this.revocationSignal.aborted &&
      !this.activationSignal.aborted &&
      context?.kind === 'request' &&
      context.scope.active &&
      this.#borrows.has(context.scope)
    );
  }

  /** Repeated mediated accesses pin the provider just once per outer request. */
  admitBorrow(): boolean {
    const context = this.#options.carrier.current();
    if (context?.kind !== 'request') return false;
    const { scope } = context;
    if (!scope.active) return false;
    if (this.#borrows.has(scope)) return this.isPinnedByActiveBorrowLease();
    if (!this.open) return false;
    this.#borrows.add(scope);
    this.#updateLeaseState((state) => ({ ...state, borrows: state.borrows + 1 }));
    scope.onRelease(() => {
      if (this.#borrows.delete(scope)) {
        this.#updateLeaseState((state) => ({
          ...state,
          borrows: state.borrows > 0 ? state.borrows - 1 : 0,
        }));
      }
    });
    return true;
  }

  /** Diagnose why a borrow cannot be admitted without mutating gate state. */
  borrowRejectionReason(): 'no_request' | 'stale_request' | 'reloading' | 'revoked' | undefined {
    const context = this.#options.carrier.current();
    if (context?.kind !== 'request') return 'no_request';
    const { scope } = context;
    if (!scope.active) return 'stale_request';
    if (this.#borrows.has(scope)) {
      return this.isPinnedByActiveBorrowLease() ? undefined : this.revocationSignal.aborted ? 'revoked' : 'reloading';
    }
    if (this.revocationSignal.aborted) return 'revoked';
    if (!this.open) return 'reloading';
    return undefined;
  }

  closeAdmission() {
    if (this.#background.signal.aborted) return;
    this.#background.abort();
    this.#updateLeaseState((state) => ({ ...state, admissionOpen: false }));
  }

  drainBorrows(ms: number, signal?: AbortSignal): Promise<void> {
    return Effect.runPromise(
      awaitDiPreEntry(Effect.tx(this.awaitDrainedTx(false)), {
        timeoutMs: Math.min(ms, this.#options.leaseDrainMs),
        signal,
      }),
    ).then(() => undefined);
  }

  async drain(ms: number) {
    this.closeAdmission();
    await Effect.runPromise(this.awaitDrainedEffect(true, ms));
    const abandoned = this.classACount + this.borrowLeaseCount;
    this.#stop();
    return { drained: abandoned === 0, abandoned };
  }

  retire(): Promise<void> {
    this.closeAdmission();
    return (this.#retirement ??= this.drain(this.#options.leaseDrainMs).then(() => undefined));
  }

  revoke(reason?: unknown) {
    this.#revocation.abort(reason);
    this.#updateLeaseState((state) => ({ ...state, revoked: true, admissionOpen: false }));
    this.closeAdmission();
    this.#stop(reason);
  }

  #stop(reason?: unknown) {
    for (const { scope } of this.#requests) scope.abort(reason);
    for (const scope of this.#borrows) scope.abort(reason);
    this.#activation.abort(reason);
    this.#updateLeaseState((state) => ({ ...state, activationAborted: true }));
  }
}

/**
 * Atomically validate a mandatory readiness closure, placement, environment revision, and optional
 * STM predicate, then pin every unique gate inside the caller's Scope with unconditional release.
 */
export function acquireDiReadyLease(
  request: DiReadyLeaseRequest,
): Effect.Effect<DiReadyLease, DiReadyLeaseError, Scope.Scope> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      if (request.signal?.aborted) {
        return yield* Effect.fail(
          new DiReadyLeaseError({ reason: 'aborted', detail: 'Caller signal aborted before lease acquisition' }),
        );
      }

      const uniqueMembers: DiReadyLeaseMember[] = [];
      const seenByToken = new Map<symbol, DiGenerationIdentity>();
      for (const member of request.closure) {
        const prior = seenByToken.get(member.gate.ownerToken);
        if (prior) {
          if (!sameDiGenerationIdentity(prior, member.identity)) {
            return yield* Effect.fail(
              new DiReadyLeaseError({
                reason: 'superseded',
                detail: `Conflicting identities for gate ${member.gate.identityKey}`,
              }),
            );
          }
          continue;
        }
        seenByToken.set(member.gate.ownerToken, member.identity);
        uniqueMembers.push(member);
      }

      const validation = yield* Effect.tx(
        Effect.gen(function* () {
          if (request.expectedPlacementKey !== undefined && request.placementKey !== request.expectedPlacementKey) {
            return {
              ok: false,
              reason: 'placement_changed',
              detail: `Expected placement ${request.expectedPlacementKey}, got ${String(request.placementKey)}`,
            } as const;
          }
          if (
            request.expectedEnvironmentRevision !== undefined &&
            request.environmentRevision !== request.expectedEnvironmentRevision
          ) {
            return {
              ok: false,
              reason: 'environment_changed',
              detail: `Expected environment revision ${String(request.expectedEnvironmentRevision)}, got ${String(request.environmentRevision)}`,
            } as const;
          }
          if (request.validateTx) {
            const check = yield* request.validateTx;
            if (!check.ok) return check;
          }
          const pinned: DiGenerationGate[] = [];
          for (const member of uniqueMembers) {
            const admitted = yield* member.gate.tryAdmitInTx(member.identity);
            if (!admitted.ok) {
              for (const gate of pinned) yield* gate.releaseRequestInTx();
              return admitted;
            }
            pinned.push(member.gate);
          }
          return { ok: true } as const;
        }),
      );

      if (!validation.ok) {
        return yield* Effect.fail(
          new DiReadyLeaseError({
            reason: validation.reason,
            ...(validation.detail !== undefined ? { detail: validation.detail } : {}),
          }),
        );
      }

      const signals: AbortSignal[] = [];
      if (request.signal) signals.push(request.signal);
      for (const member of uniqueMembers) {
        signals.push(member.gate.activationSignal);
      }
      const borrowScope = new BorrowScope(signals.length ? combineSignals(signals) : undefined);
      const detachers = uniqueMembers.map((member) => member.gate.attachCommittedRequest(borrowScope));
      const identities = Object.freeze(uniqueMembers.map((m) => m.identity));
      const identityKeys = Object.freeze(identities.map(diGenerationIdentityKey));
      const primaryGate = uniqueMembers[0]?.gate;
      let released = false;

      const releaseAll = () => {
        if (released) return;
        released = true;
        const errors: unknown[] = [];
        for (let i = detachers.length - 1; i >= 0; i--) {
          try {
            detachers[i]!();
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          borrowScope.release();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'DiReadyLease release failed');
      };

      yield* Effect.addFinalizer(() => Effect.sync(releaseAll));

      const lease: DiReadyLease = {
        scopeId: request.scopeId,
        nodeKey: request.nodeKey,
        placementKey: request.placementKey,
        environmentRevision: request.environmentRevision,
        identities,
        identityKeys,
        signal: borrowScope.signal,
        get active() {
          return !released && borrowScope.active;
        },
        isCurrent() {
          return (
            !released &&
            borrowScope.active &&
            uniqueMembers.every(
              (m) =>
                sameDiGenerationIdentity(m.gate.identity, m.identity) &&
                !m.gate.revocationSignal.aborted &&
                !m.gate.activationSignal.aborted,
            )
          );
        },
        run<T>(fn: () => T): T {
          if (released || !borrowScope.active) {
            throw new DiReadyLeaseError({ reason: 'disposed', detail: 'Execution lease is no longer active' });
          }
          if (!primaryGate) return fn();
          return primaryGate.runInScope(borrowScope, fn);
        },
      };

      return lease;
    }),
  );
}
