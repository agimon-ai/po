import { Effect } from 'effect';
import { Clock } from 'effect/Clock';

import { SwitchFailure } from '../../dataTypes/sessionSwitchErrors';
import { switchDecision } from '../../schemas/switchMachine';
import { execution, commit } from './execution';
import { attempt, type SwitchRoutingPolicy, instructions, sourceKey, SwitchQuietMs, SwitchCollectCapMs } from './ops';
import { selectionOwner, type Active, type SwitchPorts, type SwitchReceipt } from './type';

export function worker(
  self: Active,
  ports: SwitchPorts,
  fingerprint: string,
  retained: SwitchReceipt | undefined,
  withGate: <T>(fn: () => Promise<T>) => Promise<T>,
  record: () => Promise<void>,
  { contextKey }: SwitchRoutingPolicy,
) {
  const { receipt, pending, controller, reservation } = self;
  const signals = pending.members.flatMap((item) => (item.signal ? [item.signal] : []));
  const signal = AbortSignal.any([controller.signal, ...signals]);
  const approved = pending.members.find((item) => item.approvedPlan)?.approvedPlan;
  const phaseSignal = () => AbortSignal.any([signal, self.attempt.signal]);
  const verify = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const steps = execution(self.base, receipt.to, pending.members);
    const target = { ...self.base, ...self.target };
    await ports.validateTarget?.(receipt.from, receipt.to, signal);
    for (const { item, target: selected } of steps) {
      signal.throwIfAborted();
      await item.validate(target, signal);
      signal.throwIfAborted();
      if (Object.keys(selected).length) await item[selectionOwner]?.resolve(target);
    }
    if (sourceKey(await ports.source(signal)) !== fingerprint) throw new Error('Stale switch source.');
    signal.throwIfAborted();
    return steps;
  };
  return Effect.gen(function* () {
    const at = yield* Clock.use((clock) => clock.currentTimeMillis);
    self.quietMs = ports.quietMs ?? (yield* SwitchQuietMs);
    self.quietUntil = approved || signals.length ? at : at + self.quietMs;
    self.collectCapMs = ports.collectCapMs ?? (yield* SwitchCollectCapMs);
    self.capUntil = at + self.collectCapMs;
    yield* attempt(() => reservation.waitForIdle(phaseSignal())).pipe(
      Effect.catch((error) => (self.collapsed ? Effect.void : Effect.fail(error))),
    );
    const checkpoint = retained?.branch === receipt.branch ? retained.checkpoint : undefined;
    for (;;) {
      while (!self.collapsed) {
        const until = Math.min(self.quietUntil, self.capUntil);
        const now = yield* Clock.use((clock) => clock.currentTimeMillis);
        if (now >= until) break;
        yield* Effect.raceFirst(Effect.sleep(until - now), self.wake.await);
        self.wake.closeUnsafe();
      }
      if (self.collapsed) return;
      const phase = switchDecision(self.stage, 'compact');
      if (phase === 'stale')
        return yield* Effect.fail(new SwitchFailure({ cause: new Error('Expired switch attempt.') }));
      self.stage = phase;
      delete receipt.compactionFailed;
      delete receipt.canSkipCompaction;
      self.attempt = new AbortController();
      const local = phaseSignal();
      const { from, to } = receipt;
      const key = contextKey(to);
      const relevant = key !== undefined;
      const decision = yield* Effect.exit(
        attempt(async () => {
          await verify(local);
          if (self.withoutCompaction) return 'skip';
          const route = switchDecision(phase, {
            type: 'summary',
            relevant,
            matching: !!(relevant && checkpoint && retained && contextKey(retained.to) === key),
          });
          if (route === 'skip') return 'skip';
          if (route === 'check' && checkpoint && (await ports.checkpointCurrent(checkpoint, local))) return 'reuse';
          return !ports.shouldCompact || (await ports.shouldCompact(local, from, to)) ? 'compact' : 'skip';
        }),
      );
      if (self.attempt.signal.aborted) continue;
      if (decision._tag === 'Failure') return yield* Effect.failCause(decision.cause);
      if (decision.value === 'reuse') receipt.checkpoint = checkpoint;
      else if (decision.value === 'compact') {
        const summaryAttempt = crypto.randomUUID();
        const started = yield* attempt(() =>
          withGate(async () => {
            if (local.aborted) return false;
            receipt.phase = phase;
            receipt.summaryAttempt = summaryAttempt;
            await record();
            return true;
          }),
        );
        if (!started) continue;
        let open = true;
        let invoked = false;
        const result = yield* Effect.exit(
          attempt(async () => {
            await ports.validateTarget?.(from, to, local);
            local.throwIfAborted();
            const text = instructions(receipt, approved);
            invoked = true;
            return ports.compact(
              pending.id,
              text,
              local,
              () => {
                // Called synchronously at transaction placement. Later picks queue even
                // while the summary is still flushing and the receipt says compacting.
                if (!open || local.aborted) return false;
                self.sealed = true;
                return true;
              },
              summaryAttempt,
            );
          }),
        );
        open = false;
        if (self.attempt.signal.aborted) continue;
        if (result._tag === 'Failure') {
          if (invoked && !local.aborted) {
            receipt.compactionFailed = true;
            if (!self.sealed && !approved && ports.interactive && ports.canSkipCompaction) {
              const eligible = yield* Effect.exit(
                attempt(async () => {
                  await verify(local);
                  return ports.canSkipCompaction!(local, from, to);
                }),
              );
              if (self.attempt.signal.aborted) continue;
              receipt.canSkipCompaction = eligible._tag === 'Success' && eligible.value && !local.aborted;
            }
          }
          return yield* Effect.failCause(result.cause);
        }
        receipt.checkpoint = result.value;
      }
      const fit = yield* Effect.exit(
        attempt(async () => {
          local.throwIfAborted();
          if (relevant) await ports.verifyFit?.(local, from, to);
        }),
      );
      if (self.attempt.signal.aborted) continue;
      if (fit._tag === 'Failure') return yield* Effect.failCause(fit.cause);
      // A sampler-only join keeps the context decision, but must validate its
      // final values and replace the corresponding owner writes before apply.
      while (!self.attempt.signal.aborted) {
        const version = self.version;
        const verified = yield* Effect.exit(attempt(() => verify(local)));
        if (version !== self.version) continue;
        if (verified._tag === 'Failure') return yield* Effect.failCause(verified.cause);
        const steps = verified.value;
        const ready = yield* attempt(() =>
          withGate(async () => {
            if (version !== self.version) return false;
            const next = switchDecision(self.stage, 'apply');
            if (next === 'stale') throw new Error('Expired settings switch.');
            self.stage = receipt.phase = next;
            await record();
            return true;
          }),
        );
        if (!ready) continue;
        yield* attempt(() => {
          signal.throwIfAborted();
          self.committing = true;
          // Keep the lease until even an uncancellable write has definitely settled.
          let owned = true;
          const fence = { id: pending.id, epoch: receipt.seq!, current: () => owned && !signal.aborted };
          self.mutation = ports
            .applying(pending.id, async () => {
              await ports.validateTarget?.(receipt.from, receipt.to, signal);
              signal.throwIfAborted();
              if (self.withoutCompaction && !(await ports.canSkipCompaction?.(signal, receipt.from, receipt.to)))
                throw new Error('Switch requires compaction.');
              signal.throwIfAborted();
              return commit(ports, signal, receipt.from, receipt.to, steps, fence);
            })
            .finally(() => {
              owned = false;
            });
          return self.mutation;
        });
        return;
      }
    }
  });
}
