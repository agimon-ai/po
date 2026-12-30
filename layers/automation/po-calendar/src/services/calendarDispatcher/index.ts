import { Cause, Effect } from 'effect';

import type { CalendarEvent, CalendarOccurrence } from '../../types/calendar';
import { createCalendarLauncher } from '../calendarLauncher';
import { noticeUpdateFor } from '../calendarNotice';
import { calendarWorkflowLauncher } from '../calendarSetup';
import { isRetiredCalendarWake } from '../calendarWake';
import type { CalendarDispatcher, CalendarDispatcherOptions } from './type';

const EXECUTOR_POLL_MS = 100;

export function createCalendarDispatcher({
  store,
  resolveSession,
  checkAssistant,
  outbox,
  sessions,
  executors,
  onError,
  run,
  executorWaitMs = 15_000,
  launcher = createCalendarLauncher({ sessions }),
  hostId,
  onNotice,
  ownerState,
  cleanup,
  releaseLater,
}: CalendarDispatcherOptions): CalendarDispatcher {
  const prompt = sessions.prompt?.bind(sessions);
  const readExecutionState = sessions.readExecutionState?.bind(sessions);
  const release = sessions.release?.bind(sessions);
  const revive = sessions.revive?.bind(sessions);
  const dormant = sessions.dormant?.bind(sessions);
  const scopes = sessions.scopes?.bind(sessions);
  if (!prompt || !readExecutionState || !release || !revive || !dormant || !scopes)
    throw new Error('Calendar requires the authoritative global session bridge');
  const pending = new Map<string, { event: CalendarEvent; occurrence: CalendarOccurrence }>();
  const locked = new Set<string>();
  const awakened = new Set<string>();
  const clearPending = (eventId: string, occurrenceId: string) => {
    if (pending.get(eventId)?.occurrence.id === occurrenceId) pending.delete(eventId);
  };
  let disposed = false;
  const inflight = new Map<string, AbortController>();
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  /** A new session mounts its packages after create resolves; Calendar's executor appears once it has. */
  const execute = (event: CalendarEvent, occurrence: CalendarOccurrence, sessionId: string, signal: AbortSignal) => {
    const missing = () =>
      new Error(
        event.assignment?.preset
          ? 'Preset ' + "'" + event.assignment.preset + "' does not include the calendar layer."
          : 'The target session does not include the calendar layer.',
      );
    const execution = { event, occurrence: { ...occurrence, state: 'running' as const, sessionId }, signal };
    // The cloud bridge binds its executor synchronously; only a mounted session can be loading.
    if (!run) {
      const executor = executors.get(sessionId);
      if (!executor) throw missing();
      return executor.run(execution);
    }
    return run(
      Effect.gen(function* () {
        let remaining = executorWaitMs;
        let executor = executors.get(sessionId);
        while (!executor) {
          if (remaining <= 0) return yield* Effect.fail(missing());
          yield* Effect.sleep(Math.min(remaining, EXECUTOR_POLL_MS));
          remaining -= EXECUTOR_POLL_MS;
          executor = executors.get(sessionId);
        }
        const ready = executor;
        return yield* Effect.tryPromise({
          try: (cancel) => ready.run({ ...execution, signal: AbortSignal.any([signal, cancel]) }),
          catch: (cause) => new Cause.UnknownError(cause),
        });
      }),
      signal,
    );
  };
  /** True when this fire must not run: the owner is deleted (event cancelled) or cannot be confirmed yet. */
  const ownerBlocks = async (event: CalendarEvent, occurrence: CalendarOccurrence): Promise<boolean> => {
    if (!ownerState || event.owner.level !== 'session') return false;
    let state: Awaited<ReturnType<NonNullable<typeof ownerState>>>;
    try {
      state = await ownerState(event.owner);
    } catch (error) {
      // An unreadable directory is not proof of deletion: stay queued and look again on the next drain.
      onError(error);
      state = 'unknown';
    }
    if (disposed || state === 'exists') return false;
    if (state === 'missing' && cleanup) {
      await cleanup.cancelMissing(event);
      if ((await store.get(event.id))?.status === 'cancelled') {
        clearPending(event.id, occurrence.id);
        return true;
      }
    }
    // Unknown or failed cancel: keep the work queued without running it, never launching a fallback.
    pending.set(event.id, { event, occurrence });
    return true;
  };
  const retireWake = async (event: CalendarEvent, occurrence: CalendarOccurrence): Promise<boolean> => {
    if (!isRetiredCalendarWake(event)) return false;
    const current = await store.getOccurrence(occurrence.id);
    if (current?.state === 'queued' || current?.state === 'running')
      await store.setOccurrence(
        occurrence.id,
        { state: 'skipped', error: 'retired-wake-source' },
        current.state,
        // A notice opened before the retirement was seen must not stay running forever.
        current.state === 'running' ? noticeUpdateFor({ state: 'failed' }, true) : undefined,
      );
    clearPending(event.id, occurrence.id);
    return true;
  };
  const deliver = async (event: CalendarEvent, occurrence: CalendarOccurrence): Promise<void> => {
    if (disposed || (await store.getOccurrence(occurrence.id))?.state !== 'queued') return;
    if (await retireWake(event, occurrence)) return;
    if (await ownerBlocks(event, occurrence)) return;
    const target = event.target;
    const workflowLauncherId = calendarWorkflowLauncher(event, store.hostId);
    const existingSessionId = target.kind === 'existingSession' ? target.sessionId : workflowLauncherId;
    const key = existingSessionId ?? occurrence.id;
    if (locked.has(key)) return;
    locked.add(key);
    let sessionId: string | undefined;
    let sleep = target.kind === 'existingSession' && awakened.has(target.sessionId);
    let running = false;
    let controller: AbortController | undefined;
    const localHostId = hostId?.();
    const origin = {
      trusted: !!localHostId && localHostId === event.homeHostId,
      owner: event.owner,
      ...(event.createdBy ? { createdBy: event.createdBy } : {}),
    };
    const block = async () => {
      await store.setOccurrence(
        occurrence.id,
        { state: 'blocked', error: 'target-missing' },
        running ? 'running' : 'queued',
      );
      const current = await store.get(event.id);
      if (current?.revision === event.revision)
        await store.update(event.id, {
          status: 'paused',
          pauseReason: 'target-missing',
        });
      clearPending(event.id, occurrence.id);
    };
    const workspaceMatches = (workspaceId: string | undefined) =>
      event.owner.level === 'global' || event.owner.workspaceId === workspaceId;
    try {
      if (existingSessionId !== undefined) {
        sessionId = existingSessionId;
        const resolved = await resolveSession?.(sessionId);
        if (!sessions.isLive(sessionId)) {
          const dormantTarget = resolveSession
            ? resolved
            : dormant.call(sessions).find((session) => session.sessionId === sessionId);
          if (!dormantTarget || !workspaceMatches(dormantTarget.workspaceId)) {
            await block();
            return;
          }
          // Fence before lifecycle side effects. A crash after this point is interrupted, never replayed.
          if (!(await store.setOccurrence(occurrence.id, { state: 'running', sessionId }, 'queued'))) return;
          running = true;
          sleep = false;
          awakened.delete(sessionId);
          const outcome = await revive.call(sessions, sessionId, { automatic: true });
          if (disposed) return;
          if (outcome === 'not_found') {
            await block();
            return;
          }
          if (outcome === 'paused') throw new Error('Automatic Calendar session revival is paused.');
          if (workflowLauncherId === undefined) {
            sleep = true;
            awakened.add(sessionId);
          }
        }
        const liveTarget = resolveSession
          ? resolved
          : scopes.call(sessions).find((session) => session.sessionId === sessionId);
        if (!liveTarget || !workspaceMatches(liveTarget.workspaceId)) {
          await block();
          return;
        }
        if (workflowLauncherId !== undefined && target.kind === 'newSession' && liveTarget.cwd !== target.cwd)
          throw new Error('The Calendar event owner is not in the workflow target directory.');
        const state = await readExecutionState.call(sessions, sessionId);
        if (disposed) return;
        if (!state.isIdle || state.hasPendingMessages) {
          sleep = false;
          // Revived sessions may acquire user work while waking. Remain queued for admission.
          if (running && !(await store.setOccurrence(occurrence.id, { state: 'queued' }, 'running'))) {
            clearPending(event.id, occurrence.id);
            return;
          }
          pending.set(event.id, { event, occurrence });
          return;
        }
      }
      if (!running) {
        if (
          !(await store.setOccurrence(
            occurrence.id,
            { state: 'running', ...(sessionId ? { sessionId } : {}) },
            'queued',
          ))
        )
          return;
        running = true;
      }
      clearPending(event.id, occurrence.id);
      if (disposed) return;
      if (workflowLauncherId !== undefined && target.kind === 'newSession') {
        const recipient = await launcher.resolveCreator(target.workspaceId, origin);
        if (disposed) return;
        if (recipient)
          await store.setOccurrence(occurrence.id, { sessionId }, 'running', {
            open: {
              recipient: { sessionId: recipient.sessionId, workspaceId: target.workspaceId },
              title: event.title,
            },
          });
      } else if (target.kind === 'newSession') {
        const { profile, domains, preset, modes } = event.assignment ?? {};
        const selection = {
          ...(profile ? { profile } : {}),
          ...(domains ? { domains } : {}),
          ...(preset ? { preset } : {}),
          ...(modes ? { modes } : {}),
        };
        const placed = await launcher.place({
          workspaceId: target.workspaceId,
          cwd: target.cwd,
          name: event.title,
          ...(Object.keys(selection).length ? { selection } : {}),
          ...(event.owner.level === 'session' ? { startedByOf: event.owner.sessionId } : {}),
          // Only an event homed on this host can name a creator here; another host's claim is never trusted.
          origin,
        });
        const session = placed.session;
        sessionId = session.sessionId;
        // A workflow may still be running after its launch receipt arrives.
        sleep = !event.workflow;
        if (disposed) return;
        if (session.workspaceId !== target.workspaceId) throw new Error('Calendar target workspace changed');
        await store.setOccurrence(
          occurrence.id,
          { sessionId },
          'running',
          placed.recipient
            ? { open: { recipient: placed.recipient, title: event.title, childSessionId: sessionId } }
            : undefined,
        );
      }
      if (!sessionId) throw new Error('Calendar target session missing');
      if (!(await store.setOccurrence(occurrence.id, { state: 'running' }, 'running'))) return;
      if (await retireWake(event, occurrence)) return;
      if (event.prompt !== undefined) {
        if (
          event.assistantFollowUp &&
          (event.owner.level !== 'session' ||
            event.owner.sessionId !== sessionId ||
            !event.createdBy?.profile ||
            !checkAssistant?.(event.owner.workspaceId, event.createdBy.profile, sessionId))
        )
          throw new Error('The trusted assistant no longer matches the follow-up.');
        const receipt = await prompt.call(sessions, sessionId, event.prompt);
        await receipt.settled;
        if (disposed) return;
        await store.setOccurrence(
          occurrence.id,
          { state: 'succeeded' },
          'running',
          noticeUpdateFor({ state: 'succeeded' }),
        );
        return;
      }
      controller = new AbortController();
      const active = controller;
      inflight.set(event.id, active);
      try {
        const result = await execute(event, occurrence, sessionId, active.signal);
        active.signal.throwIfAborted();
        // A workflow's launch is not its end: the notice waits for the run's own terminal state.
        await store.setOccurrence(
          occurrence.id,
          { ...result, state: 'succeeded' },
          'running',
          noticeUpdateFor({
            state: 'succeeded',
            workflowRun: result.workflowRun,
          }),
        );
      } finally {
        if (inflight.get(event.id) === active) inflight.delete(event.id);
      }
    } catch (error) {
      if (disposed) return;
      clearPending(event.id, occurrence.id);
      const update = noticeUpdateFor({ state: 'failed' }, controller?.signal.aborted);
      // A launch that failed before any session existed still tells the verified creator why.
      const launchWorkspace =
        running && !sessionId && target.kind === 'newSession' && workflowLauncherId === undefined
          ? target.workspaceId
          : undefined;
      const prelaunch = launchWorkspace
        ? await launcher.resolveCreator(launchWorkspace, origin).catch((cause: unknown) => {
            onError(cause);
            return undefined;
          })
        : undefined;
      await store.setOccurrence(
        occurrence.id,
        { state: 'failed', error: message(error) },
        running ? 'running' : 'queued',
        prelaunch && launchWorkspace
          ? {
              open: { recipient: { sessionId: prelaunch.sessionId, workspaceId: launchWorkspace }, title: event.title },
            }
          : running
            ? update
            : undefined,
      );
      if (prelaunch) await store.setNotice(occurrence.id, update, 'running');
    } finally {
      if (!disposed) {
        try {
          onNotice?.();
        } catch (error) {
          onError(error);
        }
      }
      try {
        if (sleep && sessionId && !disposed && target.kind === 'newSession' && releaseLater) releaseLater(sessionId);
        else if (sleep && sessionId && !disposed && sessions.isLive(sessionId)) {
          const state = await readExecutionState.call(sessions, sessionId);
          if (state.isIdle && !state.hasPendingMessages) {
            await release.call(sessions, sessionId, { onlyIfIdle: true });
            if (!sessions.isLive(sessionId)) awakened.delete(sessionId);
          }
        }
      } catch (error) {
        // Delivery outcome remains separate from a lifecycle cleanup fault.
        onError(error);
      } finally {
        locked.delete(key);
      }
    }
  };
  return {
    async dispatch(event, occurrence) {
      if (disposed || (await retireWake(event, occurrence))) return;
      if (event.target.hostId && event.target.hostId !== event.homeHostId) {
        if (!outbox) throw new Error('Cross-host events need a networked host.');
        if (await ownerBlocks(event, occurrence)) return;
        await outbox.dispatch(event, occurrence);
        return;
      }
      pending.set(event.id, { event, occurrence });
      await deliver(event, occurrence);
    },
    async drain() {
      await outbox?.drain();
      for (const [eventId, item] of pending) {
        if (disposed) return;
        if ((await store.getOccurrence(item.occurrence.id))?.state !== 'queued') {
          pending.delete(eventId);
          continue;
        }
        await deliver(item.event, item.occurrence);
      }
    },
    hasPending: () => pending.size > 0,
    cancel(eventId) {
      inflight.get(eventId)?.abort(new Error('Calendar event cancelled.'));
    },
    dispose() {
      disposed = true;
      for (const controller of inflight.values()) controller.abort(new Error('Calendar stopped.'));
      inflight.clear();
      pending.clear();
      awakened.clear();
    },
  };
}
