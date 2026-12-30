/**
 * Input admission: one entry point for every human, agent and tool input. Deduplicates by
 * requestId (I3), returns typed refusal reasons, and answers receipt lookups for retries of
 * uncertain deliveries.
 */
import { Context, Deferred, Effect, Option } from 'effect';

import { AdmissionError, AdmissionReason } from '../../dataTypes/inputAdmissionErrors';
export type AdmissionDelivery = 'prompt' | 'steer' | 'followUp' | 'nextTurn';

export interface AdmissionInput {
  readonly requestId: string;
  readonly delivery: AdmissionDelivery;
  /** Automatic inputs are held while stopped, paused or switch gated (I4). */
  readonly origin: 'person' | 'auto';
  readonly expectedRunId?: string;
}

export interface AdmissionReceipt {
  readonly requestId: string;
  readonly state: 'placed' | 'queued' | 'held' | 'done' | 'unanswered';
  readonly heldAtAdmission?: 'stopped' | 'paused' | 'switch_pending';
}

/** Durable storage behind admission; the host binds it to po-agent submissions and po.queue.held. */
export interface AdmissionPorts {
  admit(input: AdmissionInput): Promise<AdmissionReceipt>;
  lookup(requestId: string): Promise<AdmissionReceipt | undefined>;
}

export interface InputAdmissionShape {
  admit(input: AdmissionInput): Effect.Effect<AdmissionReceipt, AdmissionError>;
  lookup(requestId: string): Effect.Effect<Option.Option<AdmissionReceipt>, AdmissionError>;
}

export class InputAdmission extends Context.Service<InputAdmission, InputAdmissionShape>()(
  '@agimon-ai/po-core/InputAdmission',
) {}

const RECENT_CAP = 256;

const toAdmissionError = (requestId: string) => (cause: unknown) => {
  if (cause instanceof AdmissionError) return cause;
  const reason = (cause as { reason?: unknown } | undefined)?.reason;
  const known = typeof reason === 'string' && (AdmissionReason.literals as readonly string[]).includes(reason);
  return new AdmissionError({
    reason: known ? (reason as AdmissionReason) : 'Uncertain',
    requestId,
    message: cause instanceof Error ? cause.message : String(cause),
  });
};

/** Build admission over durable ports. Concurrent admits of one requestId share one durable write. */
export function makeInputAdmission(ports: AdmissionPorts): Effect.Effect<InputAdmissionShape> {
  return Effect.sync(() => {
    // JS runs this check-and-insert synchronously, so one requestId always maps to one durable write.
    const inflight = new Map<string, Deferred.Deferred<AdmissionReceipt, AdmissionError>>();
    const recent = new Map<string, AdmissionReceipt>();
    const remember = (receipt: AdmissionReceipt): void => {
      recent.delete(receipt.requestId);
      recent.set(receipt.requestId, receipt);
      if (recent.size > RECENT_CAP) {
        const oldest = recent.keys().next();
        if (!oldest.done) recent.delete(oldest.value);
      }
    };

    const write = (
      input: AdmissionInput,
      deferred: Deferred.Deferred<AdmissionReceipt, AdmissionError>,
    ): Effect.Effect<void> =>
      Effect.tryPromise({ try: () => ports.admit(input), catch: toAdmissionError(input.requestId) }).pipe(
        Effect.tap((receipt) => Effect.sync(() => remember(receipt))),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(deferred, exit)),
        Effect.ensuring(Effect.sync(() => inflight.delete(input.requestId))),
        Effect.asVoid,
      );

    const admit = (input: AdmissionInput): Effect.Effect<AdmissionReceipt, AdmissionError> =>
      Effect.suspend(() => {
        const cached = recent.get(input.requestId);
        if (cached) return Effect.succeed(cached);
        const existing = inflight.get(input.requestId);
        if (existing) return Deferred.await(existing);
        const deferred = Deferred.makeUnsafe<AdmissionReceipt, AdmissionError>();
        inflight.set(input.requestId, deferred);
        return Effect.andThen(write(input, deferred), Deferred.await(deferred));
      }).pipe(Effect.withSpan('InputAdmission.admit'));

    const lookup = (requestId: string): Effect.Effect<Option.Option<AdmissionReceipt>, AdmissionError> =>
      Effect.suspend(() => {
        const cached = recent.get(requestId);
        if (cached) return Effect.succeed(Option.some(cached));
        return Effect.tryPromise({ try: () => ports.lookup(requestId), catch: toAdmissionError(requestId) }).pipe(
          Effect.map(Option.fromNullishOr),
        );
      }).pipe(Effect.withSpan('InputAdmission.lookup'));

    return InputAdmission.of({ admit, lookup });
  });
}
