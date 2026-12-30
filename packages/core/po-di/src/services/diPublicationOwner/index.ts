import { Effect, TxRef } from 'effect';

import { acquireDiReadyLease, type DiGenerationGate } from '../diGenerationGate';
import { DiReadiness, DiReadinessCell } from '../diReadiness';
import type { PublicationFence, PublicationSlot } from './type';

/** Only host-owned immutable values enter these transactions. Prepare all participant data first. */
export class DiPublicationOwner {
  readonly #revision = Effect.runSync(TxRef.make(0));
  readonly #members = new WeakMap<
    DiGenerationGate,
    { key: string; cell: DiReadinessCell; providers: readonly DiGenerationGate[] }
  >();
  // The readiness pointer is the publication pointer. Metadata is prepared outside STM and
  // cannot become visible before the corresponding cell, or outlive its withdrawal.
  readonly #metadata = new WeakMap<DiReadinessCell, unknown>();
  readonly readiness = new DiReadiness<string>();

  get revision(): number {
    return Effect.runSync(Effect.tx(TxRef.get(this.#revision)));
  }

  createSlot(value: unknown): PublicationSlot {
    return { state: Effect.runSync(TxRef.make({ value, revision: 0 })) };
  }

  snapshot(slot: PublicationSlot) {
    // Value and revision share one immutable committed pointer. The CAS rechecks both inside STM.
    return slot.state.value;
  }

  commit(
    fences: readonly PublicationFence[],
    writes: readonly (PublicationFence & { next: unknown })[],
    publish: Effect.Effect<void> = Effect.void,
  ): boolean {
    const revision = this.#revision;
    return Effect.runSync(
      Effect.tx(
        Effect.gen(function* () {
          for (const fence of fences) {
            const current = yield* TxRef.get(fence.slot.state);
            if (current.revision !== fence.revision || !Object.is(current.value, fence.expected)) return false;
          }
          for (const write of writes) {
            yield* TxRef.set(write.slot.state, { value: write.next, revision: write.revision + 1 });
          }
          yield* publish;
          yield* TxRef.update(revision, (n) => n + 1);
          return true;
        }),
      ),
    );
  }

  metadata(scopeId: string, nodeKey: string): unknown {
    const cell = this.readiness.committedCell(JSON.stringify([scopeId, nodeKey]));
    return cell && this.#metadata.get(cell);
  }

  /** The cell itself fences late withdrawals, including repeated numeric generation IDs. */
  stage(gate: DiGenerationGate, providers: readonly DiGenerationGate[] = [], metadata?: unknown) {
    const { scopeId, nodeKey, generationId } = gate.identity;
    const key = JSON.stringify([scopeId, nodeKey]);
    const readiness = this.readiness;
    const cell = new DiReadinessCell(generationId);
    if (metadata !== undefined) this.#metadata.set(cell, metadata);
    this.#members.set(gate, { key, cell, providers });
    const members = new Set([gate]);
    for (const member of members) {
      for (const dependency of this.#members.get(member)?.providers ?? []) members.add(dependency);
    }
    const required = [...members].flatMap((member) => this.#members.get(member) ?? []);
    const publish = Effect.gen(function* () {
      yield* cell.markReadyTx();
      yield* readiness.bindTx(key, cell);
    });
    const withdraw = (mode: 'withdraw' | 'dispose' = 'withdraw') =>
      this.commit(
        [],
        [],
        Effect.gen(function* () {
          const entry = yield* readiness.readEntryTx(key);
          if (entry.kind !== 'bound' || entry.cell !== cell) return;
          // Live scopes need an explicit withdrawal. A disposed scope has no future readers.
          if (mode === 'dispose') yield* readiness.clearKeyTx(key);
          else yield* readiness.withdrawTx(key, undefined, generationId);
        }),
      );
    const validateTx = Effect.gen(function* () {
      for (const requirement of required) {
        const entry = yield* readiness.readEntryTx(requirement.key);
        if (
          entry.kind !== 'bound' ||
          entry.cell !== requirement.cell ||
          !(yield* readiness.isKeySatisfiedTx(requirement.key))
        ) {
          return { ok: false, reason: 'superseded' } as const;
        }
      }
      return { ok: true } as const;
    });
    const closure = [...members].map((member) => ({ gate: member, identity: member.identity }));
    const lease = (signal?: AbortSignal) => acquireDiReadyLease({ scopeId, nodeKey, closure, signal, validateTx });
    return { publish, withdraw, lease, current: () => Effect.runSync(Effect.tx(validateTx)).ok };
  }
}
