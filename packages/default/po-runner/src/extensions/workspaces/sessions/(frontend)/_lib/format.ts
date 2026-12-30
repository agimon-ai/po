type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

import type { RunnerApiErrorCode } from '../../../../../types/webRunnerLog';
import type { RunnerRunView } from '../../../../../types/webRunners';

/**
 * The words for a runner route's refusal, chosen by its stable code so they
 * translate. No code (an older hub, the transport) keeps the sentence given.
 */
export function runnerApiErrorText(code: RunnerApiErrorCode | undefined, fallback: string, t: Translate): string {
  switch (code) {
    case 'unavailable':
      return t('runner.error.unavailable', 'Subprocess supervision is unavailable on this host.');
    case 'not_found':
      return t('runner.error.notFound', 'This runner is no longer in this session.');
    case 'not_attachable':
      return t('runner.error.notAttachable', 'This runner has no terminal to attach to.');
    case 'bad_offset':
      return t('runner.error.badOffset', 'The log was asked for from an invalid position.');
    case 'no_output':
      return t('runner.error.noOutput', 'This runner has no readable output yet.');
    case 'bad_input':
      return t('runner.error.badInput', 'There was no text to send.');
    case 'input_too_large':
      return t('runner.error.inputTooLarge', 'That is more input than a terminal takes at once.');
    case 'input_rejected':
      return t('runner.error.inputRejected', 'The runner did not take the input.');
    case undefined:
      return fallback;
  }
}

/**
 * Local copy of the runtime's formatUptime (src/services/bashResult/index.ts):
 * the web plugin may reach only src/types, so the one helper it needs lives here.
 */
export function formatRunnerUptime(startedAt: string, now: number, t?: Translate): string {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return t?.('runner.ui.unknownUptime', 'unknown') ?? 'unknown';
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** A bounded log view: what to render, and what the bound left out. */
export interface LogView {
  lines: string[];
  /** Lines dropped off the top to stay within the bound. */
  hidden: number;
}

export interface LogViewOptions {
  /**
   * Drop the slice's last line because it is a fragment the follow stream will
   * deliver again, whole. Set only while following: a finished run's last line
   * may legitimately lack a newline, and dropping it would hide real output.
   */
  dropPartialTail?: boolean;
}

/**
 * The lines a log view shows: the slice's text, then whatever the follow
 * stream appended, bounded to the newest `max`.
 *
 * A log file ends with a newline, and the reader hands its text back with that
 * newline intact, so a naive split reports one blank line more than the file
 * has. Dropping exactly one trailing empty entry keeps the count the reader
 * sees equal to the count the server reported.
 */
export function logViewLines(
  text: string,
  appended: readonly string[],
  max: number,
  options: LogViewOptions = {},
): LogView {
  const split = text.split('\n');
  if (split.length > 0 && split[split.length - 1] === '') split.pop();
  if (options.dropPartialTail === true && split.length > 0) split.pop();
  const all = [...split, ...appended];
  const lines = all.slice(-max);
  return { lines, hidden: all.length - lines.length };
}

/**
 * Absolute 1-based numbers for a tail, counted back from the last line.
 *
 * A tail is contiguous, so only its end has to be known. Grep results are not
 * contiguous and carry their own numbers from the reader instead.
 */
export function tailLineNumbers(lastLineNumber: number, count: number): number[] {
  const first = Math.max(1, lastLineNumber - count + 1);
  return Array.from({ length: count }, (_, index) => first + index);
}

/**
 * Whether the view is actually following a growing log.
 *
 * Three things must hold: the reader asked to follow, no query is set (a
 * filtered view is a snapshot of the whole file, which a stream cannot
 * assemble a chunk at a time), and the runner is still writing. Without the
 * last one a finished run would claim to be tailing a file nothing will ever
 * append to.
 */
export function isFollowingLive(following: boolean, filtering: boolean, running: boolean): boolean {
  return following && !filtering && running;
}

/**
 * Whether asking for more lines can show older ones. A slice shorter than the
 * lines asked for was cut by the reader's byte cap, so asking for more would
 * return the same lines; past `maxLines` the route refuses. Either way the
 * panel offers the whole-file download instead.
 */
export function canLoadOlder(
  slice: { lineCount: number; totalLines: number } | undefined,
  requestedLines: number,
  filtering: boolean,
  maxLines: number,
): boolean {
  return (
    !filtering &&
    slice !== undefined &&
    slice.lineCount >= requestedLines &&
    slice.lineCount < slice.totalLines &&
    requestedLines < maxLines
  );
}

/**
 * A folder as the command bar names it: the session directory by its last
 * segment, a folder inside it relative to it, anything else as written.
 */
export function runnerFolderLabel(folder: string, sessionDirectory: string | undefined, t?: Translate): string {
  if (folder === '' || folder === sessionDirectory) {
    return sessionDirectory === undefined
      ? (t?.('runner.ui.sessionDirectory', 'session directory') ?? 'session directory')
      : (sessionDirectory.split('/').pop() ?? sessionDirectory);
  }
  if (sessionDirectory !== undefined && folder.startsWith(`${sessionDirectory}/`)) {
    return folder.slice(sessionDirectory.length + 1);
  }
  return folder;
}

/** The folders the picker offers past the session directory: those in use, then the one in effect. */
export function runnerFolders(
  inUse: readonly string[],
  current: string,
  sessionDirectory: string | undefined,
): string[] {
  const folders = new Set([...inUse, current]);
  folders.delete('');
  if (sessionDirectory !== undefined) folders.delete(sessionDirectory);
  return [...folders];
}

/**
 * Undoes iOS smart punctuation, which React Native cannot switch off: a shell
 * reads ‘hi’ as literal quotes and a long dash before port as no flag at all.
 */
export function plainPunctuation(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\u2014/g, '--');
}

/** The badge a run wears: its state while running, then how it ended. */
export function runnerBadge(
  run: RunnerRunView | undefined,
  t?: Translate,
): {
  tone: 'neutral' | 'running' | 'ok' | 'error';
  label: string;
} {
  if (run === undefined) return { tone: 'neutral', label: t?.('runner.ui.gone', 'gone') ?? 'gone' };
  if (run.state === 'running') return { tone: 'running', label: t?.('runner.ui.running', 'running') ?? 'running' };
  if (run.exit === undefined || run.exit.reason === 'stopped')
    return { tone: 'neutral', label: t?.('runner.ui.stopped', 'stopped') ?? 'stopped' };
  const clean = run.exit.reason === 'completed' && (run.exit.code === 0 || run.exit.code === null);
  return clean
    ? { tone: 'ok', label: t?.('runner.ui.done', 'done') ?? 'done' }
    : {
        tone: 'error',
        label:
          run.exit.reason === 'failed'
            ? (t?.('runner.ui.failed', 'failed') ?? 'failed')
            : run.exit.reason === 'timed_out'
              ? (t?.('runner.ui.timedOut', 'timed out') ?? 'timed out')
              : run.exit.reason === 'completed'
                ? run.exit.code !== null && run.exit.code !== 0
                  ? (t?.('runner.ui.exitCode', 'exit {code}', { code: run.exit.code }) ?? `exit ${run.exit.code}`)
                  : (t?.('runner.ui.completed', 'completed') ?? 'completed')
                : run.exit.reason === 'backend_lost'
                  ? (t?.('runner.ui.backendLost', 'backend lost') ?? 'backend lost')
                  : run.exit.reason === 'launcher_error'
                    ? (t?.('runner.ui.launcherError', 'launcher error') ?? 'launcher error')
                    : run.exit.reason === 'signaled'
                      ? (t?.('runner.ui.signaled', 'signaled') ?? 'signaled')
                      : String(run.exit.reason).replace('_', ' '),
      };
}

/**
 * Whether runnerBadge already shows the nonzero exit code (completed with nonzero code).
 * Callers like RunnerLogPanel use this to avoid repeating "exit N" beside the badge, while
 * keeping "failed" + "exit 1" intact.
 */
export function badgeCarriesExitCode(run: RunnerRunView | undefined): boolean {
  return (
    run !== undefined &&
    run.state !== 'running' &&
    run.exit !== undefined &&
    run.exit.reason === 'completed' &&
    run.exit.code !== null &&
    run.exit.code !== 0
  );
}

/** A run's dot says how it ended, so a failure stands out among finished ones. */
export const RUNNER_DOT_TONE: Readonly<
  Record<ReturnType<typeof runnerBadge>['tone'], 'yellow' | 'green' | 'red' | 'muted'>
> = {
  running: 'yellow',
  ok: 'green',
  error: 'red',
  neutral: 'muted',
};

/**
 * Whether a run opens on its terminal rather than its log: only an
 * interactive run that is still running has a pane to attach to. A finished
 * interactive run reopens its log, never a dead shell.
 */
export function opensTerminal(run: RunnerRunView): boolean {
  return run.interactive && run.state === 'running';
}

/** Finished runs the panel's picker shows before folding the rest behind a toggle. */
export const RECENT_FINISHED_PICKS = 6;

const timeOf = (iso: string): number => Date.parse(iso) || 0;

/**
 * The runners panel's picker: running first (newest started first), then failed and
 * finished runs (each newest ended first). Default selection prefers running[0], else
 * the newest non-running run across failed and finished. Finished (non-failed) runs
 * past RECENT_FINISHED_PICKS fold away behind the panel toggle while keeping any
 * selected finished run visible.
 */
export function runnerPicks(
  runs: readonly RunnerRunView[],
  selectedId: string | undefined,
  showAll: boolean,
): {
  picks: RunnerRunView[];
  running: RunnerRunView[];
  failed: RunnerRunView[];
  finished: RunnerRunView[];
  recentFinished: RunnerRunView[];
  selected: RunnerRunView | undefined;
  /** Non-failed finished runs outside the latest few: what the toggle hides, or has revealed. */
  folded: number;
} {
  const running = runs
    .filter((run) => run.state === 'running')
    .sort((a, b) => timeOf(b.startedAt) - timeOf(a.startedAt));
  const nonRunning = runs
    .filter((run) => run.state !== 'running')
    .sort((a, b) => timeOf(b.exit?.finishedAt ?? b.startedAt) - timeOf(a.exit?.finishedAt ?? a.startedAt));
  const failed = nonRunning.filter((run) => runnerBadge(run).tone === 'error');
  const finished = nonRunning.filter((run) => runnerBadge(run).tone !== 'error');
  const ordered = [...running, ...nonRunning];
  const selected = ordered.find((run) => run.id === selectedId) ?? ordered[0];
  const recentFinished = finished.filter((run, index) => index < RECENT_FINISHED_PICKS || run === selected);
  return {
    picks: [...running, ...failed, ...(showAll ? finished : recentFinished)],
    running,
    failed,
    finished,
    recentFinished,
    selected,
    folded: finished.length - recentFinished.length,
  };
}
