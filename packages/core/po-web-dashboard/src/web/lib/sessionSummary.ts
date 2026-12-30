import { t } from '@agimon-ai/po-core/web';
import { clockText } from '@agimon-ai/po-web-components/text';

import type { SessionPhase } from '../../types/hub';

/** The rail's view of one session's attach state; offline means the page lost the hub. */
export type AttachPhase = 'offline' | 'connecting' | 'attached' | 'refused' | 'detached' | 'closed';

export interface StatusLineInput {
  attach: AttachPhase;
  phase: SessionPhase;
  /** ISO 8601 timestamp of the last phase change. */
  phaseSince: string;
  awaitingInput: boolean;
  everPrompted: boolean;
  backgroundWorkActive?: boolean | null;
  backgroundSince?: number;
  /** Set once any run finished; a settled session is not "fresh" even unprompted. */
  lastSettledAt?: string;
  /** Recorded by the hub but not running; opening it is what starts it. */
  dormant?: boolean;
  /** A line an extension published about background work it runs for the session. */
  activity?: { label: string; since?: string; tone?: 'running' | 'paused' | 'waiting' | 'failed' };
  /** Tool calls waiting for the person's approval. */
  pendingApprovals?: number;
}

/** The ageing part of a status line: "<label> · <elapsed since>". */
export interface StatusClock {
  label: string;
  since: number;
}

/**
 * The clock a status line shows, or undefined when its copy does not age.
 *
 * It follows sessionStatusLine's priority, so a refused, dormant, or asking
 * session never shows a running clock.
 */
export function sessionStatusClock(input: StatusLineInput): StatusClock | undefined {
  if (input.attach === 'refused' || input.dormant === true || input.awaitingInput || (input.pendingApprovals ?? 0) > 0)
    return undefined;
  if (input.phase !== 'idle') {
    const since = Date.parse(input.phaseSince);
    return Number.isFinite(since) ? { label: t('webDashboard.status.running', 'running'), since } : undefined;
  }
  if (input.backgroundSince !== undefined && input.activity?.tone !== 'paused' && input.activity?.tone !== 'failed')
    return { label: t('webDashboard.status.background', 'background'), since: input.backgroundSince };
  if (input.backgroundWorkActive === true || input.activity?.since === undefined) return undefined;
  const since = Date.parse(input.activity.since);
  return Number.isFinite(since) ? { label: input.activity.label, since } : undefined;
}

/** Whether the status line reads as running, by sessionStatusLine's priority: a display fact, never a permission. */
export function sessionIsRunning(input: StatusLineInput): boolean {
  if (input.attach === 'refused' || input.awaitingInput || (input.pendingApprovals ?? 0) > 0 || input.dormant === true)
    return false;
  if (input.phase !== 'idle') return true;
  if (input.activity !== undefined && input.activity.since === undefined) return false;
  return input.backgroundWorkActive === true && input.backgroundSince === undefined;
}
/**
 * The one mapping from session facts to the rail's status copy.
 *
 * Priority order: a refusal outranks everything because nothing else the card
 * says can be trusted while another client holds the session; a question to
 * the user outranks "running" because the run is blocked on them.
 */
export function sessionStatusLine(input: StatusLineInput, now: number): string {
  if (input.attach === 'refused') return t('webDashboard.status.anotherCockpit', 'another cockpit holds this session');
  if (input.awaitingInput && input.dormant !== true)
    return t('webDashboard.status.waitingForInput', 'waiting for your input');
  // Below a question, which blocks the run, and above the clock: the agent keeps working meanwhile.
  const approvals = input.pendingApprovals ?? 0;
  if (approvals > 0)
    return t('webDashboard.status.waitingForApproval', 'waiting for approval · {count}', { count: approvals });
  // Durable approvals remain actionable while phase fields are only dormant defaults.
  if (input.dormant === true) return t('webDashboard.status.idle', 'idle');
  const clock = sessionStatusClock(input);
  if (clock !== undefined) return clockText(clock, now);
  // Without a clock the line shows no duration, so a card can show its age instead.
  if (input.phase !== 'idle') return t('webDashboard.status.running', 'running');
  if (input.activity?.tone === 'paused' || (input.backgroundSince !== undefined && input.activity?.tone === 'failed'))
    return input.activity.label;
  if (input.backgroundWorkActive === true) return t('webDashboard.status.running', 'running');
  // Background work outranks the idle copy: an agent waiting on a workflow is not "done".
  if (input.activity !== undefined) return input.activity.label;
  if (input.backgroundWorkActive === null) return t('webDashboard.status.statusUnavailable', 'status unavailable');
  // Legacy history can be unavailable: false is not proof that nothing was sent.
  if (!input.everPrompted && input.lastSettledAt === undefined)
    return t('webDashboard.status.readyWhenYouAre', 'ready when you are');
  return t('webDashboard.status.doneWaiting', 'done');
}

/** Sessions counted as running by the rail header and the top bar chip. */
export function runningCount(phases: Iterable<SessionPhase>): number {
  let count = 0;
  for (const phase of phases) if (phase !== 'idle') count += 1;
  return count;
}

/** Two letters standing in for a persona avatar: the first letters of two words, or one word's first two. */
export function personaInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const letters = words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : (words[0]?.slice(0, 2) ?? '');
  return letters.toUpperCase() || 'DP';
}

/** Shortens a home-rooted cwd the way a shell prompt would. */
export function abbreviateCwd(cwd: string): string {
  const match = /^\/(?:Users|home)\/[^/]+/u.exec(cwd);
  if (!match) return cwd;
  return `~${cwd.slice(match[0].length)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Summaries are JSON wire values; object key insertion order is not meaningful. */
export function summaryValueEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => summaryValueEqual(value, right[index]))
    );
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && summaryValueEqual(left[key], right[key]))
  );
}
