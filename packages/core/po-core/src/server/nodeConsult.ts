import { poForbidden, PoProtocolError } from '@agimon-ai/po-contract';
import { Effect } from 'effect';

import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import { MAX_DELIVERY_RETENTION_MS } from '../services/durableQueue';
import { runWithHostTelemetry } from '../services/hostTelemetry';
import { sha256 } from '../services/runtimeIdentity';
import type { SessionCollaborationHandlers } from './headlessCollaboration';
import { sessionParticipation } from './sessionParticipation';

type Methods = NonNullable<SessionCollaborationHandlers['consult']>;
type Input = Parameters<Methods['consultProfileOnce']>[0];
type Receipt = Awaited<ReturnType<Methods['consultProfileOnce']>>;
type RecordEntry = Receipt &
  Pick<Input, 'clientRequestId' | 'payloadDigest' | 'expiresAt' | 'targetProfileId' | 'targetProfileVersion'> & {
    actorId: string;
  };
type Turn = { lane: 'assistant'; id: string; text: string };
/** Trusted Node capability only. One journal per exclusive session lease. No harness or memory handles. */
export interface NodeConsultProvider {
  read(sessionId: string, operationId: string): Promise<RecordEntry | undefined>;
  /** Atomic status CAS and (only on completion) tagged assistant-lane publication, never profile extraction. Check current inside the commit. */
  commit(
    sessionId: string,
    previous: Receipt['status'] | undefined,
    next: RecordEntry,
    current: () => boolean,
    answer?: string,
  ): Promise<void>;
  /** Must verify a distinct target, pinned version and live actor grant. */
  resolve(
    sessionId: string,
    actorId: string,
    profileId: string,
    version: string,
  ): Promise<
    | {
        profileId: string;
        version: string;
        name: string;
        current(): boolean;
        run(input: {
          message: string;
          turns: readonly Turn[];
          tools: readonly never[];
          memory: false;
          signal: AbortSignal;
        }): Promise<string>;
      }
    | undefined
  >;
  assistantTurns(sessionId: string, ids: readonly string[]): Promise<readonly Turn[]>;
}
export function consultPayloadDigest(sessionId: string, args: Input) {
  return sha256(
    JSON.stringify([
      sessionId,
      args.clientRequestId,
      args.expiresAt,
      args.audienceRevision,
      args.participationRevision,
      'consult',
      args.targetProfileId,
      args.targetProfileVersion,
      args.message,
      args.assistantTurnIds,
    ]),
  );
}
const conflict = () => new PoProtocolError({ code: 'conflict', message: 'Consult unavailable or changed.' });
const receipt = ({ operationId, status }: Receipt): Receipt => ({ operationId, status });
const lanes = new WeakMap<object, { tail: Promise<void>; active?: { id: string; abort: AbortController } }>();
export function nodeConsult(
  runtime: object,
  provider: NodeConsultProvider,
  route: { current(write: boolean): boolean; owner(): Promise<boolean>; node(): Promise<boolean> },
): Methods | undefined {
  const binding = sessionParticipation(runtime);
  if (!binding) return;
  const { sessionId, stores, controller } = binding;
  const lane: NonNullable<ReturnType<typeof lanes.get>> = lanes.get(binding) ?? { tail: Promise.resolve() };
  lanes.set(binding, lane);
  function serial<T>(work: () => Promise<T>) {
    const result = lane.tail.then(work);
    lane.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const access = async ({ principal, signal }: Parameters<Methods['consultProfileOnce']>[1], write: boolean) => {
    const actor = principal.humanActor;
    const actorId = actor.kind === 'host' ? 'host:owner' : JSON.stringify([actor.issuer, actor.subject]);
    const current = () => !signal?.aborted && route.current(write) && sessionParticipation(runtime) === binding;
    if (principal.sessionId !== sessionId || !current() || !(await route.node()))
      throw poForbidden('Node consult unavailable.');
    if (write) await binding.assertWritable();
    if (!current()) throw poForbidden('Access changed.');
    return { actorId, current };
  };
  const id = (actorId: string, key: string) => sha256(JSON.stringify([sessionId, actorId, key]));
  // A stale in-flight receipt belongs to a previous writer. Never replay it or write on lookup.
  const recover = (record: RecordEntry): Receipt =>
    (record.status === 'queued' || record.status === 'running') && lane.active?.id !== record.operationId
      ? { operationId: record.operationId, status: 'interrupted' }
      : receipt(record);
  return {
    lookupConsultReceipt: (args, call) =>
      serial(async () => {
        const { actorId, current } = await access(call, false);
        const record = await provider.read(sessionId, id(actorId, args.clientRequestId));
        if (!current() || (record && record.actorId !== actorId)) throw poForbidden('Access changed.');
        if (args.expiresAt <= Date.now() || (record && record.expiresAt !== args.expiresAt))
          return { status: 'expired' as const };
        if (!record) return { status: 'not_seen' as const };
        return recover(record);
      }),
    cancelConsult: ({ operationId }, call) =>
      serial(async () => {
        const { actorId, current } = await access(call, true);
        const record = await provider.read(sessionId, operationId);
        if (!record || (record.actorId !== actorId && !(await route.owner())) || !current())
          throw poForbidden('Consult unavailable.');
        if (lane.active?.id !== operationId || (record.status !== 'queued' && record.status !== 'running'))
          return recover(record);
        const next = { ...record, status: 'cancelled' as const };
        await provider.commit(sessionId, record.status, next, current);
        if (lane.active?.id === operationId) lane.active.abort.abort();
        return receipt(next);
      }),
    consultProfileOnce: (args, call) =>
      serial(async () => {
        const { actorId, current } = await access(call, true);
        const operationId = id(actorId, args.clientRequestId);
        const now = Date.now();
        if (
          !Number.isSafeInteger(args.expiresAt) ||
          args.expiresAt <= now ||
          args.expiresAt > now + MAX_DELIVERY_RETENTION_MS ||
          args.message.length > 16384 ||
          args.assistantTurnIds.length > 20 ||
          args.payloadDigest !== consultPayloadDigest(sessionId, args)
        )
          throw conflict();
        const existing = await provider.read(sessionId, operationId);
        if (existing) {
          if (existing.actorId !== actorId || existing.payloadDigest !== args.payloadDigest || !current())
            throw conflict();
          return recover(existing);
        }
        if (lane.active) throw conflict();
        const abort = new AbortController();
        const enabled = () =>
          route.current(true) &&
          sessionParticipation(runtime) === binding &&
          controller.isEnabled() &&
          !abort.signal.aborted &&
          Date.now() < args.expiresAt;
        const validate = async () => {
          if (!(await route.node())) throw conflict();
          await binding.assertWritable();
          const doc = await runPoBoundaryPromise(
            stores.participation.read({ sessionId, actorId, accessEpoch: args.audienceRevision, current: enabled }),
          );
          if (!enabled() || doc.state !== 'on' || doc.revision !== args.participationRevision) throw conflict();
        };
        await validate();
        const target = await provider.resolve(sessionId, actorId, args.targetProfileId, args.targetProfileVersion);
        if (
          !target ||
          target.profileId !== args.targetProfileId ||
          target.version !== args.targetProfileVersion ||
          !target.current()
        )
          throw poForbidden('Consult target unavailable.');
        const selected = await provider.assistantTurns(sessionId, args.assistantTurnIds);
        if (
          selected.length !== args.assistantTurnIds.length ||
          selected.some((turn, i) => turn.lane !== 'assistant' || turn.id !== args.assistantTurnIds[i]) ||
          selected.reduce((sum, t) => sum + t.text.length, 0) > 32768
        )
          throw conflict();
        const turns = selected.map(({ id, text }) => ({ id, text, lane: 'assistant' as const }));
        const valid = () => enabled() && target.current();
        const record: RecordEntry = {
          operationId,
          actorId,
          status: 'queued',
          payloadDigest: args.payloadDigest,
          expiresAt: args.expiresAt,
          clientRequestId: args.clientRequestId,
          targetProfileId: target.profileId,
          targetProfileVersion: target.version,
        };
        await validate();
        await provider.commit(sessionId, undefined, record, () => current() && valid());
        lane.active = { id: operationId, abort };
        const timeout = setTimeout(() => abort.abort(), Math.min(120_000, args.expiresAt - Date.now()));
        const unsubscribe = controller.onChange(() => {
          if (!controller.isEnabled()) abort.abort();
        });
        const execute = async () => {
          await serial(async () => {
            await validate();
            await provider.commit(sessionId, 'queued', { ...record, status: 'running' }, valid);
          });
          if (!valid()) throw conflict();
          const interrupted = Effect.callback<never, ReturnType<typeof poBoundaryFailure>>((resume) => {
            if (abort.signal.aborted) {
              resume(Effect.fail(poBoundaryFailure(conflict())));
              return;
            }
            const onAbort = () => resume(Effect.fail(poBoundaryFailure(conflict())));
            abort.signal.addEventListener('abort', onAbort, { once: true });
            return Effect.sync(() => abort.signal.removeEventListener('abort', onAbort));
          });
          const answer = await runPoBoundaryPromise(
            Effect.raceFirst(
              interrupted,
              Effect.tryPromise({
                try: () =>
                  target.run({
                    message: args.message,
                    turns,
                    tools: [],
                    memory: false,
                    signal: abort.signal,
                  }),
                catch: poBoundaryFailure,
              }),
            ),
          );
          if (!answer.trim() || answer.length > 65536) throw conflict();
          await serial(async () => {
            await validate();
            await provider.commit(
              sessionId,
              'running',
              { ...record, status: 'completed' },
              valid,
              '[Consult: ' + target.name + ' · ' + record.targetProfileVersion + '] ' + answer,
            );
          });
        };
        void execute()
          .catch(() =>
            serial(async () => {
              await binding.assertWritable();
              const stored = await provider.read(sessionId, operationId);
              if (stored && (stored.status === 'running' || stored.status === 'queued'))
                await provider.commit(
                  sessionId,
                  stored.status,
                  { ...record, status: valid() ? 'failed' : 'interrupted' },
                  () => sessionParticipation(runtime) === binding,
                );
            }),
          )
          .finally(() => {
            clearTimeout(timeout);
            unsubscribe();
            delete lane.active;
          })
          .catch((error: unknown) => {
            // A lost acknowledgement is reconciled from the durable receipt on lookup, never replayed.
            return runWithHostTelemetry(
              binding.telemetry,
              Effect.logWarning(`Node consult ${operationId} settlement failed.`, error),
            );
          });
        return receipt(record);
      }),
  };
}
