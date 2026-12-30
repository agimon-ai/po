import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { Context, Effect, References } from 'effect';

import type { ObjectiveBook, ObjectiveDecision } from './type';

/** A sleeping computer stops timers, so a long wait is checked again at least this often. */
const LONGEST_WAIT = 3_600_000;
const RETRY = 60_000;

/** Names only. A message could carry private objective text. */
const nameOf = (error: unknown) => (error instanceof Error ? error.name : typeof error);

export interface DecisionDutyOptions {
  readonly book: Pick<ObjectiveBook, 'decisions' | 'onChanged'>;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

const TITLE: Record<ObjectiveDecision['change']['kind'], string> = {
  create: 'New objective',
  change: 'Objective change',
  retire: 'Retire an objective',
};

/**
 * The host's part of deciding. It cancels items whose basis changed and moves unanswered ones up with no assistant
 * running, and tells each position's inbox what waits for it.
 */
export function createDecisionDuty(options: DecisionDutyOptions) {
  const { decisions } = options.book;
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requested = false;
  let disposed = false;
  let running: Promise<void> | undefined;

  const wait = (delay: number) => {
    clearTimeout(timer);
    if (disposed) return;
    timer = setTimeout(request, delay);
    timer.unref?.();
  };
  const run = async () => {
    while (requested && !disposed) {
      requested = false;
      try {
        await decisions.refresh();
        const next = await decisions.nextMoveUp();
        if (next === undefined) clearTimeout(timer);
        else wait(Math.min(Math.max(next - now(), 0), LONGEST_WAIT));
      } catch (error) {
        // Closing ends the check under way, and its host can no longer take a notice.
        if (disposed) return;
        try {
          options.onError(error);
        } catch (lost) {
          // The host stops taking notices before it runs cleanup. A lost notice must not end this duty.
          Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
            Effect.logWarning(
              '[po-intelligence] Objective decision check failed (' +
                nameOf(error) +
                ') and could not be reported (' +
                nameOf(lost) +
                ').',
            ),
          );
        }
        wait(RETRY);
      }
    }
  };
  function request() {
    if (disposed) return;
    requested = true;
    running ??= run().finally(() => {
      running = undefined;
      // A request that arrived as the last pass ended still gets its own pass.
      if (requested) request();
    });
  }
  const stopBook = options.book.onChanged(request);
  request();

  return {
    request,
    idle: () => running ?? Promise.resolve(),
    /** Follows one chart. The returned function stops following it. */
    follow(chart: Pick<PoPositionsService, 'registerInboxSource' | 'onChanged'>): () => void {
      const source = chart.registerInboxSource({
        id: 'objective-decisions',
        openFor: async (position) =>
          (await decisions.waitingFor(position.id))
            .filter(({ asked }) => asked?.tenure === position.tenure)
            .map(({ decisionId, itemRevision, change }) => ({
              id: decisionId,
              revision: itemRevision,
              kind: 'decision' as const,
              title: TITLE[change.kind] + ': ' + change.key.objectiveId,
            })),
      });
      const stopInbox = options.book.onChanged(() => source.changed());
      const stopChart = chart.onChanged(request);
      request();
      return () => {
        stopChart();
        stopInbox();
        source.dispose();
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      stopBook();
    },
  };
}
