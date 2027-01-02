import {
  PO_OPERATIONAL_BLOCKERS_CONTRACT,
  PO_POSITIONS_CONTRACT,
  type AssistantActionReader,
  type AssistantProgressAction,
  type PoHubSessionScope,
  type PoOperationalBlocker,
  type PoOperationalBlockersService,
} from '@agimon-ai/po-core/hubChannel';
import type { PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type {
  HomeBlocker,
  HomeBlockerRequest,
  HomeBlockerResult,
  HomeBlockerSnapshot,
} from '../../schemas/homeBlocker';
import { blockerOrigin, blockerPartition } from '../blockerAuthority';
import type { createBlockerService } from '../blockerService';

export async function sessionBlockers(
  service: PoOperationalBlockersService,
  session: PoHubSessionScope,
  blockerId?: string,
) {
  const { workspaceId, sessionId } = session;
  if (!workspaceId) throw new Error('Missing blocker workspace');
  const authorityPartition = blockerPartition(workspaceId, sessionId);
  const records: PoOperationalBlocker[] = [];
  let cursor: string | undefined;
  do {
    const page = await service.list({ authorityPartition, blockerId, limit: 500, cursor });
    if (page.coverage.state !== 'ready') throw new Error('Blocker store unavailable');
    for (const b of page.records) {
      if (
        b.origin.sessionId !== sessionId ||
        b.origin.workspaceId !== workspaceId ||
        b.origin.authorityPartition !== authorityPartition ||
        b.links.some(({ entity }) => entity.authorityPartition !== authorityPartition)
      )
        continue;
      if (blockerId || (b.state !== 'resolved' && b.state !== 'cancelled')) records.push(b);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}
function retryable(b: PoOperationalBlocker) {
  return b.state === 'open' && b.category !== 'decision';
}
function interactive(c: PoPluginCaller) {
  return (
    !!c.connectionId &&
    c.hostOwner === true &&
    (c.interactiveChannel === 'phone' || c.interactiveChannel === 'web') &&
    !c.signal?.aborted &&
    !!c.canInteract
  );
}
function live(scope: PoServerScopeService, b: PoOperationalBlocker) {
  try {
    const origin = blockerOrigin(b.origin.workspaceId, b.origin.sessionId, scope.resolve(PO_POSITIONS_CONTRACT));
    if (origin.seat?.positionId === b.origin.seat?.positionId && origin.seat?.tenureId === b.origin.seat?.tenureId)
      return origin;
  } catch {
    return undefined;
  }
  return undefined;
}
// Visibility covers every linked session, not only targets eligible for resumption.
export function relatedSessions(b: PoOperationalBlocker) {
  const ids = new Set<string>();
  for (const { entity } of b.links) {
    if (entity.kind === 'task') ids.add(entity.sessionId);
    else if (entity.kind === 'session') ids.add(entity.id);
    else if (entity.ownerType === 'session') ids.add(entity.ownerId);
  }
  ids.delete(b.origin.sessionId);
  return [...ids];
}
function authorized(c: PoPluginCaller, b: PoOperationalBlocker) {
  return (
    interactive(c) &&
    c.canInteract?.(b.origin.sessionId) === true &&
    relatedSessions(b).every((id) => c.canInteract?.(id) === true)
  );
}
async function history(service: PoOperationalBlockersService, b: PoOperationalBlocker) {
  const page = await service.history({
    authorityPartition: b.origin.authorityPartition,
    blockerId: b.id,
    limit: 50,
    cursor: String(Math.max(0, b.revision - 50)),
  });
  if (page.coverage.state !== 'ready') throw new Error('Blocker history unavailable');
  return page.records.filter((e) => e.revision <= b.revision);
}
type Target = { workspaceId?: string; sessionId: string };
async function snapshotRows<T extends Target, R>(
  scope: PoServerScopeService,
  c: PoPluginCaller,
  targets: readonly T[],
  project: (target: T, b: PoOperationalBlocker, lastAttemptAt?: number) => R | undefined,
) {
  const unavailable = { coverage: 'unavailable' as const, items: [] };
  const service:
    | (PoOperationalBlockersService & Partial<Pick<ReturnType<typeof createBlockerService>, 'readHome'>>)
    | undefined = scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT);
  if (!service?.readHome || !interactive(c)) return unavailable;
  const admitted = new Map<string, T[]>();
  let partial = false;
  for (const target of targets) {
    if (!c.canInteract?.(target.sessionId)) continue;
    if (!target.workspaceId) {
      partial = true;
      continue;
    }
    const partition = blockerPartition(target.workspaceId, target.sessionId);
    const group = admitted.get(partition) ?? [];
    group.push(target);
    admitted.set(partition, group);
  }
  const items: R[] = [];
  const seen = new Set<string>();
  try {
    const batch = await service.readHome([...admitted.keys()]);
    if (!interactive(c) || scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT) !== service) return unavailable;
    for (const { b, lastAttemptAt } of batch.records) {
      const { authorityPartition, sessionId, workspaceId } = b.origin;
      const group = admitted.get(authorityPartition);
      if (
        !group ||
        authorityPartition !== blockerPartition(workspaceId, sessionId) ||
        b.links.some(({ entity }) => entity.authorityPartition !== authorityPartition) ||
        !authorized(c, b)
      )
        continue;
      const key = JSON.stringify([authorityPartition, b.id, b.revision]);
      if (seen.has(key)) continue;
      for (const target of group) {
        const item = project(target, b, lastAttemptAt);
        if (item) {
          seen.add(key);
          items.push(item);
          break;
        }
      }
    }
    return { coverage: partial || batch.partial ? ('partial' as const) : ('complete' as const), items };
  } catch {
    return unavailable;
  }
}

export function blockerProgress(scope: PoServerScopeService): AssistantActionReader {
  return {
    read(inputs, c) {
      if (!interactive(c)) return Promise.resolve({ coverage: 'unavailable', items: [] });
      return snapshotRows(
        scope,
        c,
        inputs.filter(
          (input) =>
            input.current() && input.authorityPartition === blockerPartition(input.workspaceId, input.sessionId),
        ),
        (input, b): AssistantProgressAction | undefined => {
          const { authorityPartition, workspaceId, sessionId, positionId, tenureId } = input;
          if (
            !input.current() ||
            b.createdAt > input.asOf ||
            b.origin.seat?.positionId !== positionId ||
            b.origin.seat?.tenureId !== tenureId
          )
            return;
          return {
            authorityPartition,
            workspaceId,
            sessionId,
            positionId,
            tenureId,
            kind: 'blocker',
            id: b.id,
            revision: b.revision,
            title: b.action,
            canResolve: input.live && !!live(scope, b),
          };
        },
      );
    },
  };
}

export function blockerHome(
  scope: PoServerScopeService,
  sessions?: () => readonly PoHubSessionScope[],
  /** Told once a person's resolve or retry is saved. */
  onIntervention?: (kind: 'unblock', key: string) => void,
) {
  return {
    async snapshot(c: PoPluginCaller): Promise<HomeBlockerSnapshot> {
      if (!sessions || !interactive(c)) return { coverage: 'unavailable', items: [] };
      return snapshotRows(scope, c, sessions(), (session, b, lastAttemptAt): HomeBlocker | undefined => {
        const { id, revision, action, impact, decision, category, createdAt, state, nextRetryAt } = b;
        if (state === 'resolved' || state === 'cancelled') return;
        const canResolve = !!live(scope, b);
        return {
          id,
          sessionId: b.origin.sessionId,
          workspaceId: b.origin.workspaceId,
          revision,
          action,
          ...(impact === undefined ? {} : { impact }),
          ...(decision === undefined ? {} : { decision }),
          category,
          createdAt,
          state,
          ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
          canResolve,
          canRetry: canResolve && retryable(b),
          owner: session.assistantLabel || session.name || session.sessionId,
          affectedCount: b.links.length,
          ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
        };
      });
    },
    async action(
      kind: 'resolve' | 'details' | 'retryNow',
      request: HomeBlockerRequest,
      c: PoPluginCaller,
    ): Promise<HomeBlockerResult> {
      const unavailable = { status: 'unavailable' } as const;
      const service = scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT);
      if (!service || !sessions || !interactive(c)) return unavailable;
      for (const session of sessions()) {
        if (!session.workspaceId || !c.canInteract?.(session.sessionId)) continue;
        const [b] = await sessionBlockers(service, session, request.blockerId);
        if (!b || !authorized(c, b) || scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT) !== service) continue;
        if (b.revision !== request.expectedRevision) return { status: 'conflict' };
        if (kind === 'details') {
          const events = await history(service, b);
          if (!authorized(c, b) || scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT) !== service) return unavailable;
          return { status: 'accepted', events: events.map(({ type, timestamp }) => ({ type, timestamp })) };
        }
        const actor = live(scope, b);
        if (!actor || (kind === 'retryNow' && !retryable(b))) return unavailable;
        const { status } = await service.mutate(actor, {
          ...request,
          authorityPartition: actor.authorityPartition,
          kind: kind === 'resolve' ? 'resolve' : 'retry',
        });
        if (status === 'accepted')
          onIntervention?.('unblock', JSON.stringify([request.blockerId, request.expectedRevision]));
        return { status };
      }
      return unavailable;
    },
  };
}
