import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Step 0 visual design targets for ScriptsPanelSection (runner.panel fill, D1 gate).
 */
import { Badge, Button, ChevronDownIcon, ChevronRightIcon, Dot } from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

function ScriptsPanelTarget({
  expanded,
  narrow = false,
  mode,
}: {
  expanded: boolean;
  narrow?: boolean;
  mode?: 'dark' | 'light';
}) {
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
    <div className={`${narrow ? 'w-[375px]' : 'w-[760px]'} rounded-lg border border-po-border bg-po-bg`}>
      <div className="max-h-44 overflow-y-auto px-3 py-2">
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-xs font-medium tracking-wide text-po-dim uppercase">Background scripts</span>
            <span className="text-xs text-po-dim">1 running · 2 recent</span>
          </div>
          <div className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-po-panel">
            <Dot tone="yellow" pulse />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">Crawl the docs site</span>
            <span className="shrink-0 text-xs text-po-dim">2 calls · logsink.search</span>
            <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" />
            <Button variant="ghost" size="xs">
              Stop
            </Button>
          </div>
          <Button variant="ghost" size="xs" className="h-7 justify-start gap-1.5 px-1.5 text-xs text-po-dim">
            {expanded ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
            <span>Recent scripts (2)</span>
          </Button>
          {expanded ? (
            <div className="flex flex-col gap-0.5 pl-2">
              <div className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-po-panel">
                <Dot tone="green" size="xs" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-po-hi">Verify login flow</span>
                <Badge tone="green" size="xs">
                  Completed
                </Badge>
                <span className="shrink-0 text-xs text-po-dim">4 calls · 2m ago</span>
                <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" />
              </div>
              <div className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 hover:bg-po-panel">
                <Dot tone="red" size="xs" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-po-hi">Check API schema</span>
                <Badge tone="red" size="xs">
                  Failed
                </Badge>
                <span className="shrink-0 text-xs text-po-dim">3 calls · 5m ago</span>
                <ChevronRightIcon className="size-3.5 shrink-0 text-po-dim" />
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: 'Codemode/ScriptsPanelSection Target',
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          Desktop collapsed Recent scripts (2)
        </span>
        <ScriptsPanelTarget expanded={false} />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          Desktop expanded Recent scripts (2)
        </span>
        <ScriptsPanelTarget expanded />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          Phone width (375px) expanded Recent scripts (2)
        </span>
        <ScriptsPanelTarget expanded narrow />
      </div>
    </div>
  ),
};

export const PlaygroundDark = {
  name: 'Playground Dark',
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          Desktop collapsed Recent scripts (2)
        </span>
        <ScriptsPanelTarget expanded={false} mode="dark" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          Desktop expanded Recent scripts (2)
        </span>
        <ScriptsPanelTarget expanded mode="dark" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          Phone width (375px) expanded Recent scripts (2)
        </span>
        <ScriptsPanelTarget expanded narrow mode="dark" />
      </div>
    </div>
  ),
};
