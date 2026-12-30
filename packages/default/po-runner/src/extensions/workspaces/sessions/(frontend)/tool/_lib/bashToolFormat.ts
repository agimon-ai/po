/**
 * Pure view logic for the bash tool card, shared by the web and native halves.
 * Every input is the wire JSON of a tool_execution frame.
 */

import type { RunnerRunView } from '../../../../../../types/webRunners';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

const ELLIPSIS = '…';
/** Spaced so the join never glues two words into one unreadable token. */
const GAP = ' … ';
/** Wide enough to keep a realistic command intact, short enough to stay on a few rows. */
const MAX_COMMAND_LENGTH = 160;
/** Lines of log kept in the collapsed result, before the card is expanded. */
const COLLAPSED_TAIL_LINES = 12;
/** Live output is unbounded while a command runs, so the running state keeps only a window. */
const STREAM_TAIL_LINES = 12;
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB;
/** The user's home on the two platforms the runner ships for; the browser cannot ask the OS. */
const HOME_PATH = /(?<![\w.-])(?:\/Users|\/home)\/[^/\s]+(?=\/|\s|$)/g;

/** The bash tool's arguments as the frame carries them (src/schemas/bashTool.ts). */
export interface BashCallArgs {
  command?: unknown;
  timeout?: unknown;
  background?: unknown;
  interactive?: unknown;
  name?: unknown;
}

/** Scalar and sequence result details, read only by the renderers. */
export interface BashResultDetails {
  id?: string;
  runner?: string;
  exitCode?: number | null;
  logPath?: string;
  fileSize?: number;
  lines?: number;
  timedOut?: boolean;
  promoted?: boolean;
  reason?: string;
  tail?: string;
  tailLines?: number;
  sequenceId?: string;
  stages?: Array<{ index: number; state: string; logPath?: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrows the result details to the fields the card reads; anything else is ignored. */
export function bashResultDetails(details: unknown): BashResultDetails {
  if (!isRecord(details)) return {};
  const out: BashResultDetails = {};
  if (typeof details.id === 'string') out.id = details.id;
  if (typeof details.runner === 'string') out.runner = details.runner;
  if (typeof details.exitCode === 'number' || details.exitCode === null) out.exitCode = details.exitCode;
  if (typeof details.logPath === 'string') out.logPath = details.logPath;
  if (typeof details.fileSize === 'number') out.fileSize = details.fileSize;
  if (typeof details.lines === 'number') out.lines = details.lines;
  if (details.timedOut === true) out.timedOut = true;
  if (details.promoted === true) out.promoted = true;
  if (typeof details.reason === 'string') out.reason = details.reason;
  if (typeof details.tail === 'string') out.tail = details.tail;
  if (typeof details.tailLines === 'number') out.tailLines = details.tailLines;
  if (typeof details.sequenceId === 'string') {
    out.sequenceId = details.sequenceId;
    if (Array.isArray(details.stages)) {
      out.stages = details.stages.flatMap((stage) => {
        if (
          !isRecord(stage) ||
          !Number.isInteger(stage.index) ||
          Number(stage.index) < 0 ||
          typeof stage.state !== 'string'
        )
          return [];
        return [
          {
            index: Number(stage.index),
            state: stage.state,
            ...(typeof stage.logPath === 'string' ? { logPath: stage.logPath } : {}),
          },
        ];
      });
    }
  }
  return out;
}

/** Shorten home paths to keep long commands from wrapping onto extra rows. */
export function abbreviateHome(text: string): string {
  return text.replace(HOME_PATH, '~');
}

/** Collapse a heredoc or multi-line script to one scannable line plus a count. */
export function collapseCommand(command: string, t?: Translate): string {
  const lines = command
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const first = lines[0] ?? '';
  return lines.length > 1
    ? (t?.('runner.ui.commandMoreLines', '{command} … +{count} lines', { command: first, count: lines.length - 1 }) ??
        `${first} ${ELLIPSIS} +${lines.length - 1} lines`)
    : first;
}

/** Drop the middle rather than the end, so a long pipeline keeps both its source and its sink. */
export function truncateMiddle(text: string, max: number = MAX_COMMAND_LENGTH): string {
  if (text.length <= max) return text;
  const keep = max - GAP.length;
  const head = Math.ceil(keep / 2);
  let start = text.slice(0, head);
  let end = text.slice(text.length - (keep - head));

  // Snap both cuts to a token boundary, so neither side ends mid-word. Each is
  // only moved when a boundary exists in the half nearest the cut, otherwise a
  // single long argument would swallow the whole budget.
  const lastSpace = start.lastIndexOf(' ');
  if (lastSpace > start.length / 2) start = start.slice(0, lastSpace);
  const firstSpace = end.indexOf(' ');
  if (firstSpace >= 0 && firstSpace < end.length / 2) end = end.slice(firstSpace + 1);

  return `${start}${GAP}${end}`;
}

/** Arrays are separate commands; the expanded body keeps their boundaries visible. */
export function bashCommandText(command: unknown): string {
  if (typeof command === 'string') return command;
  return Array.isArray(command) && command.every((entry) => typeof entry === 'string') ? command.join('\n\n') : '';
}

export function formatBashCommand(command: unknown, t?: Translate): string {
  const text = bashCommandText(command);
  if (text.length === 0) return '';
  const first = Array.isArray(command) ? bashCommandText(command[0]) : text;
  const suffix =
    Array.isArray(command) && command.length > 1
      ? (t?.('runner.ui.moreCommands', ' … +{count} commands', { count: command.length - 1 }) ??
        ` ${ELLIPSIS} +${command.length - 1} commands`)
      : '';
  return truncateMiddle(`${abbreviateHome(collapseCommand(first, t))}${suffix}`);
}

/** Modifiers worth seeing at a glance, in the widget's `·` idiom. */
export function formatBashFlags(args: BashCallArgs): string[] {
  const flags: string[] = [];
  if (args.background === true) flags.push('bg');
  if (args.interactive === true) flags.push('tty');
  if (typeof args.timeout === 'number') flags.push(`${args.timeout}s`);
  if (typeof args.name === 'string' && args.name.length > 0) flags.push(args.name);
  return flags;
}

/** Human-readable byte count, matching how pi reports output sizes. */
export function formatSize(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} B`;
  if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

/** The metadata footer, collapsed from five lines to one. */
export function formatResultSummary(details: BashResultDetails, t?: Translate): string {
  const parts: string[] = [];
  if (details.lines !== undefined)
    parts.push(
      t?.('runner.ui.lineCount', '{count} lines', { count: details.lines.toLocaleString('en-US') }) ??
        `${details.lines.toLocaleString('en-US')} lines`,
    );
  if (details.fileSize !== undefined) parts.push(formatSize(details.fileSize));
  if (details.runner !== undefined) parts.push(details.runner);
  return parts.join(' · ');
}

/** Last `max` lines, so a chatty command cannot push the transcript off screen. */
function lastLines(text: string, max: number): string[] {
  const all = text.split('\n');
  while (all.length > 0 && all[all.length - 1]?.trim() === '') all.pop();
  return all.length <= max ? all : all.slice(-max);
}

export type BashStatusTone = 'running' | 'ok' | 'error' | 'background';

export interface BashStatusLine {
  glyph: string;
  tone: BashStatusTone;
  text: string;
}

/** What the result body shows: the log lines, then the one-line status under them. */
export interface BashResultView {
  lines: string[];
  status: BashStatusLine | null;
  /** Lines the collapsed view is hiding, so the card can say so. */
  hidden: number;
}

export interface BashResultInput {
  details: unknown;
  /** The result's text blocks joined, all a thrown failure leaves behind. */
  output: string;
  expanded: boolean;
  isPartial: boolean;
  isError: boolean;
}

export function bashResultView(input: BashResultInput, t?: Translate): BashResultView {
  const details = bashResultDetails(input.details);
  const logs = (details.stages ?? []).flatMap((stage) =>
    stage.logPath === undefined
      ? []
      : [
          t?.('runner.ui.stageLog', 'stage {index} · {state} · {path}', {
            index: stage.index + 1,
            state: stage.state,
            path: stage.logPath,
          }) ?? `stage ${stage.index + 1} · ${stage.state} · ${stage.logPath}`,
        ],
  );

  // Running. A sequence may already name stage logs; streamed text still needs
  // its own bound because it grows while the current command runs.
  if (input.isPartial) {
    return {
      lines: [...logs, ...lastLines(input.output, STREAM_TAIL_LINES)],
      status: { glyph: '◐', tone: 'running', text: t?.('runner.ui.running', 'running') ?? 'running' },
      hidden: 0,
    };
  }

  // Scalar failures may have only error text. Sequence failures retain their
  // manifest and final excerpt, without displaying earlier commands' output.
  if (input.isError) {
    const all = lastLines(
      details.sequenceId === undefined ? input.output : (details.tail ?? input.output),
      Number.MAX_SAFE_INTEGER,
    );
    const lines = [...logs, ...(input.expanded ? all : all.slice(-COLLAPSED_TAIL_LINES))];
    const summary = formatResultSummary(details, t);
    return {
      lines,
      status: {
        glyph: '✗',
        tone: 'error',
        text: summary.length > 0 ? summary : (t?.('runner.ui.failed', 'failed') ?? 'failed'),
      },
      hidden: Math.max(0, all.length + logs.length - lines.length),
    };
  }

  if (details.promoted === true) {
    const label = details.runner ?? details.id ?? 'runner';
    const suffix = details.id === undefined ? '' : ` · ${details.id}`;
    return {
      lines: logs,
      status: {
        glyph: '●',
        tone: 'background',
        text:
          t?.('runner.ui.backgroundStatus', '{label}{suffix} · background', { label, suffix }) ??
          `${label}${suffix} · background`,
      },
      hidden: 0,
    };
  }

  const all = lastLines(
    details.tail ?? (details.sequenceId === undefined ? '' : input.output),
    Number.MAX_SAFE_INTEGER,
  );
  const lines = [...logs, ...(input.expanded ? all : all.slice(-COLLAPSED_TAIL_LINES))];
  // An absent exit code means the runner never reported one, which is not a failure.
  const exited = details.exitCode !== undefined && details.exitCode !== null;
  const failed = details.timedOut === true || (exited && details.exitCode !== 0);

  const meta: string[] = [];
  if (details.timedOut === true) meta.push(t?.('runner.ui.timedOut', 'timed out') ?? 'timed out');
  else if (failed)
    meta.push(t?.('runner.ui.exitCode', 'exit {code}', { code: details.exitCode ?? '' }) ?? `exit ${details.exitCode}`);
  const summary = formatResultSummary(details, t);
  if (summary.length > 0) meta.push(summary);

  const text =
    meta.length > 0
      ? meta.join(' · ')
      : failed
        ? (t?.('runner.ui.failed', 'failed') ?? 'failed')
        : lines.length === 0
          ? (t?.('runner.ui.done', 'done') ?? 'done')
          : '';
  return {
    lines,
    status: text.length > 0 ? { glyph: failed ? '✗' : '✓', tone: failed ? 'error' : 'ok', text } : null,
    hidden: Math.max(0, all.length + logs.length - lines.length),
  };
}

/** The tones a promoted run's card can wear; each is a StatusTone on both component libraries. */
export type BashBackgroundTone = 'info' | 'running' | 'ok' | 'neutral' | 'error';

/**
 * A promoted command's outcome, read from the runner the channel reports
 * rather than from the tool call, which returned when the run went to the
 * background. The card never reads Completed while the runner still runs.
 */
export function backgroundOutcome(
  run: RunnerRunView | undefined,
  t?: Translate,
): { tone: BashBackgroundTone; badge: string } {
  if (run === undefined)
    return { tone: 'info', badge: t?.('runner.ui.inBackground', 'In background') ?? 'In background' };
  if (run.exit === undefined)
    return { tone: 'running', badge: t?.('runner.ui.inBackground', 'In background') ?? 'In background' };
  const { reason, code } = run.exit;
  const exit = code === null ? '' : (t?.('runner.ui.exitSuffix', ' · exit {code}', { code }) ?? ` · exit ${code}`);
  if (reason === 'completed')
    return { tone: 'ok', badge: t?.('runner.ui.completedExit', 'Completed{exit}', { exit }) ?? `Completed${exit}` };
  if (reason === 'stopped') return { tone: 'neutral', badge: t?.('runner.ui.stoppedLabel', 'Stopped') ?? 'Stopped' };
  return { tone: 'error', badge: t?.('runner.ui.failedExit', 'Failed{exit}', { exit }) ?? `Failed${exit}` };
}
