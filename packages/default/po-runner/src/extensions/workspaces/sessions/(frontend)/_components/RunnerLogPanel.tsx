import { useLocale, useT, t as translate } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AnsiLine,
  ansiSpans,
  Button,
  ChevronDownIcon,
  CloseIcon,
  EmptyState,
  Input,
  LoadingState,
  SearchIcon,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { DEFAULT_LINES, MAX_LINES } from '../../../../../constants/runnerLogApi';
import type { RunnerLogErrorKind, RunnerLogResponse } from '../../../../../types/webRunnerLog';
import type { RunnerRunView } from '../../../../../types/webRunners';
import {
  badgeCarriesExitCode,
  canLoadOlder,
  formatRunnerUptime,
  isFollowingLive,
  logViewLines,
  runnerBadge,
  tailLineNumbers,
  runnerApiErrorText,
} from '../_lib/format';
import { runnerRunRequest } from '../_lib/launchLine';
import { downloadRunnerLog, fetchRunnerLog, followRunnerLog } from '../_lib/logApi';
import { requestRunnerStart, requestRunnerStop, runners } from '../_lib/runnersStore';
import { RunnerStopButton } from './RunnerStopButton';

/** The tab id doubles as the URL segment, so it stays plain and unique across plugins. */
const TAB_ID_PREFIX = 'runner-log-';
/** Lines held in the view; a follow that ran all day must not grow without bound. */
const MAX_VIEW_LINES = 2000;
/** Context lines each side of a match, the same either-side window grep would use. */
const CONTEXT_LINES = 2;
/** A query is typed a character at a time; each one costs a whole-file read on the hub. */
const SEARCH_DEBOUNCE_MS = 200;
/** How close to the bottom still counts as "at the bottom" for following. */
const NEAR_BOTTOM_PX = 24;
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB;
/** How long "Copied" stays before the button reads "Copy" again. */
const COPIED_MS = 1500;

/** The temporary tab for one runner's log; the host keeps this panel while the tab is open. */
export function runnerLogTab(run: RunnerRunView): TransientTab {
  const t = translate;
  const runId = run.id;
  return {
    id: `${TAB_ID_PREFIX}${runId}`,
    label: t('runner.ui.logTab', 'log · {name}', { name: run.name }),
    panel: (props: WebPluginSlotProps) => <RunnerLogPanel {...props} runId={runId} />,
  };
}

function formatSize(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} B`;
  if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

/** Whether one line is a match rather than the context printed around one. */
function isMatch(line: string, needle: string, ignoreCase: boolean): boolean {
  if (needle === '') return false;
  return ignoreCase ? line.toLowerCase().includes(needle.toLowerCase()) : line.includes(needle);
}

/**
 * One rendered log line: its number, whether it matched, and the text.
 *
 * A row per line rather than one block of joined text. The block form re-parsed
 * every line's escapes whenever a single line arrived, because the parse was
 * keyed on the joined string; keyed by line number instead, an append only
 * costs the line that appended.
 */
function LogRow({
  number,
  line,
  matched,
  dimmed,
}: {
  number: number | undefined;
  line: string;
  matched: boolean;
  /** Context around a match, printed quieter than the match itself. */
  dimmed: boolean;
}) {
  return (
    <div data-testid="runner-log-row" data-matched={matched} className="flex min-w-0 gap-2">
      {number === undefined ? null : (
        <span className="w-12 shrink-0 select-none text-right font-mono text-sm leading-relaxed text-po-faint">
          {number}
        </span>
      )}
      <span
        aria-hidden
        className={`w-4 shrink-0 select-none font-mono text-sm leading-relaxed ${matched ? 'text-po-yellow' : 'text-po-faint'}`}
      >
        {matched ? '>>' : ''}
      </span>
      <AnsiLine
        line={line}
        className={`min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-sm leading-relaxed ${
          dimmed ? 'text-po-dim' : 'text-po-text'
        }`}
      />
    </div>
  );
}

/**
 * One runner's log: the bounded tail, following while the runner writes, and
 * a grep over the whole file when the reader types a query.
 *
 * Search is not find-next. The reader matches a literal substring and answers
 * with the matching lines and their context, so a query replaces the view
 * rather than moving a cursor through it, and following pauses while one is
 * set because a filtered view is a snapshot of a file that is still growing.
 */
export function RunnerLogPanel({
  sessionId,
  canInteract: rawCanInteract,
  runId,
  sendSessionFrame,
  onTerminal,
}: WebPluginSlotProps & {
  runId: string;
  /** Returns an embedded view to the runner's live terminal; absent for a runner without one. */
  onTerminal?: () => void;
}) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const locale = useLocale();
  const { runs, stopRequested, stopFailure } = useStore(runners.store, (state) => runners.select(state, sessionId));
  const run = runs.find((candidate) => candidate.id === runId);
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const [ignoreCase, setIgnoreCase] = useState(false);
  const [context, setContext] = useState(CONTEXT_LINES);
  const [following, setFollowing] = useState(true);
  const [slice, setSlice] = useState<RunnerLogResponse | undefined>(undefined);
  const [cursor, setCursor] = useState<{ offset: number; generation?: string }>();
  const [streamIncomplete, setStreamIncomplete] = useState(false);
  const [streamTruncated, setStreamTruncated] = useState(false);
  const [appended, setAppended] = useState<string[]>([]);
  /** How far the stream has read, so the size shown grows with the lines instead of staying at the first read. */
  const [followedBytes, setFollowedBytes] = useState(0);
  const [error, setError] = useState<{ message: string; kind: RunnerLogErrorKind } | undefined>(undefined);
  /** Bumped by "Try again" so the read runs once more with the same question. */
  const [attempt, setAttempt] = useState(0);
  /** Lines the tail asks for; "Load older lines" raises it up to the route's ceiling. */
  const [requestedLines, setRequestedLines] = useState(DEFAULT_LINES);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  /** A failed copy or download, said once under the toolbar rather than lost. */
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  /** False once the reader scrolls up: following must not yank them back down. */
  const [pinned, setPinned] = useState(true);
  /** A long command would eat a phone screen, so it starts as one truncated line. */
  const [commandOpen, setCommandOpen] = useState(false);
  const bottom = useRef<HTMLDivElement | null>(null);
  const body = useRef<HTMLDivElement | null>(null);

  const filtering = query !== '';
  const live = isFollowingLive(following, filtering, slice?.running === true);

  // Typing is not a question yet. Reading the log costs a whole-file scan on
  // the hub, so the question is asked once the reader stops typing.
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const load = useCallback(
    (signal: AbortSignal) => {
      if (sessionId === null) return;
      const params = filtering ? { grep: query, ignoreCase, contextLines: context } : { lines: requestedLines };
      void fetchRunnerLog(sessionId, runId, params, signal).then((result) => {
        if (signal.aborted) return;
        if ('error' in result) {
          if (result.error !== '')
            setError({
              message: runnerApiErrorText(result.code, result.error, translate),
              kind: result.kind,
            });
          return;
        }
        setError(undefined);
        setAppended([]);
        setFollowedBytes(0);
        setStreamIncomplete(false);
        setStreamTruncated(false);
        setSlice(result.slice);
        setCursor({ offset: result.slice.completeBytes, generation: result.slice.generation });
      });
    },
    [sessionId, runId, filtering, query, ignoreCase, context, requestedLines],
  );

  // Re-read whenever the question changes. A query is debounced above, so the
  // in-flight request for the previous one is abandoned only on a real change.
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
    // attempt re-runs the same read on "Try again".
  }, [load, attempt]);

  useEffect(() => {
    if (!live || sessionId === null || cursor === undefined) return;
    const follow = followRunnerLog(
      sessionId,
      runId,
      cursor.offset,
      {
        onEvent: (event) => {
          if (event.reset) {
            setSlice(
              (current) =>
                current && {
                  ...current,
                  text: '',
                  totalLines: 0,
                  lineCount: 0,
                  fileSize: 0,
                  completeBytes: 0,
                  truncated: false,
                },
            );
            setStreamTruncated(false);
          }
          if (event.reset || event.lines.length > 0) {
            setAppended((current) => [...(event.reset ? [] : current), ...event.lines].slice(-MAX_VIEW_LINES));
          }
          if (event.truncated) setStreamTruncated(true);
          if (event.incomplete) setStreamIncomplete(true);
          if (typeof event.offset === 'number') setFollowedBytes(event.offset);
          if (event.ended === true) {
            setSlice(
              (current) =>
                current && {
                  ...current,
                  running: false,
                  ...(current.completeBytes < current.fileSize
                    ? { text: current.text.slice(0, current.text.lastIndexOf('\n') + 1).replace(/\n$/, '') }
                    : {}),
                },
            );
            setFollowing(false);
          }
        },
      },
      cursor.generation,
    );
    return () => follow.close();
  }, [live, sessionId, runId, cursor]);

  // A slice read mid-line ends in a fragment the stream will send again whole.
  const partialTail = slice !== undefined && slice.exists && slice.completeBytes < slice.fileSize;
  const viewCap = Math.min(Math.max(MAX_VIEW_LINES, requestedLines), MAX_LINES);
  const view = logViewLines(slice?.text ?? '', appended, viewCap, {
    dropPartialTail: live && partialTail,
  });
  const loadOlder = canLoadOlder(slice, requestedLines, filtering, MAX_LINES);
  /** The tail cannot reach further back: the byte cap or the line ceiling stopped it, so offer the whole file. */
  const tailCapped = !filtering && !loadOlder && slice !== undefined && slice.lineCount < slice.totalLines;
  const numbers = useMemo(() => {
    if (slice === undefined) return [];
    if (filtering) return slice.lineNumbers ?? [];
    const last = slice.totalLines + appended.length - (live && partialTail ? 1 : 0);
    return tailLineNumbers(last, view.lines.length);
  }, [slice, filtering, appended.length, live, partialTail, view.lines.length]);

  useEffect(() => {
    if (live && pinned) bottom.current?.scrollIntoView({ block: 'end' });
  }, [live, pinned, view.lines.length]);

  // Following is a promise to show the newest line, not a promise to drag the
  // reader there. Scrolling up is how they say they are reading something else.
  const onScroll = (): void => {
    const element = body.current;
    if (element === null) return;
    setPinned(element.scrollHeight - element.scrollTop - element.clientHeight <= NEAR_BOTTOM_PX);
  };

  const badge = runnerBadge(run, t);
  const stopping = run !== undefined && stopRequested.includes(run.id);
  const finished = run !== undefined && run.state !== 'running';

  const copy = (): void => {
    const text = view.lines
      .map((line) =>
        ansiSpans(line)
          .map((span) => span.text)
          .join(''),
      )
      .join('\n');
    if (navigator.clipboard?.writeText === undefined) return;
    navigator.clipboard.writeText(text).then(
      () => {
        setActionError(undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), COPIED_MS);
      },
      (cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)),
    );
  };

  const download = (): void => {
    if (sessionId === null) return;
    setDownloading(true);
    setActionError(undefined);
    downloadRunnerLog(sessionId, runId)
      .then(
        (blob) => {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = `${run?.name ?? runId}.log`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 0);
        },
        (cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)),
      )
      .finally(() => setDownloading(false));
  };

  return (
    <div data-testid="runner-log-panel" className="@container flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-po-border-soft px-3 py-2 @lg:h-11 @lg:flex-nowrap @lg:gap-2.5 @lg:px-6 @lg:py-0">
        <span
          data-testid="runner-log-name"
          // no-untranslated-jsx: ignore - process identifiers, not prose
          title={run ? `pid ${String(run.pid)} · ${run.backend}${run.interactive ? ' · tty' : ''}` : undefined}
          className="min-w-0 truncate text-base font-semibold text-po-hi"
        >
          {run?.name ?? runId}
        </span>
        <StatusBadge tone={badge.tone} size="md" data-testid="runner-log-state">
          {badge.label}
        </StatusBadge>
        {run?.exit?.code !== undefined && run.exit.code !== null && !badgeCarriesExitCode(run) ? (
          <span data-testid="runner-log-exit-code" className="shrink-0 text-sm text-po-dim">
            {t('runner.ui.exitCode', 'exit {code}', {
              code: String(run.exit.code),
            })}
          </span>
        ) : null}
        {run ? (
          <RunnerUptime run={run} />
        ) : (
          <span data-testid="runner-log-gone" className="text-sm text-po-dim">
            {t('runner.ui.noLongerListedItsLogStaysReadable', 'no longer listed; its log stays readable')}
          </span>
        )}
        <span className="min-w-0 flex-1" />
        {onTerminal ? (
          <Button variant="outline" size="sm" data-testid="runner-log-terminal" onClick={onTerminal}>
            {t('runner.ui.backToTerminalLabel', 'Back to terminal')}
          </Button>
        ) : null}
        {finished && sessionId !== null && canInteract ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="runner-log-rerun"
            aria-label={t('runner.ui.rerunName', 'Rerun {name}', {
              name: run.name,
            })}
            onClick={() => requestRunnerStart(sendSessionFrame, sessionId, runnerRunRequest(run.command, run.cwd))}
          >
            {t('runner.ui.rerunLabel', 'Rerun')}
          </Button>
        ) : null}
        {run !== undefined && run.state === 'running' && sessionId !== null && canInteract ? (
          <RunnerStopButton
            name={run.name}
            stopping={stopping}
            failed={run !== undefined && stopFailure?.runId === run.id}
            data-testid="runner-log-stop"
            onStop={() => requestRunnerStop(sendSessionFrame, sessionId, run.id)}
          />
        ) : null}
      </div>

      {run ? (
        // One chrome block with the toolbar below: no rule or padding of its own, so output keeps the height.
        <div className="shrink-0 px-3 pt-2 @lg:px-6">
          <div className="flex items-start gap-2 rounded-md bg-po-deep px-3 py-1">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span
                data-testid="runner-log-command"
                title={
                  commandOpen
                    ? undefined
                    : t('runner.ui.commandInDirectory', '{command}\nin {directory}', {
                        command: run.command,
                        directory: run.cwd,
                      })
                }
                className={`font-mono text-base text-po-hi ${commandOpen ? 'break-all' : 'truncate'}`}
              >
                <span aria-hidden className="select-none text-po-faint">
                  ${' '}
                </span>
                {run.command}
              </span>
              {commandOpen ? (
                <span className="break-all font-mono text-sm text-po-dim">
                  {t('runner.ui.inDirectory', 'in {directory}', {
                    directory: run.cwd,
                  })}
                </span>
              ) : null}
            </div>
            <Button
              variant="ghost"
              size="icon"
              data-testid="runner-log-command-toggle"
              aria-expanded={commandOpen}
              aria-label={
                commandOpen
                  ? t('runner.ui.collapseCommandLabel', 'Collapse command')
                  : t('runner.ui.expandCommandLabel', 'Expand command')
              }
              className="shrink-0 text-po-faint"
              onClick={() => setCommandOpen((open) => !open)}
            >
              <ChevronDownIcon
                className={commandOpen ? 'size-4 rotate-180 transition-transform' : 'size-4 transition-transform'}
              />
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-po-border-soft px-3 py-2 @lg:flex-nowrap @lg:gap-2.5 @lg:overflow-x-auto @lg:px-6">
        <span className="relative flex min-w-0 basis-full items-center @lg:w-72 @lg:shrink-0 @lg:basis-auto">
          <SearchIcon className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-po-faint" />
          <Input
            size="md"
            data-testid="runner-log-search"
            value={typed}
            placeholder={t('runner.ui.searchOutputLabel', 'Search output')}
            aria-label={t('runner.ui.searchOutputLabel', 'Search output')}
            onChange={(event) => setTyped(event.target.value)}
            className="w-full pl-8 pr-8"
          />
          {typed === '' ? null : (
            <Button
              variant="ghost"
              size="icon"
              data-testid="runner-log-search-clear"
              aria-label={t('runner.ui.clearSearchLabel', 'Clear search')}
              onClick={() => {
                setTyped('');
                setQuery('');
              }}
              className="absolute right-1.5"
            >
              <CloseIcon className="size-3.5" />
            </Button>
          )}
        </span>
        <Button
          className="shrink-0"
          variant={ignoreCase ? 'outline' : 'subtle'}
          size="sm"
          data-testid="runner-log-ignore-case"
          aria-pressed={!ignoreCase}
          title={t('runner.ui.matchRegardlessOfCase', 'match regardless of case')}
          onClick={() => setIgnoreCase((current) => !current)}
        >
          {t('runner.ui.matchCaseLabel', 'Match case')}
        </Button>
        {filtering ? (
          <Button
            className="shrink-0"
            variant={context > 0 ? 'subtle' : 'outline'}
            size="sm"
            data-testid="runner-log-context"
            title={t('runner.ui.linesOfContextKeptEitherSideOfAMatch', 'lines of context kept either side of a match')}
            onClick={() => setContext((current) => (current === 0 ? CONTEXT_LINES : 0))}
          >
            {t('runner.ui.contextLines', '± {count} lines', { count: context })}
          </Button>
        ) : null}
        <span className="hidden min-w-0 flex-1 @lg:block" />
        <span data-testid="runner-log-stats" className="min-w-0 flex-1 truncate text-sm text-po-dim @lg:flex-none">
          {slice === undefined
            ? error
              ? null
              : t('runner.ui.readingProgress', 'reading…')
            : filtering
              ? t('runner.ui.matchingLines', '{count} matching of {total} lines', {
                  count: String(slice.lineCount),
                  total: slice.totalLines.toLocaleString(locale),
                })
              : live
                ? t('runner.ui.tailingLines', 'Tailing last {count} of {total} lines', {
                    count: String(view.lines.length),
                    total: (slice.totalLines + (live ? appended.length : 0)).toLocaleString(locale),
                  })
                : tailCapped
                  ? t('runner.ui.showingNewestLines', 'Showing newest {count} of {total} lines', {
                      count: String(slice.lineCount),
                      total: slice.totalLines.toLocaleString(locale),
                    })
                  : t('runner.ui.showingLines', 'Showing last {count} of {total} lines', {
                      count: String(view.lines.length),
                      total: (slice.totalLines + (live ? appended.length : 0)).toLocaleString(locale),
                    })}
          {view.hidden > 0
            ? t('runner.ui.olderHidden', ' · {count} older hidden', {
                count: view.hidden.toLocaleString(locale),
              })
            : ''}
          {slice?.truncated === true
            ? t('runner.ui.outputCapped', ' · capped at the read limit, older lines not shown')
            : ''}
          {streamTruncated ? t('runner.ui.streamLineCapped', ' · a streamed line was shortened') : ''}
          {streamIncomplete ? t('runner.ui.streamIncomplete', ' · final output could not be confirmed') : ''}
          {slice !== undefined ? ` · ${formatSize(Math.max(slice.fileSize, followedBytes))}` : ''}
        </span>
        <Button
          className="shrink-0"
          variant="outline"
          size="sm"
          data-testid="runner-log-copy"
          disabled={view.lines.length === 0}
          onClick={copy}
        >
          {copied ? t('runner.ui.copiedLabel', 'Copied') : t('runner.ui.copyLabel', 'Copy')}
        </Button>
        {sessionId !== null && slice?.exists === true ? (
          <Button
            className="shrink-0"
            variant="outline"
            size="sm"
            data-testid="runner-log-download"
            disabled={downloading}
            onClick={download}
          >
            {downloading
              ? t('runner.ui.downloadingProgress', 'Downloading…')
              : t('runner.ui.downloadLogLabel', 'Download log')}
          </Button>
        ) : null}
        {slice?.running === true ? (
          <Button
            className="shrink-0"
            variant={live ? 'subtle' : 'outline'}
            size="sm"
            data-testid="runner-log-follow"
            aria-pressed={live}
            disabled={filtering}
            title={
              filtering
                ? t(
                    'runner.ui.aFilteredViewIsASnapshotClearTheQueryToFollow',
                    'a filtered view is a snapshot; clear the query to follow',
                  )
                : t('runner.ui.followTheLogAsItGrows', 'follow the log as it grows')
            }
            onClick={() => setFollowing((current) => !current)}
          >
            {filtering
              ? t('runner.ui.pausedWhileSearchingLabel', 'Paused while searching')
              : live
                ? t('runner.ui.followingLabel', 'Following')
                : t('runner.ui.followLabel', 'Follow')}
          </Button>
        ) : null}
      </div>
      {actionError === undefined ? null : (
        <p
          role="alert"
          data-testid="runner-log-action-error"
          className="shrink-0 border-b border-po-border-soft px-3 py-2 text-sm text-po-red"
        >
          {actionError}
        </p>
      )}

      <div className="relative min-h-0 flex-1">
        <div
          ref={body}
          onScroll={onScroll}
          data-testid="runner-log-body"
          className="h-full overflow-auto bg-po-deep px-3 py-3 @lg:px-6"
        >
          {error !== undefined ? (
            <EmptyState
              data-testid="runner-log-error"
              data-kind={error.kind}
              className="px-4 py-8"
              tone={error.kind === 'error' ? 'error' : 'neutral'}
              title={
                error.kind === 'offline'
                  ? t('runner.ui.logOfflineTitle', 'Po is offline')
                  : error.kind === 'missing'
                    ? t('runner.ui.logMissingTitle', 'This log is gone')
                    : t('runner.ui.logErrorTitle', 'Could not read this log')
              }
              description={
                error.kind === 'offline'
                  ? t('runner.ui.logOfflineDescription', 'The hub did not answer. Check Po is running, then try again.')
                  : error.kind === 'missing'
                    ? t('runner.ui.logMissingDescription', 'The runner or its log file no longer exists.')
                    : error.message
              }
              {...(error.kind === 'missing'
                ? {}
                : {
                    secondaryAction: {
                      label: t('runner.ui.tryAgainLabel', 'Try again'),
                      onAction: () => setAttempt((current) => current + 1),
                      testId: 'runner-log-retry',
                    },
                  })}
            />
          ) : slice === undefined ? (
            <LoadingState
              data-testid="runner-log-reading"
              className="px-4 py-8"
              label={t('runner.ui.readingLogLabel', 'Reading log')}
            />
          ) : slice.exists === false ? (
            <EmptyState
              data-testid="runner-log-not-printed"
              className="px-4 py-8"
              title={t(
                'runner.ui.thisRunnerHasNotPrintedAnythingYetLabel',
                'This runner has not printed anything yet.',
              )}
            />
          ) : view.lines.length === 0 ? (
            filtering ? (
              <EmptyState
                data-testid="runner-log-no-matches"
                size="compact"
                title={t('runner.ui.nothingMatchedLabel', 'Nothing matched.')}
                secondaryAction={{
                  label: t('runner.ui.clearSearchLabel', 'Clear search'),
                  onAction: () => {
                    setTyped('');
                    setQuery('');
                  },
                  testId: 'runner-log-clear-search',
                }}
              />
            ) : (
              <EmptyState
                data-testid="runner-log-empty"
                size="compact"
                title={t('runner.ui.theLogIsEmptyLabel', 'The log is empty.')}
              />
            )
          ) : (
            <>
              {loadOlder ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="runner-log-load-older"
                  onClick={() => setRequestedLines((current) => Math.min(current * 2, MAX_LINES))}
                  className="mb-2"
                >
                  {t('runner.ui.loadOlderLinesLabel', 'Load older lines')}
                </Button>
              ) : null}
              {view.lines.map((line, index) => {
                const number = numbers[index];
                const previous = numbers[index - 1];
                const gap = previous !== undefined && number !== undefined && number - previous > 1;
                return (
                  <Fragment key={number ?? `row-${String(index)}`}>
                    {gap ? (
                      <div
                        data-testid="runner-log-gap"
                        aria-hidden
                        className="select-none py-0.5 pl-14 text-sm leading-relaxed text-po-faint"
                      >
                        ⋯
                      </div>
                    ) : null}
                    <LogRow
                      number={number}
                      line={line}
                      matched={filtering && isMatch(line, query, ignoreCase)}
                      dimmed={filtering && !isMatch(line, query, ignoreCase)}
                    />
                  </Fragment>
                );
              })}
            </>
          )}
          <div ref={bottom} />
        </div>
        {live && !pinned ? (
          <Button
            variant="subtle"
            size="sm"
            data-testid="runner-log-jump"
            title={t(
              'runner.ui.scrollBackToTheNewestLinesAndKeepFollowing',
              'scroll back to the newest lines and keep following',
            )}
            onClick={() => {
              setPinned(true);
              bottom.current?.scrollIntoView({ block: 'end' });
            }}
            className="absolute bottom-3 right-3"
          >
            {t('runner.ui.jumpToLatestLabel', 'Jump to latest')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Seconds below a minute, then minutes, hours and days, without rendering the log or activity panel. */
export function RunnerUptime({ run }: { run: RunnerRunView }) {
  const t = useT();
  const ref = useRef<HTMLSpanElement>(null);
  const [mountedAt] = useState(Date.now);
  useEffect(() => {
    if (run.exit || run.state !== 'running') return;
    const update = () => {
      const node = ref.current?.firstChild;
      if (node) node.nodeValue = formatRunnerUptime(run.startedAt, Date.now(), t);
    };
    update();
    const timer = setInterval(update, 1_000);
    return () => clearInterval(timer);
  }, [run.startedAt, run.state, run.exit, t]);
  return (
    <span ref={ref} className="shrink-0 text-sm text-po-dim">
      {formatRunnerUptime(run.startedAt, run.exit ? Date.parse(run.exit.finishedAt) : mountedAt, t)}
    </span>
  );
}
