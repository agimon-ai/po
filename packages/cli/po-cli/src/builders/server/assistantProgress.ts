import type { AssistantActionRef, AssistantProgress } from '@agimon-ai/po-core/apiContracts';
import type {
  AssistantActionReader,
  AssistantProgressInput,
  AssistantTaskProgress,
  PoPosition,
  PoPositionResult,
} from '@agimon-ai/po-core/hubChannel';
import type { PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';

import type { HeadlessRequestScope, HeadlessRequestState } from './headlessServerState';

export interface ProgressSources {
  timeZone(sessionId: string): string | undefined;
  tasks?: { read(inputs: readonly AssistantProgressInput[]): readonly (AssistantTaskProgress | undefined)[] };
  approvals?: AssistantActionReader;
  feedback?: AssistantActionReader;
  blockers?: AssistantActionReader;
}

function counts(window?: AssistantTaskProgress['today']) {
  return { completedTasks: window?.completedTasks ?? 0, verifiedRoutineCredits: window?.verifiedRoutineCredits ?? 0 };
}

/** Only host-issued positions enter this join. Neither a display name nor a client-supplied id is an authority. */
export async function readAssistantProgress(
  state: HeadlessRequestState,
  scope: HeadlessRequestScope,
  positions: readonly PoPosition[],
  workspaceIds: ReadonlySet<string>,
) {
  const { options, sessionAccess, computerUseAuthorized, desktopAuthorized } = state;
  const { actor, request, response, reaches } = scope;
  const hub = options.headlessHub;
  const progress = new Map<string, AssistantProgress>();
  const results = new Map<string, Omit<PoPositionResult, 'positionId'>>();
  if (scope.relay || actor.kind !== 'host' || !sessionAccess.current(actor)) return { progress, results };
  const sources = options.progressSources?.();
  const asOf = Date.now();
  const authorized = (id: string) =>
    !request.aborted &&
    !response.destroyed &&
    sessionAccess.current(actor) &&
    reaches(id, 'interact') &&
    (!hub.computerUse?.ownsSession?.(id) || computerUseAuthorized(id, request));
  const inputs: AssistantProgressInput[] = [];
  if (sources) {
    const liveSessions = new Map(hub.snapshot().map((s) => [s.id, s.workspaceId]));
    const saved = new Map(state.dormant().map((s) => [s.sessionId, s.workspaceId]));
    for (const { id: positionId, workspaceId, holderSessionId: sessionId, tenureOpen, tenure } of positions) {
      if (!tenureOpen || !sessionId || !workspaceIds.has(workspaceId) || !authorized(sessionId)) continue;
      const live = liveSessions.has(sessionId);
      if ((live ? liveSessions : saved).get(sessionId) !== workspaceId) continue;
      inputs.push({
        positionId,
        workspaceId,
        sessionId,
        tenureId: String(tenure),
        live,
        asOf,
        authorityPartition: JSON.stringify([workspaceId, sessionId]),
        timeZone: sources.timeZone(sessionId) ?? 'UTC',
        current: () =>
          authorized(sessionId) &&
          options
            .positions?.()
            .some(
              (p) =>
                p.id === positionId &&
                p.workspaceId === workspaceId &&
                p.tenureOpen &&
                p.holderSessionId === sessionId &&
                p.tenure === tenure,
            ) === true,
      });
    }
  }
  const readings = await options.positionResults?.().catch(() => undefined);
  for (const { positionId, ...result } of readings ?? []) results.set(positionId, result);
  if (!sources || !inputs.length || !sessionAccess.current(actor)) return { progress, results };
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  const caller: PoPluginCaller = {
    actor,
    hostOwner: true,
    signal: controller.signal,
    connectionId: globalThis.crypto.randomUUID(),
    interactiveChannel: desktopAuthorized(request) ? 'web' : undefined,
    canInteract: (id) => desktopAuthorized(request) && authorized(id),
  };
  const [tasks, ...snapshots] = await Promise.all([
    Promise.resolve()
      .then(() => sources.tasks?.read(inputs))
      .catch(() => undefined),
    ...[sources.approvals, sources.feedback, sources.blockers].map(async (reader) => {
      try {
        return await reader?.read(inputs, caller);
      } catch {
        return undefined;
      }
    }),
  ] as const);
  const currentLive = new Map(hub.snapshot().map((s) => [s.id, s.workspaceId]));
  const currentSaved = new Map(state.dormant().map((s) => [s.sessionId, s.workspaceId]));
  for (const [index, input] of inputs.entries()) {
    if (
      !input.current() ||
      (currentLive.has(input.sessionId) ? currentLive : currentSaved).get(input.sessionId) !== input.workspaceId
    )
      continue;
    const { sessionId, positionId, timeZone } = input;
    const task = tasks?.[index]?.coverage === 'unavailable' ? undefined : tasks?.[index];
    const statuses = [task?.coverage, ...snapshots.map((s) => s?.coverage)];
    const coverage =
      statuses.every((s) => s === 'complete') && readings !== undefined
        ? 'complete'
        : statuses.some((s) => s === 'complete' || s === 'partial') || results.has(positionId)
          ? 'partial'
          : 'unavailable';
    const actionRefs: AssistantActionRef[] = [];
    let actionableBlockers = 0;
    for (const snapshot of snapshots) {
      if (!snapshot || snapshot.coverage === 'unavailable') continue;
      for (const row of snapshot.items) {
        if (
          row.sessionId !== sessionId ||
          row.positionId !== positionId ||
          row.workspaceId !== input.workspaceId ||
          row.tenureId !== input.tenureId ||
          row.authorityPartition !== input.authorityPartition
        )
          continue;
        const canResolve = input.live && row.canResolve && currentLive.has(sessionId);
        if (row.kind === 'blocker' && canResolve) actionableBlockers++;
        actionRefs.push({
          kind: row.kind,
          sessionId,
          id: row.id,
          expectedRevision: row.revision,
          title: row.title,
          ...(row.details?.length ? { details: row.details } : {}),
          canResolve,
        });
      }
    }
    const delegationSummaries = (task?.delegationSummaries ?? []).map(({ taskId, state, title }) => ({
      taskId,
      state,
      title,
    }));
    for (const { taskId } of delegationSummaries) actionRefs.push({ kind: 'delegation', sessionId, taskId });
    const count = results.get(positionId)?.measurementUnavailable;
    if (count) actionRefs.push({ kind: 'measurement_unavailable', positionId, count });
    progress.set(positionId, {
      asOf,
      timeZone,
      coverage,
      today: counts(task?.today),
      thisWeek: counts(task?.thisWeek),
      outstanding: {
        inProgress: task?.inProgress ?? 0,
        awaitingReturn: task?.awaitingReturn ?? 0,
        overdue: task?.overdue ?? 0,
        actionableBlockers,
        delegationSummaries,
        actionRefs,
      },
    });
  }
  return { progress, results };
}
