import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Step 0 visual design targets for RunnersActivitySection (D1 gate).
 * Deterministic mockups composed from shared primitives and semantic tokens only.
 */
import {
  ArrowRightIcon,
  Badge,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Dot,
  Kbd,
  PlayCircleIcon,
  TerminalIcon,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useLayoutEffect } from 'react';

function ThemeFrame({ mode, children }: { mode?: 'dark' | 'light'; children: ReactNode }) {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const dark =
      mode === 'dark' ||
      (mode === undefined &&
        (root.classList.contains('dark') ||
          root.getAttribute('data-theme') === 'dark' ||
          globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true));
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
  return children;
}

import { RunnersActivitySection } from './RunnersActivitySection';

interface FailedFixture {
  id: string;
  name: string;
  command: string;
  label: string;
  age: string;
}

const FAILED_TWO: readonly FailedFixture[] = [
  { id: 'f1', name: 'api server', command: 'pnpm dev:api', label: 'failed', age: '2m' },
  { id: 'f2', name: 'e2e suite', command: 'pnpm playwright test', label: 'exit 2', age: '4m' },
];

const FAILED_FIVE: readonly FailedFixture[] = [
  ...FAILED_TWO,
  { id: 'f3', name: 'typecheck', command: 'pnpm nx typecheck po-runner', label: 'exit 1', age: '5m' },
  { id: 'f4', name: 'lint check', command: 'pnpm nx lint po-codemode', label: 'exit 1', age: '7m' },
  { id: 'f5', name: 'docs build', command: 'pnpm docs:build', label: 'timed out', age: '9m' },
];

function DockCard({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium tracking-wide text-po-dim uppercase">{caption}</span>
      <div className="w-72 rounded-md border border-po-border bg-po-panel p-2.5">
        <div className="mb-1.5 flex items-center gap-1.5 px-1">
          <PlayCircleIcon className="size-3.5 text-po-yellow" />
          <span className="flex-1 text-sm font-semibold text-po-hi">Runners</span>
          <Kbd>r l</Kbd>
        </div>
        <div className="flex flex-col gap-1">{children}</div>
      </div>
    </div>
  );
}

function LiveScriptRow({ reporting }: { reporting?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-1 rounded-md px-1 py-1 hover:bg-po-bg/50">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <Dot tone="yellow" pulse={!reporting} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">Crawl the docs site</span>
          <span className="shrink-0 text-xs text-po-dim">{reporting ? 'Wrapping up...' : '4m'}</span>
          <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" />
        </span>
        <span className="truncate pl-3 text-xs text-po-dim">2 calls · logsink.search</span>
      </div>
      {reporting ? null : (
        <Button variant="ghost" size="xs" className="mt-0.5 shrink-0">
          Stop
        </Button>
      )}
    </div>
  );
}

function LiveRunnerRow({ canInteract = true }: { canInteract?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-1 rounded-md px-1 py-1 hover:bg-po-bg/50">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <Dot tone="yellow" pulse />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">dev server</span>
          <span className="shrink-0 text-xs text-po-dim">12m</span>
          <TerminalIcon className="size-3.5 shrink-0 text-po-dim" />
        </span>
        <span className="truncate pl-3 text-xs text-po-dim">VITE ready on http://localhost:5173</span>
      </div>
      {canInteract ? (
        <Button variant="ghost" size="xs" className="mt-0.5 shrink-0">
          Stop
        </Button>
      ) : null}
    </div>
  );
}

function FailedGroup({
  items,
  total,
  expanded,
  canInteract = true,
}: {
  items: readonly FailedFixture[];
  total: number;
  expanded: boolean;
  canInteract?: boolean;
}) {
  const overflow = total - items.length;
  return (
    <div className="flex flex-col gap-1 border-t border-po-border-soft pt-1.5">
      <Button
        variant="ghost"
        size="sm"
        className="h-7 w-full justify-start gap-1.5 px-1 text-xs font-medium text-po-hi"
      >
        {expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-po-dim" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" />
        )}
        <Dot tone="red" size="xs" />
        <span className="flex-1 text-left">Failed runs</span>
        <Badge tone="red" size="xs">
          {total}
        </Badge>
      </Button>
      {expanded ? (
        <div className="flex flex-col gap-0.5 pl-1">
          {items.map((item) => (
            <div key={item.id} className="flex min-w-0 items-start gap-1 rounded-md px-1 py-1 hover:bg-po-bg/50">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Dot tone="red" size="xs" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-po-hi">{item.name}</span>
                  <span className="shrink-0 text-xs text-po-red">{item.label}</span>
                  <span className="shrink-0 text-xs text-po-dim">{item.age}</span>
                </span>
                <span className="truncate pl-3 text-xs text-po-dim">{item.command}</span>
              </div>
              {canInteract ? (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Dismiss ${item.name}`}
                  className="mt-0.5 size-6 shrink-0"
                >
                  <CloseIcon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          ))}
          <div className="mt-1 flex items-center justify-between gap-2 px-1">
            {overflow > 0 ? (
              <Button variant="link" size="xs" className="h-auto px-0 text-xs text-po-text">
                {overflow} more in Runners
                <ArrowRightIcon className="ml-1 size-3" />
              </Button>
            ) : (
              <span />
            )}
            {canInteract ? (
              <Button variant="ghost" size="xs" className="h-6 px-1.5 text-xs text-po-dim">
                Dismiss all {total}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function UndoBanner({ count }: { count: number }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-po-border-soft bg-po-bg/60 px-2 py-1.5">
      <span className="text-xs text-po-dim">
        {count === 1 ? 'Dismissed 1 failed run' : `Dismissed ${count} failed runs`}
      </span>
      <Button variant="link" size="xs" className="h-auto px-0 text-xs font-medium text-po-hi">
        Undo
      </Button>
    </div>
  );
}

const meta = {
  title: 'Runner/RunnersActivitySection Target',
  component: RunnersActivitySection,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <ThemeFrame mode="light">
      <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
        <DockCard caption="Live script + 2 collapsed failures">
          <LiveScriptRow />
          <FailedGroup items={FAILED_TWO} total={2} expanded={false} />
        </DockCard>
        <DockCard caption="Expanded 7 failures (5 newest + 2 more)">
          <LiveRunnerRow />
          <FailedGroup items={FAILED_FIVE} total={7} expanded />
        </DockCard>
        <DockCard caption="Post-dismiss Undo beside live script">
          <LiveScriptRow />
          <UndoBanner count={2} />
        </DockCard>
        <DockCard caption="Reporting-only script (Launch hidden)">
          <LiveScriptRow reporting />
        </DockCard>
        <DockCard caption="View-only actor (no Stop/Dismiss/Launch)">
          <LiveRunnerRow canInteract={false} />
          <FailedGroup items={FAILED_TWO} total={2} expanded canInteract={false} />
        </DockCard>
      </div>
    </ThemeFrame>
  ),
};

export const PlaygroundDark = {
  name: 'Playground Dark',
  render: () => (
    <ThemeFrame mode="dark">
      <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
        <DockCard caption="Live script + 2 collapsed failures">
          <LiveScriptRow />
          <FailedGroup items={FAILED_TWO} total={2} expanded={false} />
        </DockCard>
        <DockCard caption="Expanded 7 failures (5 newest + 2 more)">
          <LiveRunnerRow />
          <FailedGroup items={FAILED_FIVE} total={7} expanded />
        </DockCard>
        <DockCard caption="Post-dismiss Undo beside live script">
          <LiveScriptRow />
          <UndoBanner count={2} />
        </DockCard>
        <DockCard caption="Reporting-only script (Launch hidden)">
          <LiveScriptRow reporting />
        </DockCard>
        <DockCard caption="View-only actor (no Stop/Dismiss/Launch)">
          <LiveRunnerRow canInteract={false} />
          <FailedGroup items={FAILED_TWO} total={2} expanded canInteract={false} />
        </DockCard>
      </div>
    </ThemeFrame>
  ),
};

export const CollapsedFailures = {
  render: () => (
    <div className="bg-po-bg p-6">
      <DockCard caption="Live script + collapsed Failed runs (2)">
        <LiveScriptRow />
        <FailedGroup items={FAILED_TWO} total={2} expanded={false} />
      </DockCard>
    </div>
  ),
};

export const ExpandedFailures = {
  render: () => (
    <div className="bg-po-bg p-6">
      <DockCard caption="Expanded Failed runs (7 total, 5 shown + 2 more in Runners)">
        <LiveRunnerRow />
        <FailedGroup items={FAILED_FIVE} total={7} expanded />
      </DockCard>
    </div>
  ),
};

export const PostDismissUndo = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <DockCard caption="Post-dismiss Undo beside live script">
        <LiveScriptRow />
        <UndoBanner count={2} />
      </DockCard>
      <DockCard caption="Post-dismiss Undo with zero live runs">
        <UndoBanner count={7} />
      </DockCard>
    </div>
  ),
};

export const ScriptsOnly = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <DockCard caption="Running script (Launch hidden)">
        <LiveScriptRow />
      </DockCard>
      <DockCard caption="Reporting-only script (Launch hidden)">
        <LiveScriptRow reporting />
      </DockCard>
    </div>
  ),
};

export const ViewOnly = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <DockCard caption="View-only with running + failed">
        <LiveRunnerRow canInteract={false} />
        <FailedGroup items={FAILED_TWO} total={2} expanded canInteract={false} />
      </DockCard>
      <DockCard caption="View-only idle (No active runners)">
        <p className="px-1 text-xs text-po-dim">No active runners</p>
      </DockCard>
    </div>
  ),
};
