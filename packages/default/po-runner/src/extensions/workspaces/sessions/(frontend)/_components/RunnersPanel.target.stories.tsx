import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Phase 0 design targets for the runners tab (plan D2): a run list rail beside the
 * output on wide panels, a dropdown switcher on narrow ones. Static mockups built
 * from shared components only; nothing here is wired to a store. Same `pnpm dev`
 * fixture as the other runner stories.
 */
import {
  Badge,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  Dot,
  DownloadIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TerminalIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect } from 'react';

import { RunnersPanel } from './RunnersPanel';

type Tone = 'yellow' | 'green' | 'red';

interface Run {
  id: string;
  name: string;
  meta: string;
  tone: Tone;
  terminal?: boolean;
}

const RUNNING: readonly Run[] = [
  {
    id: 'dev',
    name: 'dev server',
    meta: '12m',
    tone: 'yellow',
    terminal: true,
  },
  { id: 'vitest', name: 'vitest watch', meta: '4m', tone: 'yellow' },
  { id: 'docs', name: 'docs build', meta: '28s', tone: 'yellow' },
];
const FAILED: readonly Run[] = [
  { id: 'build', name: 'pnpm-build', meta: 'exit 1', tone: 'red' },
  { id: 'api', name: 'api server', meta: 'failed', tone: 'red' },
];
const FINISHED: readonly Run[] = [
  { id: 'install', name: 'pnpm-install', meta: 'done', tone: 'green' },
  { id: 'stopped-run', name: 'vite preview', meta: 'stopped', tone: 'green' },
];

const LOG = [
  ' RERUN  src/format.test.ts x1',
  ' \u2713 src/format.test.ts (14 tests) 9ms',
  ' \u2713 src/launchLine.test.ts (6 tests) 4ms',
  ' \u2713 src/runnersStore.test.ts (11 tests) 12ms',
  '',
  ' Test Files  12 passed (12)',
  '      Tests  933 passed (933)',
  '   Start at  12:05:02',
  '   Duration  1.84s',
  '',
  ' PASS  Waiting for file changes...',
];

const FAILED_LOG = [
  '> po@0.0.0 build /Users/po/workspace/po',
  '> nx run-many -t build',
  '',
  ' ✔  nx run @agimon-ai/po-core:build',
  ' ✖  nx run @agimon-ai/po-runner:build',
  '   src/_lib/format.ts(42,7): error TS2322',
  '',
  ' NX   Ran target build for 2 projects (8s)',
  '   1/2 failed',
];

const TEXT = {
  runners: 'Runners',
  running: '3 running',
  stopAll: 'Stop all',
  newRunner: 'New runner',
  runningGroup: 'Running',
  failedGroup: 'Failed',
  finishedGroup: 'Finished',
  moreFinished: '4 more finished',
  hiddenRestore: '2 hidden · Show',
  emptyShellTitle: 'No shell runners yet',
  emptyShellDesc: 'Type a command above, like pnpm dev, to start a shell runner.',
  stop: 'Stop',
  stopping: 'Stopping\u2026',
  stopFailed: "Couldn't stop \u00b7 Try again",
  rerun: 'Rerun',
  search: 'Search output',
  matchCase: 'Match case',
  following: 'Following',
  copy: 'Copy',
  download: 'Download log',
  newest: 'Showing newest 90 of 1,284 lines',
  tailing: 'Tailing last 11 of 11 lines',
  prompt: '$',
  terminal: 'Interactive terminal',
  starting: 'Starting\u2026',
  run: 'Run',
  placeholder: 'a command, like pnpm dev',
  offline: 'Log offline',
  offlineHint: 'The runner server is not answering. Output resumes when it is back.',
  logError: 'Could not read the log',
  logErrorHint: 'The server answered 500. Try again, or download what was saved.',
  retry: 'Try again',
  noMatches: 'No lines match “ECONNRESET”',
  noMatchesHint: 'Search covers the 1,284 lines loaded so far.',
  clearSearch: 'Clear search',
  dropped: 'Shell disconnected',
  droppedHint: 'The terminal stream closed. The process may still be running.',
  reconnect: 'Reconnect',
  jumpLatest: 'Jump to latest',
  loadOlder: 'Load older lines',
  startFailed: 'spawn pnpm ENOENT: pnpm is not on PATH for this session.',
} as const;

function RunRow({ run, selected }: { run: Run; selected?: boolean }) {
  return (
    <Button
      variant={selected ? 'subtle' : 'ghost'}
      size="sm"
      aria-pressed={selected === true}
      className={`w-full justify-start gap-2 ${selected ? 'text-po-hi' : ''}`}
    >
      <Dot tone={run.tone} pulse={run.tone === 'yellow'} />
      <span className="min-w-0 flex-1 truncate text-left">{run.name}</span>
      {run.terminal ? <TerminalIcon aria-label={TEXT.terminal} className="size-3.5 text-po-dim" /> : null}
      <span className={`text-sm ${run.tone === 'red' ? 'text-po-red' : 'text-po-dim'}`}>{run.meta}</span>
    </Button>
  );
}

type Detail = 'running' | 'finished' | 'stop-failed' | 'stopping';

function StopAction({ detail, narrow }: { detail: Detail; narrow?: boolean }) {
  if (detail === 'finished')
    return (
      <Button variant="outline" size="sm" className="gap-1.5">
        <RefreshIcon className="size-3.5" />
        {TEXT.rerun}
      </Button>
    );
  if (detail === 'stopping')
    return (
      <Button variant={narrow ? 'outline' : 'ghost'} size="sm" disabled>
        {TEXT.stopping}
      </Button>
    );
  if (detail === 'stop-failed')
    return (
      <Button variant="danger-outline" size="sm">
        {TEXT.stopFailed}
      </Button>
    );
  return (
    <Button variant={narrow ? 'outline' : 'ghost'} size="sm">
      {TEXT.stop}
    </Button>
  );
}

function Output({ detail, narrow }: { detail: Detail; narrow?: boolean }) {
  const run = detail === 'finished' ? FINISHED[1] : RUNNING[1];
  const running = detail !== 'finished';
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {narrow ? null : (
        <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-po-border-soft px-3">
          <span className="truncate font-semibold text-po-hi">{run?.name}</span>
          <Badge tone={running ? 'yellow' : 'red'} size="xs">
            {run?.meta === '4m' ? 'running' : run?.meta}
          </Badge>
          {running ? <span className="text-sm text-po-dim">{run?.meta}</span> : null}
          <span className="flex-1" />
          <StopAction detail={detail} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-po-border-soft px-3 py-2">
        <div className="relative min-w-48 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-po-dim" />
          <Input size="sm" placeholder={TEXT.search} className="w-full pl-8" />
        </div>
        <Button variant="outline" size="sm">
          {TEXT.matchCase}
        </Button>
        {running ? (
          <Button variant="subtle" size="sm">
            {TEXT.following}
          </Button>
        ) : null}
        {narrow ? (
          <Button variant="ghost" size="icon" aria-label={TEXT.copy}>
            <CopyIcon className="size-3.5" />
          </Button>
        ) : (
          <Button variant="ghost" size="sm" className="gap-1.5">
            <CopyIcon className="size-3.5" />
            {TEXT.copy}
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 bg-po-deep px-3 py-2 font-mono text-sm leading-relaxed text-po-text">
        {(running ? LOG : FAILED_LOG).map((line, index) => (
          <div key={`${index}-${line}`} className="whitespace-pre">
            {line === '' ? ' ' : line}
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-po-border-soft px-3 py-1.5 text-sm text-po-dim">
        <span className="flex-1">{running ? TEXT.tailing : TEXT.newest}</span>
        {running ? null : (
          <Button variant="link" size="xs" className="gap-1">
            <DownloadIcon className="size-3.5" />
            {TEXT.download}
          </Button>
        )}
      </div>
    </div>
  );
}

function ScriptsBand({ canInteract = true }: { canInteract?: boolean }) {
  return (
    <div className="max-h-44 shrink-0 overflow-y-auto border-b border-po-border-soft bg-po-panel/40 px-3 py-2">
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium tracking-wide text-po-dim uppercase">Background scripts</span>
          <span className="text-xs text-po-dim">1 running · 2 recent</span>
        </div>
        <div className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-po-panel">
          <Dot tone="yellow" pulse />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-po-hi">Crawl the docs site</span>
          <span className="shrink-0 text-xs text-po-dim">2 calls · logsink.search</span>
          <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" />
          {canInteract ? (
            <Button variant="ghost" size="xs">
              Stop
            </Button>
          ) : null}
        </div>
        <Button variant="ghost" size="xs" className="h-6 justify-start gap-1.5 px-1.5 text-xs text-po-dim">
          <ChevronRightIcon className="size-3.5" />
          <span>Recent scripts (2)</span>
        </Button>
      </div>
    </div>
  );
}

function Wide({
  detail,
  includeScripts = true,
  canInteract = true,
  emptyShells = false,
}: {
  detail: Detail;
  includeScripts?: boolean;
  canInteract?: boolean;
  emptyShells?: boolean;
}) {
  return (
    <div className="flex h-[560px] w-[1120px] flex-col overflow-hidden rounded-lg border border-po-border bg-po-bg">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-po-border-soft px-4">
        <span className="text-base font-semibold text-po-hi">{TEXT.runners}</span>
        <Badge tone="yellow" size="xs">
          {emptyShells ? '0 running' : TEXT.running}
        </Badge>
        <span className="flex-1" />
        {canInteract && !emptyShells ? (
          <Button variant="outline" size="sm">
            {TEXT.stopAll}
          </Button>
        ) : null}
        {canInteract ? (
          <Button variant="subtle" size="sm" className="gap-1.5">
            <PlusIcon className="size-3.5" />
            {TEXT.newRunner}
          </Button>
        ) : null}
      </div>
      {includeScripts ? <ScriptsBand canInteract={canInteract} /> : null}
      {emptyShells ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState title={TEXT.emptyShellTitle} description={TEXT.emptyShellDesc} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <nav className="flex w-64 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-po-border-soft p-2">
            <span className="px-2 pt-1 pb-0.5 text-xs font-medium tracking-wide text-po-dim uppercase">
              {TEXT.runningGroup}
            </span>
            {RUNNING.map((run) => (
              <RunRow key={run.id} run={run} selected={detail !== 'finished' && run.id === 'vitest'} />
            ))}
            <Button
              variant="ghost"
              size="xs"
              className="mt-2 h-7 justify-start gap-1.5 px-2 text-xs font-medium text-po-hi"
            >
              <ChevronDownIcon className="size-3.5 text-po-dim" />
              <Dot tone="red" size="xs" />
              <span className="flex-1 text-left">{TEXT.failedGroup}</span>
              <Badge tone="red" size="xs">
                {FAILED.length}
              </Badge>
            </Button>
            {FAILED.map((run) => (
              <div key={run.id} className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <RunRow run={run} selected={detail === 'finished' && run.id === 'build'} />
                </div>
                {canInteract ? (
                  <Button variant="ghost" size="icon" aria-label={`Dismiss ${run.name}`} className="size-6 shrink-0">
                    <CloseIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ))}
            <span className="px-2 pt-3 pb-0.5 text-xs font-medium tracking-wide text-po-dim uppercase">
              {TEXT.finishedGroup}
            </span>
            {FINISHED.map((run) => (
              <RunRow key={run.id} run={run} />
            ))}
            <Button variant="link" size="xs" className="mt-1 justify-start px-2 text-xs text-po-dim">
              {TEXT.moreFinished}
            </Button>
            <Button variant="link" size="xs" className="justify-start px-2 text-xs text-po-dim">
              {TEXT.hiddenRestore}
            </Button>
          </nav>
          <Output detail={detail} />
        </div>
      )}
    </div>
  );
}

function Switcher({ open, finished }: { open?: boolean; finished?: boolean }) {
  const selected = finished ? FAILED[0] : RUNNING[1];
  return (
    <DropdownMenu {...(open ? { open: true, modal: false } : {})}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="md" className="min-w-0 flex-1 justify-start gap-2">
          <Dot tone={selected?.tone ?? 'yellow'} pulse={!finished} />
          <span className="min-w-0 flex-1 truncate text-left text-po-hi">{selected?.name}</span>
          <span className="text-sm text-po-dim">{selected?.meta}</span>
          <ChevronDownIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[340px]">
        <DropdownMenuLabel className="text-xs text-po-dim uppercase">{TEXT.runningGroup}</DropdownMenuLabel>
        {RUNNING.map((run) => (
          <DropdownMenuItem key={run.id} className="gap-2">
            <Dot tone={run.tone} />
            <span className="min-w-0 flex-1 truncate">{run.name}</span>
            <span className="text-sm text-po-dim">{run.meta}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-po-red uppercase">
          {TEXT.failedGroup} ({FAILED.length})
        </DropdownMenuLabel>
        {FAILED.map((run) => (
          <DropdownMenuItem key={run.id} className="gap-2">
            <Dot tone={run.tone} />
            <span className="min-w-0 flex-1 truncate">{run.name}</span>
            <span className="text-sm text-po-red">{run.meta}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-po-dim uppercase">{TEXT.finishedGroup}</DropdownMenuLabel>
        {FINISHED.map((run) => (
          <DropdownMenuItem key={run.id} className="gap-2">
            <Dot tone={run.tone} />
            <span className="min-w-0 flex-1 truncate">{run.name}</span>
            <span className="text-sm text-po-dim">{run.meta}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Narrow({
  detail,
  open,
  launching,
  wide,
  includeScripts = true,
  canInteract = true,
}: {
  detail: Detail;
  open?: boolean;
  launching?: 'pending' | 'failed';
  wide?: boolean;
  includeScripts?: boolean;
  canInteract?: boolean;
}) {
  return (
    <div
      className={`flex ${wide ? 'h-[560px] w-[1120px]' : 'h-[640px] w-[375px]'} flex-col overflow-hidden rounded-lg border border-po-border bg-po-bg`}
    >
      <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-po-border-soft px-3">
        <span className="text-sm font-semibold text-po-hi">{TEXT.runners}</span>
        <Badge tone="yellow" size="xs">
          {TEXT.running}
        </Badge>
        <span className="flex-1" />
        {canInteract ? (
          <Button variant="outline" size="xs">
            {TEXT.stopAll}
          </Button>
        ) : null}
        {canInteract ? (
          <Button variant="subtle" size="xs" className="gap-1">
            <PlusIcon className="size-3.5" />
            New
          </Button>
        ) : null}
      </div>
      {includeScripts ? <ScriptsBand canInteract={canInteract} /> : null}
      {launching ? (
        <div className="flex flex-col gap-1.5 border-b border-po-border-soft px-3 py-2.5">
          <div className="flex gap-1.5">
            <Input size="md" placeholder={TEXT.placeholder} defaultValue="pnpm dev" className="flex-1 font-mono" />
            <Button variant="primary" size="md" disabled={launching === 'pending'}>
              {launching === 'pending' ? TEXT.starting : TEXT.run}
            </Button>
          </div>
          {launching === 'failed' ? <span className="text-sm text-po-red">{TEXT.startFailed}</span> : null}
        </div>
      ) : null}
      <div className="flex items-center gap-1.5 border-b border-po-border-soft px-3 py-2">
        <Switcher {...(open ? { open } : {})} finished={detail === 'finished'} />
        {canInteract ? <StopAction detail={detail} narrow /> : null}
      </div>
      <Output detail={detail} narrow />
    </div>
  );
}

function StateCard({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  const finished = footer !== undefined;
  return (
    <div className="flex h-[360px] w-[390px] flex-col overflow-hidden rounded-lg border border-po-border bg-po-bg">
      <div className="flex items-center gap-1.5 border-b border-po-border-soft px-3 py-2">
        <Switcher finished={finished} />
        <StopAction detail={finished ? 'finished' : 'running'} narrow />
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col bg-po-deep">{children}</div>
      {footer}
    </div>
  );
}

function LogLines({ lines }: { lines: readonly string[] }) {
  return (
    <div className="px-3 py-2 font-mono text-sm leading-relaxed text-po-text">
      {lines.map((line, index) => (
        <div key={`${index}-${line}`} className="whitespace-pre">
          {line === '' ? ' ' : line}
        </div>
      ))}
    </div>
  );
}

const noop = (): void => undefined;

function Frame({ caption, mode, children }: { caption: string; mode?: 'dark' | 'light'; children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const dark = mode === 'dark';
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute('data-theme');
    const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
    if (theme !== undefined) applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousName);
    };
  }, [mode]);
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm text-po-dim">{caption}</span>
      {children}
    </div>
  );
}

const meta = {
  title: 'Runner/RunnersPanel Target',
  component: RunnersPanel,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="Wide target: bounded scripts band, Failed group, unified selection" mode="light">
        <Wide detail="running" />
      </Frame>
    </div>
  ),
};

export const WideTargetDark = {
  name: 'Wide Target Dark',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="Wide: scripts band + Running, Failed (2), and Finished groups" mode="dark">
        <Wide detail="running" />
      </Frame>
      <Frame caption="Wide: failed run selected (single exit 1 badge) with Rerun" mode="dark">
        <Wide detail="finished" />
      </Frame>
    </div>
  ),
};

export const NarrowTargetDark = {
  name: 'Narrow Target Dark',
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <Frame caption="Narrow 375px: short Stop all fits cleanly" mode="dark">
        <Narrow detail="running" />
      </Frame>
      <Frame caption="Narrow 375px: switcher open with Failed group" mode="dark">
        <Narrow detail="finished" open />
      </Frame>
    </div>
  ),
};

export const ViewOnlyDark = {
  name: 'View Only Dark',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="View-only actor: Stop all, New runner, Stop, Dismiss hidden; read-only log shown" mode="dark">
        <Wide detail="running" canInteract={false} />
      </Frame>
    </div>
  ),
};

export const WideTarget = {
  name: 'Wide Target',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="Wide: scripts band + Running, Failed (2), and Finished groups">
        <Wide detail="running" />
      </Frame>
      <Frame caption="Wide: failed run selected (single exit 1 badge) with Rerun">
        <Wide detail="finished" />
      </Frame>
      <Frame caption="Wide: scripts-only session keeps shell-specific empty state">
        <Wide detail="running" emptyShells />
      </Frame>
    </div>
  ),
};

export const NarrowTarget = {
  name: 'Narrow Target',
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <Frame caption="Narrow 375px: short Stop all fits cleanly">
        <Narrow detail="running" />
      </Frame>
      <Frame caption="Narrow 375px: switcher open with Failed group">
        <Narrow detail="finished" open />
      </Frame>
    </div>
  ),
};

export const OptionalFillAbsent = {
  name: 'Optional Fill Absent',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="Codemode fill absent: runner.panel slot collapses cleanly">
        <Wide detail="running" includeScripts={false} />
      </Frame>
    </div>
  ),
};

export const ViewOnly = {
  name: 'View Only',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="View-only actor: Stop all, New runner, Stop, Dismiss hidden; read-only log shown">
        <Wide detail="running" canInteract={false} />
      </Frame>
    </div>
  ),
};

export const SingleColumnTarget = {
  name: 'Single Column Target',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="Option B, wide: one column, the switcher replaces the rail at every width">
        <Narrow detail="running" wide />
      </Frame>
    </div>
  ),
};

export const StatesTarget = {
  name: 'States Target',
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <Frame caption="Log offline (status 0): calm, with a retry">
        <StateCard>
          <EmptyState
            title={TEXT.offline}
            description={TEXT.offlineHint}
            action={{ label: TEXT.retry, onAction: noop }}
          />
        </StateCard>
      </Frame>
      <Frame caption="Log error (500): error tone, with a retry">
        <StateCard>
          <EmptyState
            tone="error"
            title={TEXT.logError}
            description={TEXT.logErrorHint}
            action={{ label: TEXT.retry, onAction: noop }}
          />
        </StateCard>
      </Frame>
      <Frame caption="Search with no matches: one tap clears it">
        <StateCard>
          <EmptyState
            title={TEXT.noMatches}
            description={TEXT.noMatchesHint}
            action={{ label: TEXT.clearSearch, onAction: noop }}
          />
        </StateCard>
      </Frame>
      <Frame caption="Dropped shell: Reconnect, without duplicating output">
        <StateCard>
          <EmptyState
            title={TEXT.dropped}
            description={TEXT.droppedHint}
            action={{ label: TEXT.reconnect, onAction: noop }}
          />
        </StateCard>
      </Frame>
      <Frame caption="Live log scrolled up: Jump to latest">
        <StateCard>
          <LogLines lines={LOG} />
          <Button variant="outline" size="sm" className="absolute right-3 bottom-3 gap-1.5">
            <ChevronDownIcon className="size-3.5" />
            {TEXT.jumpLatest}
          </Button>
        </StateCard>
      </Frame>
      <Frame caption="Finished log with more saved: Load older lines">
        <StateCard
          footer={
            <div className="flex shrink-0 items-center gap-2 border-t border-po-border-soft px-3 py-1.5 text-sm text-po-dim">
              <Button variant="link" size="xs">
                {TEXT.loadOlder}
              </Button>
              <span className="flex-1" />
              <Button variant="link" size="xs" className="gap-1">
                <DownloadIcon className="size-3.5" />
                {TEXT.download}
              </Button>
            </div>
          }
        >
          <LogLines lines={FAILED_LOG} />
        </StateCard>
      </Frame>
    </div>
  ),
};
