/**
 * One child deadline, shared by delegations and awaited inline runs: a wrap-up notice up to three minutes before it, and what
 * the launcher hears once it passes. That is the child's work so far and how to continue the same run, so a timeout
 * hands back what was done instead of discarding it, and the next step resumes rather than starts over.
 */

import type { PoChildSessionSender } from '@agimon-ai/po-core/childSession';

import { formatNativeRunTranscript } from '../statusViews';

// Long enough for a thinking model to finish its current turn, read the notice and still answer: a steer only lands
// after the turn in progress and its tools end.
const WARNING_MAX_LEAD_MS = 3 * 60 * 1000;
const WARNING_FRACTION = 1 / 3;
/** Transcript entries read at the deadline, and the rendered lines kept of them. */
export const DEADLINE_TRANSCRIPT_ENTRIES = 40;
const DEADLINE_TRANSCRIPT_LINES = 60;

/** Po's own deadline notice: neither the person nor the main agent wrote it. */
export const DEADLINE_SENDER: PoChildSessionSender = { kind: 'system', name: 'Po' };

/** When to warn a child before its deadline, and what to tell it. */
export function deadlineWarning(timeoutMs: number): { leadMs: number; text: string } {
  const leadMs = Math.min(WARNING_MAX_LEAD_MS, Math.max(1, Math.floor(timeoutMs * WARNING_FRACTION)));
  const seconds = Math.max(1, Math.ceil(leadMs / 1000));
  return {
    leadMs,
    text: `This delegation will time out in about ${seconds} second${seconds === 1 ? '' : 's'}. Finish your current step, start no new exploration, and return a concise result before the deadline. If you cannot finish, return verified findings and blockers immediately.`,
  };
}

/** How the timed-out run was launched, and whether this host can give a finished run new input. */
export interface TimedOutRunKind {
  readonly mode: 'background' | 'awaited';
  readonly canResume: boolean;
}

function continueHint(runId: string, kind: TimedOutRunKind): string {
  if (!kind.canResume)
    return 'This host cannot resume finished runs: start a new run and pass it the work so far below in its task.';
  if (kind.mode === 'awaited')
    return `Continue this run instead of starting a new one: team.run({ resumeRunId: "${runId}", task: "<next step>" }) resumes it with everything it already did.`;
  return `Continue this run instead of starting a new one: team.steer({ id: "${runId}", message: "<next step>" }) resumes it with everything it already did (without code mode: subagent({"action":"steer","id":"${runId}","message":"<next step>"})).`;
}

/** What a launcher reports for a run stopped at its deadline: how to continue it, and its transcript tail. */
export function timedOutResult(
  runId: string,
  timeoutMs: number,
  entries: readonly unknown[] | undefined,
  kind: TimedOutRunKind,
): { error: string; output?: string } {
  const error = `Timed out after ${timeoutMs}ms. ${continueHint(runId, kind)}`;
  if (!entries?.length) return { error };
  return {
    error,
    output: `Work so far, from the run's transcript:\n${formatNativeRunTranscript(entries, DEADLINE_TRANSCRIPT_LINES)}`,
  };
}
