import type { PoPosition } from '@agimon-ai/po-core/hubChannel';

import { PositionAssignmentError, PositionChartError, PositionRevisionError } from '../../dataTypes/positionErrors';
import { createPositionInbox } from '../positionInbox';
import { positionChartFault, walkPositions } from '../positions';
import type { PositionChart } from '../positions/type';
import { createPositionStore, previewPositions } from '../positionStore';
import type { PositionChange, PositionSnapshot } from '../positionStore/type';
import type { PositionService, PositionServiceOptions } from './type';

/** Host positions: one saved chart, one ordered queue of writes, and trust rechecked on every call. */
export async function createPositionService(options: PositionServiceOptions): Promise<PositionService> {
  const chartOf = (positions: readonly PoPosition[]): PositionChart => ({
    positions,
    workspaces: options.workspaces(),
    sessionState: (sessionId) => options.session(sessionId)?.state,
  });
  const store = createPositionStore({
    connection: options.connection,
    trusted: (sessionId) => options.session(sessionId)?.trusted === true,
    fault: (positions) => positionChartFault(chartOf(positions)),
    ...(options.now ? { now: options.now } : {}),
  });
  const listeners = new Set<() => void>();
  let current = await store.read();
  // Sessions whose trust ended while the write that closes their tenure still waits in the queue.
  const revoked = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();

  const publish = (next: PositionSnapshot) => {
    const changed = next.revision !== current.revision;
    current = next;
    if (!changed) return next;
    inbox.refresh();
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        options.onError(error);
      }
    }
    return next;
  };
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };
  const positionOf = (sessionId: string) =>
    current.positions.find((position) => position.holderSessionId === sessionId);

  const trustChanged = (sessionId: string, trusted: boolean) => {
    if (!trusted) revoked.set(sessionId, (revoked.get(sessionId) ?? 0) + 1);
    void enqueue(async () => {
      publish(await store.trustChanged(sessionId, trusted));
      if (trusted) return;
      const waiting = (revoked.get(sessionId) ?? 1) - 1;
      if (waiting > 0) revoked.set(sessionId, waiting);
      else revoked.delete(sessionId);
      // A failed write leaves the session revoked, so it stays unable to act.
    }).catch(options.onError);
  };

  const verifyCaller: PositionService['verifyCaller'] = ({ sessionId, main }) => {
    if (!main) return { ok: false, reason: 'not-main' };
    const position = positionOf(sessionId);
    if (!position) return { ok: false, reason: 'not-assigned' };
    if (options.session(sessionId)?.trusted !== true) return { ok: false, reason: 'not-trusted' };
    if (!position.tenureOpen || revoked.has(sessionId)) return { ok: false, reason: 'tenure-ended' };
    return { ok: true, position };
  };
  const checkAssignments = (changes: readonly PositionChange[]) => {
    const places = new Map(current.positions.map((position) => [position.id, position.workspaceId]));
    for (const change of changes)
      if (change.kind === 'save') places.set(change.position.id, change.position.workspaceId);
    for (const change of changes) {
      if (change.kind !== 'assign' || change.sessionId === null) continue;
      const session = options.session(change.sessionId);
      if (!session) throw new PositionAssignmentError({ message: 'This session no longer exists.' });
      if (session.workspaceId !== places.get(change.positionId))
        throw new PositionAssignmentError({ message: 'An assistant can only fill a position in its own workspace.' });
    }
  };
  const inbox = createPositionInbox({ verifyCaller, onError: options.onError });

  return {
    list: () => current.positions,
    snapshot: () => current,
    sessionName: (sessionId) => options.session(sessionId)?.name,
    workspaceName: (workspaceId) => options.workspaces().find((workspace) => workspace.id === workspaceId)?.name,
    positionOf,
    verifyCaller,
    inbox: inbox.inbox,
    registerInboxSource: inbox.registerInboxSource,
    attachInbox: inbox.attachInbox,
    route: (positionId) => walkPositions(chartOf(current.positions), positionId),
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    preview(expectedRevision, changes) {
      if (current.revision !== expectedRevision) throw new PositionRevisionError({ current: current.revision });
      checkAssignments(changes);
      const positions = previewPositions(current.positions, changes);
      const fault = positionChartFault(chartOf(positions));
      if (fault) throw new PositionChartError({ fault });
      return positions;
    },
    apply: (expectedRevision, changes) =>
      enqueue(async () => {
        checkAssignments(changes);
        return publish(await store.apply(expectedRevision, changes));
      }),
    trustChanged,
    reconcile() {
      for (const position of current.positions) {
        if (position.holderSessionId === undefined) continue;
        const session = options.session(position.holderSessionId);
        // A missing session proves nothing here: it may be removed, or restored later.
        if (session && session.trusted !== position.tenureOpen) trustChanged(position.holderSessionId, session.trusted);
      }
    },
    async close() {
      listeners.clear();
      await queue;
      await inbox.close();
    },
  };
}
