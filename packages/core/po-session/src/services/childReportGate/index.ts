import {
  PO_CHILD_REPORT_STEER_TYPE,
  type PoChildReportErrorClass,
  type PoChildReportOutcome,
} from '@agimon-ai/po-core/hubChannel';
import { Effect, Exit, Fiber, Scope, Semaphore } from 'effect';

import { lastAssistantText, oneLine } from '../sessionText';
import type { ChildReportGateOptions } from './type';

/** Reminders before the host files the report itself. */
export const CHILD_REPORT_MAX_STEERS = 2;
const IDLE_DEBOUNCE_MS = 2_000;
const ERROR_MAX = 300;

/** The newest assistant message's stop reason, to tell a model failure from a quiet stop. */
async function lastStop(
  session: NonNullable<ReturnType<ChildReportGateOptions['session']>>,
): Promise<{ error?: string } | undefined> {
  for await (const entry of session.entriesNewestFirst({ type: 'message', limit: 20 })) {
    const message = entry.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
    if (message?.role !== 'assistant') continue;
    return message.stopReason === 'error'
      ? { error: oneLine(typeof message.errorMessage === 'string' ? message.errorMessage : 'Model error.', ERROR_MAX) }
      : {};
  }
  return undefined;
}

/**
 * Child side of terminal reporting: holds the child live while its episode is open, and when it idles
 * without reporting, reminds it (at most twice) before the host files a fallback report for it.
 */
export function createChildReportGate(options: ChildReportGateOptions) {
  const { sessionId, ledger } = options;
  let holding = false;
  const scope = Scope.makeUnsafe();
  const lock = Semaphore.makeUnsafe(1);
  let pending: Fiber.Fiber<void> | undefined;
  let generation = 0;
  let closed = false;
  let closing: Promise<void> | undefined;

  const setHolding = (value: boolean) => {
    if (holding === value) return;
    holding = value;
    options.onHoldChange();
  };
  const refresh = async () => {
    const episode = await ledger.currentEpisode(sessionId);
    if (!closed) setHolding(episode?.state === 'open');
    return episode;
  };
  const fallback = async (
    expectedEpisode: number,
    outcome: PoChildReportOutcome,
    errorClass: PoChildReportErrorClass,
    text: string | undefined,
    error?: string,
  ) => {
    await ledger.reportFromChild({
      childSessionId: sessionId,
      expectedEpisode,
      outcome,
      text: text ?? '',
      fallback: { errorClass, ...(error ? { error: oneLine(error, ERROR_MAX) } : {}) },
    });
    await refresh();
  };
  const check = async (token: number) => {
    const current = () => !closed && token === generation;
    const session = options.session();
    if (!current() || !session) return;
    const activity = await session.activity();
    if (!activity.isIdle || activity.hasPendingMessages || options.otherWorkPending()) return;
    const episode = await refresh();
    if (closed || episode?.state !== 'open') return;
    const last = await lastAssistantText(session);
    const stop = await lastStop(session);
    const latest = await ledger.currentEpisode(sessionId);
    if (!current() || latest?.state !== 'open' || latest.episode !== episode.episode) return;
    if (stop?.error) return fallback(episode.episode, 'failed', 'model_error', last, stop.error);
    if (episode.steers >= CHILD_REPORT_MAX_STEERS || !options.canSteer() || !session.admitMessage)
      return fallback(episode.episode, 'interrupted', 'steer_cap', last);
    const steer = await ledger.recordSteer(sessionId, episode.episode);
    if (!current() || steer === 0) return;
    try {
      await session.admitMessage(
        {
          type: PO_CHILD_REPORT_STEER_TYPE,
          text: options.formatSteerText(options.parentSessionId),
          display: true,
          details: { episode: episode.episode, steer },
        },
        'followUp',
        `child-report-steer:${sessionId}:${episode.episode}:${steer}`,
        undefined,
        { peerQueued: true },
      );
    } catch (error) {
      const latest = await ledger.currentEpisode(sessionId);
      if (current() && latest?.state === 'open' && latest.episode === episode.episode)
        await fallback(episode.episode, 'failed', 'faulted', last, String(error));
    }
  };
  const schedule = () => {
    if (closed) return;
    const token = ++generation;
    pending?.interruptUnsafe();
    pending = Effect.runSync(
      Effect.forkIn(
        Effect.sleep(options.delayMs ?? IDLE_DEBOUNCE_MS).pipe(
          Effect.andThen(
            lock.withPermits(1)(Effect.promise(() => check(token).catch(options.onError)).pipe(Effect.uninterruptible)),
          ),
        ),
        scope,
      ),
    );
  };

  return {
    get holding() {
      return holding;
    },
    /** Restores the hold after a restart or reload, and checks a child that came back idle. */
    async start() {
      if ((await refresh())?.state === 'open') schedule();
    },
    /** A run ended. The first one opens episode 1; an aborted run is the person's, so it is left alone. */
    async settled(event: { aborted?: boolean }) {
      if (closed || event.aborted === true) return;
      let episode = await ledger.currentEpisode(sessionId);
      if (closed) return;
      episode ??= await ledger.openEpisode(sessionId);
      if (closed) return;
      setHolding(episode?.state === 'open');
      if (episode?.state === 'open') schedule();
    },
    /** The child reported itself; drop the hold. */
    refresh,
    close() {
      if (closing) return closing;
      closed = true;
      generation++;
      return (closing = Effect.runPromise(Scope.close(scope, Exit.void)));
    },
  };
}
