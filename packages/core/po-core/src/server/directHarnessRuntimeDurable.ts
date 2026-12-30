/**
 * Durable lane state the plan keeps across restart (P4): terminating calls, nextTurn messages and
 * internal deliveries. Each list restores once on open and writes every later change through one
 * serialized writer, so a crash loses at most the in-flight write, never an older state.
 */
import type { EntryMetadata } from '@agimon-ai/po-agent';
import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';

import { InternalDeliveriesDoc, NextTurnDoc, TerminatingCallsDoc } from '../services/durableQueue/docs';
import { PersistedIdSet, serializedWriter } from '../services/durableQueue/terminatingCalls';
import type { AgentMessage } from '../types/server/directHarnessRuntime';
import { PO_ENTRY_KIND, asHarnessError, json, type InternalDeliveryRecord } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

type DurableDoc = typeof TerminatingCallsDoc | typeof NextTurnDoc | typeof InternalDeliveriesDoc;

const parse = <T>(json: string | undefined, fallback: T): T => {
  if (json === undefined) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    // A corrupt doc restores empty instead of failing the session open; the next write replaces it.
    return fallback;
  }
};

function writer<TContext extends object | undefined, T>(
  scope: LaneRuntimeScope<TContext>,
  doc: DurableDoc,
  patch: (record: Record<string, unknown>, value: T) => Record<string, unknown>,
): (value: T) => void {
  const harness = scope.harness;
  return serializedWriter<T>(
    (value) =>
      harness.commit(async (tx) => {
        const target = await tx.doc(doc);
        target.json = JSON.stringify(patch(parse<Record<string, unknown>>(target.json, {}), value));
      }, scope.context),
    (error) => scope.emit({ type: 'handler_error', error: String(error) }),
  );
}

/** Restore the main lane's durable lists and bind their write-through. Child lanes stay in memory. */
export async function bindDurableLaneState<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Promise<void> {
  const [terminating, nextTurn, internal] = await Promise.all([
    scope.harness.snapshot(TerminatingCallsDoc, scope.context),
    scope.harness.snapshot(NextTurnDoc, scope.context),
    scope.harness.snapshot(InternalDeliveriesDoc, scope.context),
  ]);
  if (scope.terminatingCalls instanceof PersistedIdSet)
    scope.terminatingCalls.bind(
      parse<{ runtime?: string[] }>(terminating?.json, {}).runtime ?? [],
      writer<TContext, readonly string[]>(scope, TerminatingCallsDoc, (record, ids) => ({
        ...record,
        runtime: [...ids],
      })),
    );
  // `metadata` runs parallel to `messages`; documents written before it existed have none.
  const restored = parse<{ messages?: AgentMessage[]; metadata?: (EntryMetadata | null)[] }>(nextTurn?.json, {});
  const staged = restored.messages ?? [];
  staged.forEach((message, index) => {
    const metadata = restored.metadata?.[index];
    if (metadata) scope.nextTurnMetadata.set(message, metadata);
  });
  scope.nextTurnMessages.unshift(...staged);
  const saveNextTurn = writer<TContext, AgentMessage[]>(scope, NextTurnDoc, (_record, messages) => {
    const metadata = messages.map((message) => scope.nextTurnMetadata.get(message) ?? null);
    return metadata.some((item) => item !== null) ? { messages, metadata } : { messages };
  });
  scope.persistNextTurn = () => saveNextTurn([...scope.nextTurnMessages]);
  const items = parse<{ items?: Record<string, InternalDeliveryRecord> }>(internal?.json, {}).items ?? {};
  for (const [requestId, item] of Object.entries(items))
    if (!scope.internalDeliveries.has(requestId)) scope.internalDeliveries.set(requestId, item);
  const saveInternal = writer<TContext, Record<string, InternalDeliveryRecord>>(
    scope,
    InternalDeliveriesDoc,
    (_record, next) => ({ items: next }),
  );
  scope.persistInternal = () => saveInternal(Object.fromEntries(scope.internalDeliveries));
}

/** Restore the host copy of terminating calls and hand its write-through to the host (plan P4). */
export async function bindHostTerminatingCalls<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  bind: (restored: readonly string[], save: (ids: readonly string[]) => void) => void,
): Promise<void> {
  const stored = await scope.harness.snapshot(TerminatingCallsDoc, scope.context);
  bind(
    parse<{ host?: string[] }>(stored?.json, {}).host ?? [],
    writer<TContext, readonly string[]>(scope, TerminatingCallsDoc, (record, ids) => ({ ...record, host: [...ids] })),
  );
}

/** Write staged nextTurn messages into the transcript before the next ordinary prompt. */
export const createFlushNextTurn =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    const staged = scope.nextTurnMessages.splice(0);
    for (let index = 0; index < staged.length; index++) {
      const message = staged[index]!;
      const metadata = scope.nextTurnMetadata.get(message);
      try {
        await scope.writable(() =>
          scope.conversation.submit(
            {
              type: 'write',
              requestId: crypto.randomUUID(),
              entry: {
                kind: PO_ENTRY_KIND,
                data: json({ type: 'message', message }),
                model: convertToLlm([message]),
                ...(metadata === undefined ? {} : { metadata }),
              },
            },
            scope.context,
          ),
        );
      } catch (error) {
        scope.nextTurnMessages.unshift(...staged.slice(index));
        scope.persistNextTurn?.();
        throw asHarnessError(error);
      }
    }
    // Cleared only after every staged message is in the transcript, so a crash replays rather than drops.
    for (const message of staged) scope.nextTurnMetadata.delete(message);
    if (staged.length > 0) scope.persistNextTurn?.();
  };
