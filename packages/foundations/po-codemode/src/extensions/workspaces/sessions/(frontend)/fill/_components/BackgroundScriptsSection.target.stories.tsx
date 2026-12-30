import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Step 0 visual design targets for BackgroundScriptsSection (D1 gate).
 * Deterministic mockups composed from shared primitives and semantic tokens only.
 */
import { Badge, Button, ChevronRightIcon, Dot, Kbd, PlayCircleIcon } from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect } from 'react';

import { BackgroundScriptsSection } from './BackgroundScriptsSection';

function DockCard({ caption, mode, children }: { caption: string; mode?: 'dark' | 'light'; children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const theme = builtinTheme(mode === 'dark' ? 'po-nord-dark' : 'po-one-light');
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute('data-theme');
    if (theme !== undefined) applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousName);
    };
  }, [mode]);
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

function ScriptRow({
  title,
  subtitle,
  time,
  pulse = true,
  inspectable = true,
  stopState = 'idle',
}: {
  title: string;
  subtitle: string;
  time: string;
  pulse?: boolean;
  inspectable?: boolean;
  stopState?: 'idle' | 'stopping' | 'retry' | 'none';
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-md px-1 py-1 hover:bg-po-bg/50">
      <div className="flex min-w-0 items-start gap-1">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <Dot tone="yellow" pulse={pulse} />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">{title}</span>
            <span className="shrink-0 text-xs text-po-dim">{time}</span>
            {inspectable ? <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" /> : null}
          </span>
          <span className="truncate pl-3 text-xs text-po-dim">{subtitle}</span>
        </div>
        {stopState === 'idle' ? (
          <Button variant="ghost" size="xs" className="mt-0.5 shrink-0">
            Stop
          </Button>
        ) : stopState === 'stopping' ? (
          <Button variant="ghost" size="xs" disabled className="mt-0.5 shrink-0">
            Stopping...
          </Button>
        ) : null}
      </div>
      {stopState === 'retry' ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5 pl-3">
          <Badge tone="red" size="xs">
            Could not stop
          </Badge>
          <Button variant="danger-outline" size="xs">
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const meta = {
  title: 'Codemode/BackgroundScriptsSection Target',
  component: BackgroundScriptsSection,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <DockCard caption="Inspectable live + wrapping up">
        <ScriptRow title="Crawl the docs site" subtitle="2 calls · logsink.search" time="4m" />
        <ScriptRow
          title="Audit API schemas"
          subtitle="6 calls · lint.check"
          time="Wrapping up..."
          pulse={false}
          stopState="none"
        />
      </DockCard>
      <DockCard caption="Narrow wrapped stop-retry + stopping">
        <ScriptRow
          title="Sync workspace metadata"
          subtitle="14 calls · browser.navigate"
          time="11m"
          stopState="retry"
        />
        <ScriptRow title="Index workspace files" subtitle="3 calls · shell.bash" time="2m" stopState="stopping" />
      </DockCard>
      <DockCard caption="Legacy host (not inspectable, Stop preserved)">
        <ScriptRow title="Legacy background script" subtitle="Background script" time="6m" inspectable={false} />
      </DockCard>
      <DockCard caption="View-only actor (inspectable, Stop hidden)">
        <ScriptRow title="Crawl the docs site" subtitle="2 calls · logsink.search" time="4m" stopState="none" />
      </DockCard>
    </div>
  ),
};

export const PlaygroundDark = {
  name: 'Playground Dark',
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      <DockCard caption="Inspectable live + wrapping up" mode="dark">
        <ScriptRow title="Crawl the docs site" subtitle="2 calls · logsink.search" time="4m" />
        <ScriptRow
          title="Audit API schemas"
          subtitle="6 calls · lint.check"
          time="Wrapping up..."
          pulse={false}
          stopState="none"
        />
      </DockCard>
      <DockCard caption="Narrow wrapped stop-retry + stopping" mode="dark">
        <ScriptRow
          title="Sync workspace metadata"
          subtitle="14 calls · browser.navigate"
          time="11m"
          stopState="retry"
        />
        <ScriptRow title="Index workspace files" subtitle="3 calls · shell.bash" time="2m" stopState="stopping" />
      </DockCard>
      <DockCard caption="Legacy host (not inspectable, Stop preserved)" mode="dark">
        <ScriptRow title="Legacy background script" subtitle="Background script" time="6m" inspectable={false} />
      </DockCard>
      <DockCard caption="View-only actor (inspectable, Stop hidden)" mode="dark">
        <ScriptRow title="Crawl the docs site" subtitle="2 calls · logsink.search" time="4m" stopState="none" />
      </DockCard>
    </div>
  ),
};
