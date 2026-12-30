import { applyTheme, builtinTheme, THEME_ATTRIBUTE } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect } from 'react';

import type { SessionOrgSummary } from '../lib/orgChartModel';
import { SessionRolePeek } from './SessionRolePeek.tsx';
import { StoryFrame } from './Story.fixture.tsx';

const meta = { title: 'Web/SessionRolePeek', component: SessionRolePeek, tags: ['style-system', 'mockup'] };
export default meta;

const coordinatorSummary: SessionOrgSummary = {
  role: 'workspace-coordinator',
  hostId: 'local',
  workspaceId: 'sample-site',
  upstream: { label: 'Home', home: true },
  downstream: { count: 2, labels: ['po-docs', 'po-mobile'] },
  decisionBoundaryPreview: 'Ship patch releases on my own; ask before any change to billing or data retention.',
};

/** The renderer pins the light scheme and the peek portals to the body, so dark twins theme the document root. */
function Nord({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute(THEME_ATTRIBUTE);
    const theme = builtinTheme('po-nord-dark');
    if (theme === undefined) return;
    applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute(THEME_ATTRIBUTE);
      else root.setAttribute(THEME_ATTRIBUTE, previousName);
    };
  }, []);
  return children;
}

/**
 * The composer's name line, where the role now lives: the portrait, then the role as plain text with a
 * chevron, then the model settings. The top bar keeps only the title and tabs.
 */
function ComposerRoleLine({ open, kind = 'coordinator' }: { open: boolean; kind?: 'coordinator' | 'assistant' }) {
  return (
    <StoryFrame className="flex min-h-screen w-screen flex-col justify-end bg-po-bg p-6 text-po-text">
      <div className="mx-auto w-full max-w-3xl rounded-xl border border-po-border bg-po-panel">
        {/* no-untranslated-jsx: ignore - story fixture draft. */}
        <p className="px-4 pt-3 pb-6 text-po-dim">Ask anything... · Shift + Enter for a new line</p>
        <div className="flex items-center gap-2 px-3 pb-3">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium text-po-text">
            <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-po-tint-green text-xs font-semibold text-po-green ring-1 ring-po-edge-green">
              RL
            </span>
            <SessionRolePeek
              kind={kind}
              {...(kind === 'coordinator' ? { summary: coordinatorSummary } : {})}
              open={open}
              canvasLink={<a href="#canvas">Open in organization canvas</a>}
              profileLink={<a href="#profile">Ada Lovelace · Organization</a>}
            />
          </span>
          {/* no-untranslated-jsx: ignore - story fixture model caption. */}
          <span className="text-xs text-po-dim">claude-opus-4-5 · high</span>
        </div>
      </div>
    </StoryFrame>
  );
}

export const Playground = { render: () => <ComposerRoleLine open={false} kind="assistant" /> };
/** Coordinator assistant role in the composer, peek closed. */
export const Closed = { render: () => <ComposerRoleLine open={false} /> };
/** Hierarchy Peek open upward: reports to Home, coordinates two workspaces, boundary preview and both links. */
export const PeekOpen = { render: () => <ComposerRoleLine open /> };
export const ClosedDark = {
  render: () => (
    <Nord>
      <ComposerRoleLine open={false} />
    </Nord>
  ),
};
export const PeekOpenDark = {
  render: () => (
    <Nord>
      <ComposerRoleLine open />
    </Nord>
  ),
};
