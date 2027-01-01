import type { WakeProvider, WakeProviderState, WakeRecord } from '@agimon-ai/po-wake/wakeRecords';

import { DEFAULT_RUN_TIMEOUT_MS, ROUTINE_RUN_LIMIT_LABEL } from '../../constants/task';
import { DELETED_STATUS, isDelegationActive, standingSignature, staleAt, type Task, wrapUpAt } from '../../models/task';
import { runsInWindow, taskFocusRank, timeboxBucket, timeboxSoonAt, timeboxWindow } from '../../models/timebox';
import type { TimeboxWakeOptions } from './type';

const SOURCE = '@agimon-ai/po-task';
const OPEN: ReadonlySet<string> = new Set(['pending', 'in_progress', 'failed']);

/** A summary for an open task without a timebox, or a waiting line for any active delegation. Due only once undelegated `in_progress` work turns stale. */
function untimedRecord(task: Task, at: number): WakeRecord {
  const base = { source: SOURCE, taskId: task.id, title: task.subject, covers: false };
  if (isDelegationActive(task)) return { ...base, line: `- #${task.id} ${task.subject} (waiting on delegate)` };
  const dueAt = staleAt(task);
  if (dueAt === undefined) return { ...base, line: `- #${task.id} ${task.subject} (${task.status})` };
  if (at < dueAt) return { ...base, dueAt, line: `- #${task.id} ${task.subject} (in_progress)` };
  return {
    ...base,
    due: true,
    deliveryKey: JSON.stringify([task.id, 'stale', task.updatedAt]),
    progress: `${task.id}:${task.updatedAt}`,
    line: `- #${task.id} ${task.subject} (in_progress, stale)`,
    prompt: `Review stale task #${task.id} (${task.subject}): continue it, mark it completed or failed, or hand it off.`,
  };
}

/** Stable across scans and restarts. A new follow-up time arms a new review. */
function reviewDeadlines(task: Task) {
  const records: { dispatchKey: string; dueAt: number; bucket: string }[] = [];
  const review = (dispatchKey: string, dueAt: number) => {
    if (!Number.isFinite(dueAt)) return;
    const bucket = new Date(dueAt).toISOString();
    records.push({ dispatchKey, dueAt, bucket });
  };
  const rows = task.outcomeObligations ?? [];
  for (const row of rows) {
    if (row.state === 'verified' || row.state === 'cancelled' || row.state === 'reassigned') continue;
    const deadline = row.dueAt ? Date.parse(row.dueAt) : Infinity;
    const checked = row.lastCheckedAt ? Date.parse(row.lastCheckedAt) : -Infinity;
    review(row.dispatchKey, Math.min(Date.parse(row.followUpAt), deadline > checked ? deadline : Infinity));
  }
  const leg = task.delegation;
  if (leg?.startedAt && isDelegationActive(task) && !rows.some((row) => row.dispatchKey === leg.requestId))
    review(leg.requestId, Date.parse(leg.startedAt) + DEFAULT_RUN_TIMEOUT_MS);
  return records;
}

export function overdueReviews(tasks: readonly Task[], at: number) {
  return tasks.flatMap((task) =>
    !OPEN.has(task.status) || task.timebox?.target !== undefined
      ? []
      : reviewDeadlines(task)
          .filter(({ dueAt }) => at >= dueAt)
          .map(({ dispatchKey, bucket }) => ({
            kind: 'overdue' as const,
            entityId: dispatchKey,
            revision: bucket,
          })),
  );
}

function ownerReviews(task: Task, at: number): WakeRecord[] {
  return reviewDeadlines(task).map(({ dispatchKey, dueAt, bucket }) => ({
    source: SOURCE,
    taskId: task.id,
    title: task.subject,
    covers: false,
    dueAt,
    due: at >= dueAt,
    deliveryKey: JSON.stringify([dispatchKey, bucket]),
    progress: bucket,
    line: `- #${task.id} (owner review ${bucket})`,
    prompt: `Review task #${task.id} with tasks.get. Check dispatch ${JSON.stringify(dispatchKey)} without rerunning it. Verify returned evidence with tasks.verify or schedule tasks.recordReview with reviewBucket ${bucket}.`,
  }));
}

/** `HH:MM` of an instant in a zone. */
function clock(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    at,
  );
}

/**
 * Task's part of the assistant wake: one record per live standing task, due while its current window is under target,
 * and one per open one-off timebox, due once it is soon or overrun. `progress` holds the counter with the run
 * count or bucket, so po-wake fires once per window and bucket instead of on every check. A standing run in
 * progress is not due until its run limit ends (`dueAt`), then due once with a wrap-up prompt keyed to that run.
 * Open tasks without a timebox all contribute summaries, stale first; stale undelegated `in_progress` work is due,
 * with `dueAt` armed before it turns. Owner reviews supersede generic stale prompts. None covers on its
 * own; po-wake decides.
 */
export function createTimeboxWakeProvider(options: TimeboxWakeOptions): WakeProvider {
  return {
    source: SOURCE,
    guidance: [
      'Keep untimed standing work on your task list, not on recurring events.',
      'Use your profile playbook and tasks.active() pages to choose the most important unblocked task.',
      'For a due standing task, mark it in_progress, do the work, then mark it completed.',
      `A standing run gets a wrap-up reminder ${ROUTINE_RUN_LIMIT_LABEL} after it is marked in_progress.`,
      'For a timebox ending soon or overrun, finish the task, mark it failed, or change its timebox.',
      'Save finished outcomes to profile memory before deleting completed tasks; do not clear the journal.',
    ],
    async records(at) {
      const untimed: WakeRecord[] = [];
      const standingEntries: { focusRank: number | undefined; id: number; record: WakeRecord }[] = [];
      const oneOffTimed: WakeRecord[] = [];
      const tasks = options.tasks();
      const open = new Set(tasks.filter((task) => OPEN.has(task.status)).map((task) => task.id));
      for (const task of tasks) {
        if (task.status === DELETED_STATUS) continue;
        const box = task.timebox;
        if (open.has(task.id) && box?.target === undefined) {
          const reviews = ownerReviews(task, at);
          if (reviews.length) {
            untimed.push(...reviews);
            continue;
          }
        }
        const objectiveId = task.metadata?.['objectiveId'];
        const window = box ? timeboxWindow(box, at) : undefined;
        const link =
          box?.target !== undefined && window && typeof objectiveId === 'string' && objectiveId.trim()
            ? { id: objectiveId, start: window.start, end: window.end }
            : undefined;
        const waiting = link ? { waitingObjectiveWindow: link } : {};
        if (task.blockedBy?.some((id) => open.has(id))) {
          if (open.has(task.id) || task.timebox?.target !== undefined) {
            untimed.push({
              source: SOURCE,
              taskId: task.id,
              title: task.subject,
              covers: false,
              ...waiting,
              obstacle: 'untracked',
              line: `- #${task.id} ${task.subject} (blocked)`,
            });
          }
          continue;
        }
        if (!box || !window) {
          if (OPEN.has(task.status)) untimed.push(untimedRecord(task, at));
          continue;
        }
        if (isDelegationActive(task) && OPEN.has(task.status)) {
          oneOffTimed.push({ ...untimedRecord(task, at), ...waiting });
          continue;
        }
        if (box.target !== undefined) {
          const runs = runsInWindow(task, window.counter);
          const base = { source: SOURCE, taskId: task.id, title: task.subject, covers: false };
          const focusRank = taskFocusRank(task, at);
          const wrapAt = wrapUpAt(task);
          if (wrapAt !== undefined && at < wrapAt) {
            standingEntries.push({
              focusRank,
              id: task.id,
              record: {
                ...base,
                ...waiting,
                dueAt: wrapAt,
                line: `- #${task.id} ${task.subject} (in_progress, wrap up by ${clock(wrapAt, box.zone)})`,
              },
            });
            continue;
          }
          if (wrapAt !== undefined) {
            standingEntries.push({
              focusRank,
              id: task.id,
              record: {
                ...base,
                ...waiting,
                due: true,
                deliveryKey: JSON.stringify([task.id, window.end, 'wrapup', task.startedAt]),
                progress: `${window.counter} ${runs} wrapup ${task.startedAt}`,
                line: `- #${task.id} ${task.subject} (in_progress, over its ${ROUTINE_RUN_LIMIT_LABEL} limit)`,
                prompt: `Wrap up standing task #${task.id} now: its ${ROUTINE_RUN_LIMIT_LABEL} run limit ended at ${clock(wrapAt, box.zone)}. Finish and mark it completed, or mark it failed with what is left. (${task.subject})`,
              },
            });
            continue;
          }
          const isDue = runs < box.target;
          standingEntries.push({
            focusRank,
            id: task.id,
            record: {
              ...base,
              due: isDue,
              dueSince: window.start,
              dueAt: window.end,
              deliveryKey: JSON.stringify([task.id, window.end, runs, box.target]),
              ...(link ? { linkedObjectiveWindow: link } : {}),
              progress: `${window.counter} ${runs}`,
              line: `- #${task.id} ${task.subject} (${runs}/${box.target} this window)${task.status === 'failed' ? ' (last run failed)' : ''}${focusRank !== undefined ? ' [focused]' : ''}`,
              prompt: `Run standing task #${task.id} within ${ROUTINE_RUN_LIMIT_LABEL} if unblocked: mark it in_progress, do the work, then mark it completed. (${task.subject})`,
            },
          });
          continue;
        }
        if (!OPEN.has(task.status)) continue;
        const bucket = timeboxBucket(box, window, at);
        const soonAt = timeboxSoonAt(box, window);
        const dueAt = bucket === 'today' || bucket === 'later' ? soonAt : bucket === 'soon' ? window.end : undefined;
        oneOffTimed.push({
          source: SOURCE,
          taskId: task.id,
          title: task.subject,
          covers: false,
          deliveryKey: JSON.stringify([task.id, window.end, bucket]),
          due: bucket === 'overrun' || bucket === 'soon',
          ...(dueAt !== undefined ? { dueAt } : {}),
          progress: `${window.counter} ${bucket}`,
          line: `- #${task.id} ${task.subject} (timebox #${window.counter}, ${bucket})`,
          prompt: `Review task #${task.id} (${task.subject}): finish it if unblocked, mark it failed, or adjust its timebox.`,
        });
      }
      standingEntries.sort((left, right) => {
        const leftFocused = left.focusRank !== undefined ? 0 : 1;
        const rightFocused = right.focusRank !== undefined ? 0 : 1;
        if (leftFocused !== rightFocused) return leftFocused - rightFocused;
        if (left.focusRank !== undefined && right.focusRank !== undefined && left.focusRank !== right.focusRank) {
          return left.focusRank - right.focusRank;
        }
        return left.id - right.id;
      });
      // Stable sort: stale first, otherwise task order.
      const summaries = untimed.toSorted((left, right) => Number(right.due === true) - Number(left.due === true));
      return [...standingEntries.map((entry) => entry.record), ...oneOffTimed, ...summaries];
    },
    async readState(): Promise<WakeProviderState> {
      const doc = options.document?.();
      const tasks = doc ? doc.tasks : options.tasks();
      const coverageState = options.coverage?.(tasks);
      if (coverageState) return coverageState;
      const currentProfileKey = options.profileKey?.();
      const sig = standingSignature(tasks);
      const coverage = doc?.routineCoverage;
      const coverageMatches = Boolean(
        currentProfileKey &&
        coverage &&
        coverage.profileKey === currentProfileKey &&
        coverage.standingSignature === sig,
      );
      const coverageSufficient = coverageMatches && coverage!.sufficient === true;
      if (!coverageSufficient) {
        return {
          fallbackCovered: false,
          setup: {
            key: `${currentProfileKey ?? 'no-profile'}|${sig}|${coverageMatches ? 'insufficient' : 'unreconciled'}`,
            lines: [
              'Review all tasks.reviewStanding() pages for the final reviewToken. Reuse equivalent standing tasks. Add daily standing tasks only for applied playbook gaps. Never create Calendar events for untimed routines.',
              'Confirm with tasks.upsert(items, { reconcile: { sufficient: true, reviewToken } }).',
            ],
          },
        };
      }
      const hasStanding = tasks.some((task) => task.status !== DELETED_STATUS && task.timebox?.target !== undefined);
      return { fallbackCovered: hasStanding };
    },
  };
}
