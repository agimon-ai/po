import type { BlockerRecord } from '../blockerStore/type';
import type { BlockerChart, BlockerDuty, BlockerDutyOptions } from './type';

const MOVE_UP_AFTER = 24 * 3_600_000;
/** A sleeping computer stops timers, so a long wait is checked again at least this often. */
const LONGEST_WAIT = 3_600_000;
const RETRY = 60_000;

/** Supervisors who can decide now, nearest first. A second seat of the author's own holder is not one. */
function reviewers(chart: BlockerChart, authorId: string) {
  const seats = new Map(chart.list().map((position) => [position.id, position]));
  const holder = seats.get(authorId)?.holderSessionId;
  return chart.route(authorId).steps.flatMap(({ positionId, tenure }) => {
    const seat = positionId === undefined ? undefined : seats.get(positionId);
    if (!seat?.tenureOpen || seat.tenure !== tenure || seat.holderSessionId === holder) return [];
    return [{ positionId: seat.id, tenure: seat.tenure }];
  });
}

export function createBlockerDuty(options: BlockerDutyOptions): BlockerDuty {
  const { store } = options;
  const now = options.now ?? Date.now;
  let chart: BlockerChart | undefined;
  let source: ReturnType<BlockerChart['registerInboxSource']> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requested = false;
  let disposed = false;
  let running: Promise<void> | undefined;

  /** Who must be asked next, or undefined when the person asked last still has time. */
  const next = async ({ id, revision, author, lastSend, escalation }: BlockerRecord) => {
    const last = lastSend?.revision === revision ? lastSend : undefined;
    // The owner is the end of every line.
    if (last && !last.asked) return undefined;
    if (!author) return 'owner' as const;
    if (!chart) return undefined;
    const line = reviewers(chart, author.positionId);
    if (escalation) {
      // A dormant supervisor keeps ownership; silence must never move this request up the chart.
      const first = chart.route(author.positionId).steps[0];
      const nearest = line[0];
      if (
        !nearest ||
        first?.workspaceId !== escalation.dormantSeatWorkspaceId ||
        nearest.positionId !== first.positionId
      )
        return undefined;
      return last?.asked?.positionId === nearest.positionId && last.asked.tenure === nearest.tenure
        ? undefined
        : nearest;
    }
    const current = line.find(({ positionId }) => positionId === last?.asked?.positionId);
    if (current && last?.movesUpAt !== undefined && now() < last.movesUpAt)
      // A replacement is asked in turn, but does not restart the wait.
      return current.tenure === last.asked?.tenure ? undefined : { ...current, movesUpAt: last.movesUpAt };
    const passed = last ? await store.asked(id, revision) : [];
    const above = line.findLastIndex(({ positionId }) => passed.includes(positionId)) + 1;
    const found = line[above];
    return found ? { ...found, movesUpAt: now() + MOVE_UP_AFTER } : ('owner' as const);
  };

  const wait = (delay: number) => {
    clearTimeout(timer);
    if (disposed) return;
    timer = setTimeout(() => {
      options.onDeadline?.();
      request();
    }, delay);
    timer.unref?.();
  };
  const check = async () => {
    let earliest = Infinity;
    for (const record of await store.open()) {
      if (disposed) return;
      if (record.escalation) earliest = Math.min(earliest, record.escalation.expiresAt);
      let movesUpAt = record.lastSend?.revision === record.revision ? record.lastSend.movesUpAt : undefined;
      const to = await next(record);
      if (to) {
        const sent = await store.send(record.id, record.revision, to);
        if (sent.ok) options.onSent?.(record.id);
        // It changed while this ran, so the next pass reads it again.
        else if (sent.reason === 'changed') requested = true;
        movesUpAt = to === 'owner' || !('movesUpAt' in to) ? undefined : to.movesUpAt;
      }
      // Without a chart nothing can move up. A new chart starts its own check.
      if (movesUpAt !== undefined && (chart || to)) earliest = Math.min(earliest, movesUpAt);
    }
    if (earliest === Infinity) clearTimeout(timer);
    else wait(Math.min(Math.max(earliest - now(), 0), LONGEST_WAIT));
    source?.changed();
  };
  const run = async () => {
    while (requested && !disposed) {
      requested = false;
      try {
        await check();
      } catch (error) {
        if (disposed) return;
        wait(RETRY);
        options.onError(error);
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
  request();

  return {
    request,
    idle: () => running ?? Promise.resolve(),
    follow(followed) {
      chart = followed;
      const registered = followed.registerInboxSource({
        id: 'feedback-blockers',
        openFor: async ({ id, tenure }) =>
          (await store.open())
            .filter(
              ({ revision, lastSend }) =>
                lastSend?.revision === revision &&
                lastSend.asked?.positionId === id &&
                lastSend.asked.tenure === tenure,
            )
            .map((record) => ({
              id: record.id,
              revision: record.revision,
              kind: 'blocker' as const,
              title: record.blocker.action,
            })),
      });
      source = registered;
      const stop = followed.onChanged(request);
      request();
      return () => {
        stop();
        registered.dispose();
        if (source === registered) source = undefined;
        if (chart === followed) chart = undefined;
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
