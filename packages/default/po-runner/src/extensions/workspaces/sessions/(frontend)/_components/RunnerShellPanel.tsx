import { useT, t as translate } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, Kbd, SearchIcon, StatusBadge, type TerminalHandle, TerminalView } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import type { RunnerRunView } from '../../../../../types/webRunners';
import { runnerBadge } from '../_lib/format';
import { requestRunnerStop, runners } from '../_lib/runnersStore';
import { decodeChunk, sendRunnerInput, watchRunnerScreen } from '../_lib/screenApi';
import { RunnerLogPanel, runnerLogTab } from './RunnerLogPanel';
import { RunnerStopButton } from './RunnerStopButton';

const TAB_ID_PREFIX = 'runner-shell-';
/** Keystrokes are gathered for this long and sent as one request. */
const FLUSH_MS = 30;

/** The temporary tab holding one interactive runner's pane. */
export function runnerShellTab(run: RunnerRunView): TransientTab {
  const t = translate;
  const runId = run.id;
  return {
    id: `${TAB_ID_PREFIX}${runId}`,
    label: t('runner.ui.shellTab', 'shell · {name}', { name: run.name }),
    panel: (props: WebPluginSlotProps) => <RunnerShellPanel {...props} runId={runId} />,
  };
}

/**
 * An interactive runner's pane, attached.
 *
 * A real terminal emulator, fed the pane's own bytes. The runner's sink keeps
 * an unscrubbed copy of its output beside the log for exactly this: the log is
 * stripped of cursor movement so it stays worth grepping, which is precisely
 * what a terminal needs. Because these are the original bytes, colour, cursor
 * placement and full-screen programs all render the way they would in a shell.
 *
 * xterm is loaded when the tab opens rather than with the plugin. Most sessions
 * never attach to anything, and an emulator is not a small thing to carry.
 *
 * Search reads the scrubbed log the sink writes beside the raw bytes, so it
 * hands over to the log view: `onSearch` when the panel is embedded, the
 * runner's log tab otherwise.
 */
export function RunnerShellPanel(props: WebPluginSlotProps & { runId: string; onSearch?: () => void }) {
  if (props.canInteract !== true) {
    return <RunnerLogPanel {...props} runId={props.runId} />;
  }
  return <InteractiveRunnerShellPanel {...props} />;
}

function InteractiveRunnerShellPanel({
  sessionId,
  runId,
  sendSessionFrame,
  openTransientTab,
  onSearch,
}: WebPluginSlotProps & { runId: string; onSearch?: () => void }) {
  const t = useT();
  const { runs, stopRequested, stopFailure } = useStore(runners.store, (state) => runners.select(state, sessionId));
  const run = runs.find((candidate) => candidate.id === runId);
  const [ended, setEnded] = useState(false);
  const [lost, setLost] = useState(false);
  const [ready, setReady] = useState(false);
  /** Bumped by Reconnect to open a fresh stream from offset 0. */
  const [connection, setConnection] = useState(0);
  const [inputError, setInputError] = useState('');
  const terminal = useRef<TerminalHandle | null>(null);
  const pending = useRef<string[]>([]);
  const flush = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (sessionId === null || !ready) return;
    const watch = watchRunnerScreen(sessionId, runId, 0, {
      onEvent: (event) => {
        if (event.reset) terminal.current?.reset();
        if (event.chunk !== '') terminal.current?.write(decodeChunk(event.chunk));
        if (event.ended === true) setEnded(true);
        if (event.incomplete) setLost(true);
      },
      onLost: () => setLost(true),
    });
    return () => watch.close();
  }, [sessionId, runId, ready, connection]);

  // The new stream replays from offset 0, so the old screen is cleared first
  // and no output is drawn twice.
  const reconnect = (): void => {
    terminal.current?.reset();
    setLost(false);
    setEnded(false);
    setConnection((value) => value + 1);
  };

  useEffect(
    () => () => {
      if (flush.current !== undefined) clearTimeout(flush.current);
      flush.current = undefined;
      pending.current = [];
    },
    [],
  );

  // Batched: a burst of typing is one request rather than one per character,
  // and the pane sees the keys in the order they were pressed either way.
  const send = (text: string): void => {
    if (sessionId === null) return;
    pending.current.push(text);
    if (flush.current !== undefined) return;
    flush.current = setTimeout(() => {
      const batch = pending.current.join('');
      pending.current = [];
      flush.current = undefined;
      if (batch === '') return;
      const failed = t('runner.ui.inputFailed', 'Could not send keys to {name}. Try again.', {
        name: run?.name ?? runId,
      });
      sendRunnerInput(sessionId, runId, batch).then(
        (ok) => setInputError(ok ? '' : failed),
        (error: unknown) => setInputError(`${failed} ${error instanceof Error ? error.message : String(error)}`),
      );
    }, FLUSH_MS);
  };

  const live = run?.state === 'running' && !ended;
  const stopping = stopRequested.includes(runId);
  const badge = runnerBadge(run, t);

  return (
    <div data-testid="runner-shell-panel" className="@container flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-po-border-soft px-3 py-2 @lg:flex-nowrap @lg:gap-2.5 @lg:px-6 @lg:py-1.5">
        <span data-testid="runner-shell-name" className="shrink-0 truncate text-base font-semibold text-po-hi">
          {run?.name ?? runId}
        </span>
        <StatusBadge tone={badge.tone} size="md" data-testid="runner-shell-state">
          {badge.label}
        </StatusBadge>
        {run ? <span className="min-w-0 truncate font-mono text-sm text-po-dim">{run.command}</span> : null}
        <span className="min-w-0 flex-1" />
        {lost ? (
          <>
            <span data-testid="runner-shell-lost" role="alert" className="shrink-0 text-sm text-po-red">
              {t('runner.ui.terminalConnectionDropped', 'The connection to this terminal dropped.')}
            </span>
            <Button variant="outline" size="sm" data-testid="runner-shell-reconnect" onClick={reconnect}>
              {t('runner.ui.reconnectLabel', 'Reconnect')}
            </Button>
          </>
        ) : null}
        {run ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="runner-shell-search"
            title={t('runner.ui.searchEverythingThisRunnerHasPrinted', 'search everything this runner has printed')}
            onClick={() => (onSearch ? onSearch() : openTransientTab(runnerLogTab(run)))}
            className="gap-1.5"
          >
            <SearchIcon className="h-3.5 w-3.5" />
            {t('runner.ui.searchOutputLabel', 'Search output')}
          </Button>
        ) : null}
        {live ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="runner-shell-interrupt"
            title={t('runner.ui.interruptHint', 'Send Ctrl-C to what is running; the runner keeps going')}
            onClick={() => send('\u0003')}
            className="gap-1.5"
          >
            {t('runner.ui.interruptLabel', 'Interrupt')}
            <Kbd>{'Ctrl-C' /* no-untranslated-jsx: ignore - key chord */}</Kbd>
          </Button>
        ) : null}
        {live && sessionId !== null ? (
          <RunnerStopButton
            name={run?.name ?? runId}
            stopping={stopping}
            failed={stopFailure?.runId === runId}
            data-testid="runner-shell-stop"
            onStop={() => requestRunnerStop(sendSessionFrame, sessionId, runId)}
          />
        ) : null}
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-po-deep px-3 py-2 @lg:px-6">
        <TerminalView
          ref={terminal}
          data-testid="runner-shell-terminal"
          onData={(text) => send(text)}
          onReady={() => setReady(true)}
        />
        {ready ? null : (
          <p data-testid="runner-shell-reading" className="text-sm text-po-dim">
            {t('runner.ui.attachingProgress', 'attaching…')}
          </p>
        )}
      </div>

      {inputError === '' ? null : (
        <p role="alert" data-testid="runner-shell-input-error" className="shrink-0 px-3 py-1 text-sm text-po-red">
          {inputError}
        </p>
      )}
      <div className="flex h-8 shrink-0 items-center border-t border-po-border-soft px-3 @lg:px-6">
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">
          {live
            ? t('runner.ui.terminalInputHint', 'Typing goes straight to {name}. Ctrl-C stops what is running.', {
                name: run?.name ?? t('runner.ui.runnerFallback', 'the runner'),
              })
            : t(
                'runner.ui.thisRunnerHasEndedItsOutputStaysSearchableLabel',
                'This runner has ended. Its output stays searchable.',
              )}
        </span>
      </div>
    </div>
  );
}
