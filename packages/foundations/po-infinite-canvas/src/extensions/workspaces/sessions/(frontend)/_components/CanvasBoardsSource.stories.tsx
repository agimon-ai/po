import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. Artifacts owns the real Group and Row, and
 * this package cannot import it, so the stand-ins below copy their look; the
 * header strip restates the section header the action sits in.
 */
import { ChevronDownIcon, ConnectorIcon, type FileItem } from '@agimon-ai/po-web-components';

import type { ArtifactSourceGroupProps, ArtifactSourceRowProps } from '../../../../../types/artifactSource';
import {
  CanvasBoardsView,
  NewCanvasButton,
  type NewCanvasButtonProps,
  type RepositoryBoards,
} from './CanvasBoardsSource';

const NOW = Date.UTC(2026, 10, 25, 4, 0, 0);
const MINUTE = 60_000;

const file = (path: string, ageMinutes: number): FileItem => ({
  path,
  name: path.split('/').at(-1) ?? path,
  size: 2048,
  modifiedAt: NOW - ageMinutes * MINUTE,
});

const SESSION_BOARDS = [file('canvas/checkout-flow.canvas.json', 4), file('canvas/untitled-board.canvas.json', 180)];
const FRESH = new Set(['canvas/checkout-flow.canvas.json']);
const REPOSITORY: RepositoryBoards = {
  status: 'ready',
  paths: ['docs/design/onboarding.canvas.json', 'docs/design/page-map.canvas.json', 'launch-storyboard.canvas.json'],
};

function Group({ title, meta, children }: ArtifactSourceGroupProps) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="flex items-baseline gap-2 text-base font-semibold text-po-hi">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {meta ? <span className="text-sm font-normal text-po-dim">{meta}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function Row({ item, label, icon: RowIcon = ConnectorIcon }: ArtifactSourceRowProps) {
  const minutes = Math.round((NOW - item.modifiedAt) / MINUTE);
  return (
    <div className="flex h-11 items-center gap-1">
      <button type="button" className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-md px-3 text-left">
        {RowIcon ? <RowIcon aria-hidden className="size-4 shrink-0 text-po-dim" /> : null}
        <span className="min-w-0 flex-1 truncate text-base text-po-hi">{label}</span>
        {FRESH.has(item.path) ? (
          <span className="rounded-md border border-po-edge-green bg-po-tint-green px-1.5 text-sm font-semibold text-po-green">
            New
          </span>
        ) : null}
        <span className="text-sm text-po-dim">
          {minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`}
        </span>
      </button>
    </div>
  );
}

function Section({
  scheme = 'light',
  items = SESSION_BOARDS,
  repository = REPOSITORY,
  query = '',
  action = { pending: false },
}: {
  scheme?: 'light' | 'dark';
  items?: readonly FileItem[];
  repository?: RepositoryBoards;
  query?: string;
  action?: Omit<NewCanvasButtonProps, 'onClick'>;
}) {
  return (
    <div
      ref={(node) => {
        const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
        if (node && theme) applyTheme(theme, node);
      }}
      className="flex flex-col bg-po-bg"
      style={{ width: 400, minHeight: 420 }}
    >
      <div className="flex shrink-0 items-center gap-2 px-2 pt-1">
        <span className="flex h-11 min-w-0 flex-1 items-center gap-3 pr-2 pl-3">
          <ConnectorIcon aria-hidden className="size-4 text-po-green" />
          <span className="truncate text-lg font-semibold text-po-hi">Infinite canvas</span>
          <ChevronDownIcon aria-hidden className="size-4 text-po-dim" />
        </span>
        <NewCanvasButton {...action} onClick={() => undefined} />
        <span className="pr-3 text-sm text-po-dim">{items.length}</span>
      </div>
      <div className="px-5 pt-2 pb-4">
        <CanvasBoardsView
          sessionId="story"
          items={items}
          now={NOW}
          query={query}
          openInAuthor={() => undefined}
          Group={Group}
          Tile={() => null}
          Row={Row}
          repository={repository}
          onRetry={() => undefined}
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Infinite canvas/CanvasBoardsSource',
  component: CanvasBoardsView,
  tags: ['style-system'],
};

export default meta;

export const BoardsLight = {
  render: () => <Section />,
};

export const BoardsDark = {
  render: () => <Section scheme="dark" />,
};

export const EmptyLight = {
  render: () => (
    <Section items={[]} repository={{ status: 'ready', paths: [] }} action={{ pending: false, quiet: true }} />
  ),
};

export const FailedLight = {
  render: () => (
    <Section
      items={SESSION_BOARDS.slice(0, 1)}
      repository={{ status: 'failed', message: 'The session files route answered 503.', httpStatus: 503 }}
      action={{ pending: false, error: 'canvas.directory points outside the workspace.' }}
    />
  ),
};
