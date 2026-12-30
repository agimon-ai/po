import { useT } from '@agimon-ai/po-core/web';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EmptyState,
  Input,
  MessageIcon,
  SearchIcon,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react';

import type { GitReviewFileEntry } from '../../../../../types/gitReview';
import { flattenTree } from '../_lib/gitReviewTree';

export interface GitReviewBrowserProps {
  files: readonly GitReviewFileEntry[];
  /** The file the diff pane is showing, highlighted here. */
  activePath?: string;
  commentCounts: Readonly<Record<string, number>>;
  onPick: (path: string) => void;
  /** `sidebar` sits beside the diff from `md` up; `sheet` fills the phone drawer that replaces it below `md`. */
  layout?: 'sidebar' | 'sheet';
}

const LAYOUT = {
  sidebar: 'relative hidden min-h-0 w-(--browser-width) shrink-0 flex-col border-r border-po-border-soft md:flex',
  sheet: 'flex min-h-0 flex-1 flex-col',
} as const;

const WIDTH = { default: 320, min: 224, max: 640, step: 16 } as const;
const clampWidth = (next: number): number => Math.round(Math.min(WIDTH.max, Math.max(WIDTH.min, next)));

export function GitReviewBrowser({
  files,
  activePath,
  commentCounts,
  onPick,
  layout = 'sidebar',
}: GitReviewBrowserProps) {
  const t = useT();
  const status = {
    added: ['A', 'text-po-green', t('git.ui.added', 'Added')],
    modified: ['M', 'text-po-yellow', t('git.ui.modified', 'Modified')],
    deleted: ['D', 'text-po-red', t('git.ui.deleted', 'Deleted')],
    untracked: ['U', 'text-po-blue', t('git.ui.untracked', 'Untracked')],
    conflicted: ['C', 'text-po-red', t('git.ui.conflicted', 'Conflicted')],
  };
  const [query, setQuery] = useState('');
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const filtering = query.trim() !== '';
  const shown = files.filter((f) => f.path.toLowerCase().includes(query.trim().toLowerCase()));
  // Searching shows flat matches with their folders spelled out; otherwise files sit in their folders.
  const rows = filtering
    ? shown.map((file) => ({ kind: 'file' as const, file, depth: 0 }))
    : flattenTree(files, (dir) => !closed.has(dir));
  const toggleDir = (dir: string, open: boolean): void =>
    setClosed((current) => {
      const next = new Set(current);
      if (open) next.delete(dir);
      else next.add(dir);
      return next;
    });
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (activePath === undefined) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(activePath)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activePath]);

  /**
   * Arrow keys move focus to the neighbouring row; landing on a file picks it so the diff follows the
   * cursor. Left and Right close and open a folder.
   */
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const row = event.currentTarget;
    const dir = row.dataset.dir;
    if (dir !== undefined && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      toggleDir(dir, event.key === 'ArrowRight');
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const all = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-git-review-row],[data-dir]') ?? [])];
    if (all.length === 0) return;
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = all[(all.indexOf(row) + step + all.length) % all.length];
    if (next === undefined) return;
    next.focus();
    if (next.dataset.path !== undefined) onPick(next.dataset.path);
  };
  const indent = (depth: number) => ({ paddingLeft: `calc(${String(depth)} * 1rem + 0.75rem)` });

  // ponytail: the width lives while the review is mounted; persist it per person if it should survive a reload.
  const [width, setWidth] = useState<number>(WIDTH.default);
  const startResize = (event: PointerEvent<HTMLDivElement>): void => {
    const handle = event.currentTarget;
    const startX = event.clientX;
    handle.setPointerCapture(event.pointerId);
    const move = (next: globalThis.PointerEvent): void => setWidth(clampWidth(width + next.clientX - startX));
    const end = (): void => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };
  const resizeByKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next =
      event.key === 'ArrowRight'
        ? width + WIDTH.step
        : event.key === 'ArrowLeft'
          ? width - WIDTH.step
          : event.key === 'Home'
            ? WIDTH.min
            : event.key === 'End'
              ? WIDTH.max
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setWidth(clampWidth(next));
  };

  return (
    <nav
      aria-label={t('git.ui.changedFiles', 'Changed files')}
      data-testid="git-review-browser"
      className={LAYOUT[layout]}
      style={layout === 'sidebar' ? ({ '--browser-width': `${width}px` } as CSSProperties) : undefined}
    >
      {layout === 'sidebar' && (
        <div
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a focusable separator is the ARIA window splitter; an hr cannot take focus or be dragged.
          role="separator"
          aria-orientation="vertical"
          aria-label={t('git.ui.resizeFileList', 'Resize file list')}
          aria-valuenow={width}
          aria-valuemin={WIDTH.min}
          aria-valuemax={WIDTH.max}
          tabIndex={0}
          data-testid="git-review-browser-resize"
          title={t('git.ui.resizeFileListHint', 'Drag to resize, double-click to reset')}
          onPointerDown={startResize}
          onKeyDown={resizeByKey}
          onDoubleClick={() => setWidth(WIDTH.default)}
          className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none outline-none hover:bg-po-blue/20 focus-visible:bg-po-blue/30"
        />
      )}
      <div className="flex flex-col gap-3 border-b border-po-border-soft p-3">
        <Input
          data-testid="git-review-search"
          size="sm"
          aria-label={t('git.ui.searchPaths', 'Search paths')}
          placeholder={t('git.ui.searchPaths', 'Search paths')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="text-sm text-po-dim">
          {shown.length} {t('git.ui.changed', 'changed')}
        </span>
      </div>
      <div ref={listRef} data-git-review-list className="min-h-0 flex-1 overflow-y-auto">
        {rows.map((row) => {
          if (row.kind === 'dir') {
            return (
              <button
                key={`dir:${row.path}`}
                type="button"
                data-dir={row.path}
                data-testid={`git-review-browser-dir-${row.path}`}
                aria-expanded={row.open}
                title={row.path}
                onKeyDown={onKeyDown}
                onClick={() => toggleDir(row.path, !row.open)}
                style={indent(row.depth)}
                className="flex w-full min-w-0 items-center gap-1 py-2 pr-3 text-left font-mono text-sm text-po-dim hover:bg-po-panel"
              >
                {row.open ? (
                  <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
                )}
                <span className="min-w-0 truncate">{row.name}</span>
              </button>
            );
          }
          const f = row.file;
          const slash = f.path.lastIndexOf('/');
          const count = commentCounts[f.path] ?? 0;
          return (
            <button
              key={f.path}
              type="button"
              data-git-review-row
              data-path={f.path}
              data-testid={`git-review-browser-file-${f.path}`}
              onKeyDown={onKeyDown}
              title={f.path}
              aria-current={activePath === f.path ? 'true' : undefined}
              onClick={() => onPick(f.path)}
              style={filtering ? undefined : indent(row.depth)}
              className={`flex w-full min-w-0 items-start gap-2 border-l-2 px-3 py-3 text-left ${activePath === f.path ? 'border-po-green bg-po-tint-green' : 'border-transparent hover:bg-po-panel'}`}
            >
              <span className={`pt-0.5 text-sm font-semibold ${status[f.status][1]}`}>{status[f.status][0]}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base text-po-text">{f.path.slice(slash + 1)}</span>
                {slash < 0 || !filtering ? null : (
                  <span className="block truncate font-mono text-sm text-po-dim">{f.path.slice(0, slash)}</span>
                )}
              </span>
              <span className="flex shrink-0 flex-col items-end gap-1 text-sm">
                {f.binary ? (
                  <span className="text-po-dim">{t('git.ui.binary', 'Binary')}</span>
                ) : f.added === 0 && f.removed === 0 ? null : (
                  <span>
                    <span className="text-po-green">+{f.added}</span> <span className="text-po-red">-{f.removed}</span>
                  </span>
                )}
                {count > 0 && (
                  <span className="flex items-center gap-1 text-po-blue">
                    <MessageIcon className="h-3 w-3" />
                    {count}
                  </span>
                )}
              </span>
            </button>
          );
        })}
        {shown.length === 0 && (
          <EmptyState
            data-testid="git-review-browser-no-match"
            size="compact"
            surface="plain"
            icon={<SearchIcon />}
            title={t('git.ui.noPathsMatch', 'No paths match')}
            description={
              query.trim()
                ? t('git.review.noMatchingPath', 'No changed file path contains "{query}".', { query: query.trim() })
                : undefined
            }
            secondaryAction={{ label: t('git.ui.clearFilter', 'Clear filter'), onAction: () => setQuery('') }}
          />
        )}
      </div>
    </nav>
  );
}
